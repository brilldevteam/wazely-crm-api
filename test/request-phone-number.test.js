import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { ChatAssignment, Contact, Role, User, WhatsappPhoneNumber, WhatsappWaba } from '../models/index.js';
import unifiedWhatsAppService, { PROVIDER_TYPES } from '../services/whatsapp/unified-whatsapp.service.js';
import BaileysProvider from '../services/whatsapp/providers/baileys.provider.js';
import { getContactProfile, requestContactPhoneNumber } from '../controllers/unified-whatsapp.controller.js';

const LID = '111222333444777';
const PHONE = '99922200777';
const SHARED = '99922200555';
const BUSINESS = '97400000099';

const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const ask = async (user, body) => {
  const res = response();
  await requestContactPhoneNumber({ user, body }, res);
  return res;
};

test('asking a QR customer to share their number', async () => {
  const databaseName = `wapi_request_phone_${process.pid}_${Date.now()}`;
  await mongoose.connect(`mongodb://127.0.0.1:27017/${databaseName}`, { autoIndex: false, autoCreate: false });
  const sent = [];
  const provider = await unifiedWhatsAppService.getProviderInstance(PROVIDER_TYPES.BAILEY);
  const originalRequest = provider.requestPhoneNumber;
  provider.requestPhoneNumber = async (connection, lid) => { sent.push({ waba: String(connection._id), lid }); };
  try {
    const [userRole, agentRole] = await Role.create([{ name: 'user' }, { name: 'agent' }]);
    const owner = await User.create({ name: 'Owner', email: 'ask-owner@test.local', role_id: userRole._id });
    const foreignOwner = await User.create({ name: 'Foreign', email: 'ask-foreign@test.local', role_id: userRole._id });
    const agent = await User.create({ name: 'Agent', email: 'ask-agent@test.local', role_id: agentRole._id, created_by: owner._id });
    const qrWaba = await WhatsappWaba.create({ user_id: owner._id, name: 'QR', provider: 'baileys' });
    const cloudWaba = await WhatsappWaba.create({ user_id: owner._id, name: 'Cloud', provider: 'business_api' });
    const qrPhone = await WhatsappPhoneNumber.create({ user_id: owner._id, waba_id: qrWaba._id, phone_number_id: 'qr', display_phone_number: BUSINESS });
    const cloudPhone = await WhatsappPhoneNumber.create({ user_id: owner._id, waba_id: cloudWaba._id, phone_number_id: 'cloud', display_phone_number: '97400000088' });
    const hidden = await Contact.create({ name: 'WA User (4777)', whatsapp_lid: LID, metadata: { whatsapp_lid: LID }, source: 'baileys', user_id: owner._id, created_by: owner._id });
    const known = await Contact.create({ name: 'Known', phone_number: PHONE, source: 'baileys', user_id: owner._id, created_by: owner._id });
    const foreign = await Contact.create({ name: 'Foreign', whatsapp_lid: '111222333444999', source: 'baileys', user_id: foreignOwner._id, created_by: foreignOwner._id });
    const ownerUser = { id: String(owner._id), owner_id: owner._id, role: 'user' };
    const agentUser = { id: String(agent._id), _id: agent._id, owner_id: owner._id, role: 'agent' };
    const qr = String(qrPhone._id);

    // Contact Overview offers the button only for a hidden number on QR.
    const profile = async (contact, phoneId) => {
      const res = response();
      await getContactProfile({ user: ownerUser, query: { contact_id: String(contact._id), whatsapp_phone_number_id: phoneId }, customerPrivacy: { hideCustomerIdentity: false } }, res);
      return res.body.phone_request;
    };
    assert.deepEqual(await profile(hidden, qr), { available: true, requested_at: null });
    assert.equal((await profile(known, qr)).available, false);
    assert.equal((await profile(hidden, String(cloudPhone._id))).available, false);

    assert.equal((await ask(ownerUser, { contact_id: String(foreign._id), whatsapp_phone_number_id: qr })).statusCode, 404);
    assert.equal((await ask(ownerUser, { contact_id: String(hidden._id), whatsapp_phone_number_id: String(cloudPhone._id) })).statusCode, 400);
    assert.equal((await ask(ownerUser, { contact_id: String(known._id), whatsapp_phone_number_id: qr })).statusCode, 409);
    assert.equal((await ask(agentUser, { contact_id: String(hidden._id), whatsapp_phone_number_id: qr })).statusCode, 403, 'not their chat');
    assert.equal(sent.length, 0);

    await ChatAssignment.create({ sender_number: LID, receiver_number: BUSINESS, agent_id: agent._id, assigned_by: owner._id, whatsapp_phone_number_id: qr, status: 'assigned' });
    const ok = await ask(agentUser, { contact_id: String(hidden._id), whatsapp_phone_number_id: qr });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.deepEqual(sent, [{ waba: String(qrWaba._id), lid: LID }]);
    const saved = await Contact.findById(hidden._id).lean();
    assert.ok(saved.metadata.phone_requested_at);
    assert.equal(saved.metadata.whatsapp_lid, LID, 'other metadata kept');
    assert.ok((await profile(hidden, qr)).requested_at);

    const again = await ask(ownerUser, { contact_id: String(hidden._id), whatsapp_phone_number_id: qr });
    assert.equal(again.statusCode, 429, 'once per 24 hours');
    assert.equal(sent.length, 1);

    // The customer taps "Share": WhatsApp sends the pair, the number is saved and open screens refresh.
    const qrProvider = new BaileysProvider();
    const events = [];
    qrProvider.io = { emit: (name, payload) => events.push([name, payload]) };
    await qrProvider.learnLidPhone(String(owner._id), String(qrWaba._id), `${LID}@lid`, `${SHARED}@s.whatsapp.net`);
    assert.equal((await Contact.findById(hidden._id).lean()).phone_number, SHARED);
    assert.deepEqual(events, [['whatsapp:contact_updated', { user_id: String(owner._id), contact_id: String(hidden._id) }]]);
    assert.equal((await profile(hidden, qr)).available, false);
  } finally {
    provider.requestPhoneNumber = originalRequest;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
