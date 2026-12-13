import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { Contact, Role, User, WhatsappPhoneNumber, WhatsappWaba } from '../models/index.js';
import { getContactProfile } from '../controllers/unified-whatsapp.controller.js';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

const callProfile = async (user, contactId, phoneId) => {
  const res = response();
  await getContactProfile({ user, query: { contact_id: contactId, whatsapp_phone_number_id: phoneId }, customerPrivacy: { hideCustomerIdentity: false } }, res);
  return res;
};

test('contact profile never returns another workspace owner contact', async () => {
  const databaseName = `wapi_contact_profile_tenant_${process.pid}_${Date.now()}`;
  await mongoose.connect(`mongodb://127.0.0.1:27017/${databaseName}`, { autoIndex: false, autoCreate: false });
  try {
    const [userRole] = await Role.create([{ name: 'user' }]);
    const owner = await User.create({ name: 'Owner', email: 'profile-owner@test.local', role_id: userRole._id });
    const foreignOwner = await User.create({ name: 'Foreign owner', email: 'profile-foreign@test.local', role_id: userRole._id });
    const own = await Contact.create({ name: 'Own customer', phone_number: '2000000001', source: 'whatsapp', user_id: owner._id, created_by: owner._id });
    const foreign = await Contact.create({ name: 'Foreign customer', phone_number: '2000000002', source: 'whatsapp', user_id: foreignOwner._id, created_by: foreignOwner._id });
    const waba = await WhatsappWaba.create({ user_id: owner._id, name: 'Main WABA' });
    const phone = await WhatsappPhoneNumber.create({ user_id: owner._id, waba_id: waba._id, phone_number_id: 'profile-tenant-phone', display_phone_number: '0000000000' });
    const phoneId = String(phone._id);
    const ownerUser = { id: owner._id, owner_id: owner._id, role: 'user' };

    const denied = await callProfile(ownerUser, String(foreign._id), phoneId);
    assert.equal(denied.statusCode, 404);
    assert.equal(JSON.stringify(denied.body).includes('Foreign customer'), false);

    const invalid = await callProfile(ownerUser, 'not-an-id', phoneId);
    assert.equal(invalid.statusCode, 404);

    const allowed = await callProfile(ownerUser, String(own._id), phoneId);
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.body.contact.name, 'Own customer');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
