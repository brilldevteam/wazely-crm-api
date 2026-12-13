import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  AgentAssignmentEvent, AppointmentBooking, AssignmentQueue, AutomationExecution, Campaign, ChatAssignment, ChatNote,
  ChatTransfer, Contact, ContactTag, EcommerceOrder, FacebookLead, KanbanItem, Message, MessageBot, Role, Segment, Tag,
  User, WhatsappCallLog, WhatsappPhoneNumber, WhatsappWaba, Workspace
} from '../models/index.js';
import { linkHiddenContact } from '../services/whatsapp/contact-merge.service.js';
import BaileysProvider from '../services/whatsapp/providers/baileys.provider.js';
import { getContactProfile, getRecentChats } from '../controllers/unified-whatsapp.controller.js';

const BUSINESS = '97400000099';
const id = () => new mongoose.Types.ObjectId();
const raw = (Model) => Model.collection;
let next = 1;
const pair = () => {
  const n = String(next++).padStart(3, '0');
  return { lid: `111222333444${n}`, phone: `99922200${n}` };
};

const withDatabase = async (run) => {
  const databaseName = `wapi_hidden_number_${process.pid}_${Date.now()}`;
  await mongoose.connect(`mongodb://127.0.0.1:27017/${databaseName}`, { autoIndex: false, autoCreate: false });
  try {
    // The two unique rules a merge could break.
    await raw(ContactTag).createIndex({ contact_id: 1, tag_id: 1 }, { unique: true });
    await raw(AssignmentQueue).createIndex({ user_id: 1, whatsapp_phone_number_id: 1, contact_identifier: 1 }, { unique: true });
    const [userRole, agentRole] = await Role.create([{ name: 'user' }, { name: 'agent' }]);
    const owner = await User.create({ name: 'Owner', email: 'link-owner@test.local', role_id: userRole._id });
    const agent = await User.create({ name: 'Agent A', email: 'link-a@test.local', role_id: agentRole._id, created_by: owner._id });
    const agentB = await User.create({ name: 'Agent B', email: 'link-b@test.local', role_id: agentRole._id, created_by: owner._id });
    const ws = id();
    const waba = await WhatsappWaba.create({ user_id: owner._id, name: 'QR', provider: 'baileys', workspace_id: ws });
    const phone = await WhatsappPhoneNumber.create({ user_id: owner._id, waba_id: waba._id, phone_number_id: 'qr-phone', display_phone_number: BUSINESS });
    await run({ owner, agent, agentB, ws, waba, phoneId: String(phone._id) });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
};

const addContact = (ctx, fields) => Contact.create({
  name: 'WA User (4001)', source: 'baileys', user_id: ctx.owner._id, created_by: ctx.owner._id, workspace_id: ctx.ws, ...fields
});
const addMessage = (ctx, contact, number, content = 'hi') => Message.create({
  sender_number: number, recipient_number: BUSINESS, user_id: ctx.owner._id, workspace_id: ctx.ws, contact_id: contact._id,
  content, message_type: 'text', direction: 'inbound', from_me: false, wa_message_id: String(id()), wa_timestamp: new Date(), provider: 'baileys'
});
const addAssignment = async (ctx, number, agent, updatedAt = new Date(), fields = {}) => {
  const { insertedId } = await raw(ChatAssignment).insertOne({
    sender_number: number, receiver_number: BUSINESS, agent_id: agent._id, assigned_by: ctx.owner._id,
    whatsapp_phone_number_id: ctx.phoneId, status: 'assigned', is_solved: false, created_at: updatedAt, updated_at: updatedAt, ...fields
  });
  return insertedId;
};
const link = (ctx, { lid, phone }, extra = {}) =>
  linkHiddenContact({ ownerId: String(ctx.owner._id), workspaceId: ctx.ws, wabaId: ctx.waba._id, lid, phone, ...extra });
const live = (ctx, query = {}) => Contact.find({ user_id: ctx.owner._id, deleted_at: null, ...query }).lean();

const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const asAgent = (ctx, agent) => ({ id: String(agent._id), _id: agent._id, owner_id: ctx.owner._id, role: 'agent' });
const call = async (handler, ctx, user, query, hide = false) => {
  const res = response();
  await handler({ user, query: { whatsapp_phone_number_id: ctx.phoneId, ...query }, customerPrivacy: { hideCustomerIdentity: hide }, app: { get: () => null } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
};
const receive = (provider, ctx, jid, text, name) => provider.handleIncomingMessage(String(ctx.owner._id), String(ctx.waba._id), {
  key: { remoteJid: jid, id: String(id()), fromMe: false }, pushName: name, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000)
}, true);

test('linking a hidden id to a phone number', async (t) => {
  await withDatabase(async (ctx) => {
    await t.test('one contact: number, messages, assignment, queue and flow move together', async () => {
      const p = pair();
      const contact = await addContact(ctx, { whatsapp_lid: p.lid });
      await addMessage(ctx, contact, p.lid);
      await addAssignment(ctx, p.lid, ctx.agent);
      const flow = await raw(AutomationExecution).insertOne({ user_id: ctx.owner._id, contact_identifier: p.lid, status: 'waiting' });
      assert.equal(String(await link(ctx, p)), String(contact._id));
      const [saved] = await live(ctx, { phone_number: p.phone });
      assert.equal(String(saved._id), String(contact._id));
      assert.equal(await Message.countDocuments({ sender_number: p.phone, contact_id: contact._id }), 1);
      assert.equal(await ChatAssignment.countDocuments({ sender_number: p.phone, agent_id: ctx.agent._id, status: 'assigned' }), 1);
      assert.equal(await ChatAssignment.countDocuments({ sender_number: p.lid }), 0);
      assert.equal((await AutomationExecution.findById(flow.insertedId).lean()).contact_identifier, p.phone);
    });

    await t.test('two contacts: every linked record moves and the duplicate is closed', async () => {
      const p = pair();
      const [tagA, tagB] = await Tag.create([{ label: 'A', created_by: ctx.owner._id, user_id: ctx.owner._id }, { label: 'B', created_by: ctx.owner._id, user_id: ctx.owner._id }]);
      const segment = await Segment.create({ name: 'VIP', user_id: ctx.owner._id });
      const keeper = await addContact(ctx, { name: p.phone, phone_number: p.phone, tags: [tagA._id], email: 'keep@test.local', custom_fields: { city: 'Doha' } });
      const dup = await addContact(ctx, {
        name: 'Sara', whatsapp_lid: p.lid, tags: [tagB._id], segments: [segment._id], email: 'other@test.local',
        is_unsubscribed: true, custom_fields: { city: 'Other', size: 'L' }
      });
      await addMessage(ctx, keeper, p.phone);
      await addMessage(ctx, dup, p.lid);
      await ContactTag.create([{ contact_id: keeper._id, tag_id: tagA._id }, { contact_id: dup._id, tag_id: tagA._id }, { contact_id: dup._id, tag_id: tagB._id }]);
      const linked = [ChatNote, AppointmentBooking, EcommerceOrder, FacebookLead, WhatsappCallLog, ChatTransfer, AgentAssignmentEvent];
      for (const Model of linked) await raw(Model).insertOne({ contact_id: dup._id, user_id: ctx.owner._id });
      const funnel = id();
      const card = await raw(KanbanItem).insertOne({ funnelId: funnel, globalItemId: dup._id });
      const campaign = await raw(Campaign).insertOne({
        specific_contacts: [dup._id, keeper._id], recipients: [{ contact_id: dup._id, status: 'sent' }, { contact_id: ctx.owner._id }], error_log: [{ contact_id: dup._id }]
      });
      const bot = await raw(MessageBot).insertOne({ specific_contacts: [dup._id] });

      assert.equal(String(await link(ctx, p)), String(keeper._id));

      for (const Model of [Message, ContactTag, ...linked]) {
        assert.equal(await Model.countDocuments({ contact_id: dup._id, ...(Model === ContactTag ? { tag_id: tagB._id } : {}) }), 0, Model.modelName);
      }
      for (const Model of linked) assert.equal(await Model.countDocuments({ contact_id: keeper._id }), 1, Model.modelName);
      assert.equal(await Message.countDocuments({ contact_id: keeper._id, sender_number: p.phone }), 2);
      assert.equal(await ContactTag.countDocuments({ contact_id: keeper._id }), 2);
      assert.equal(String((await KanbanItem.findById(card.insertedId).lean()).globalItemId), String(keeper._id));
      const savedCampaign = await raw(Campaign).findOne({ _id: campaign.insertedId });
      assert.deepEqual(savedCampaign.specific_contacts.map(String), [String(keeper._id)]);
      assert.deepEqual(savedCampaign.recipients.map((r) => String(r.contact_id)), [String(keeper._id), String(ctx.owner._id)]);
      assert.equal(String(savedCampaign.error_log[0].contact_id), String(keeper._id));
      assert.deepEqual((await raw(MessageBot).findOne({ _id: bot.insertedId })).specific_contacts.map(String), [String(keeper._id)]);

      const saved = await Contact.findById(keeper._id).lean();
      assert.equal(saved.name, 'Sara');
      assert.equal(saved.email, 'keep@test.local');
      assert.equal(saved.is_unsubscribed, true);
      assert.equal(saved.whatsapp_lid, p.lid);
      assert.deepEqual({ ...saved.custom_fields }, { city: 'Doha', size: 'L' });
      assert.deepEqual(saved.tags.map(String).sort(), [String(tagA._id), String(tagB._id)].sort());
      assert.equal((await Segment.findById(segment._id).lean()).member_count, 1);

      const closed = await Contact.findById(dup._id).lean();
      assert.ok(closed.deleted_at);
      assert.equal(closed.whatsapp_lid, undefined);
      assert.equal(closed.metadata.whatsapp_lid, undefined);
      assert.equal(String(closed.metadata.merged_into), String(keeper._id));

      // Repeating it changes nothing.
      const before = JSON.stringify(await Contact.find({ _id: { $in: [keeper._id, dup._id] } }).lean());
      assert.equal(String(await link(ctx, p)), String(keeper._id));
      assert.equal(JSON.stringify(await Contact.find({ _id: { $in: [keeper._id, dup._id] } }).lean()), before);
    });

    await t.test('the latest assignment wins and an open chat stays open', async () => {
      const p = pair();
      const keeper = await addContact(ctx, { phone_number: p.phone, chat_status: 'resolved', resolved_at: new Date() });
      const dup = await addContact(ctx, { whatsapp_lid: p.lid, chat_status: 'open' });
      await addMessage(ctx, keeper, p.phone);
      await addMessage(ctx, dup, p.lid);
      const older = await addAssignment(ctx, p.phone, ctx.agent, new Date('2026-01-01'), { is_solved: true });
      const newer = await addAssignment(ctx, p.lid, ctx.agentB, new Date('2026-02-01'));
      await raw(AssignmentQueue).insertOne({ user_id: ctx.owner._id, whatsapp_phone_number_id: ctx.phoneId, contact_identifier: p.lid, contact_id: dup._id, business_number: BUSINESS });
      await link(ctx, p);
      const current = await ChatAssignment.findById(newer).lean();
      assert.equal(current.sender_number, p.phone);
      assert.equal(current.status, 'assigned');
      assert.equal(current.updated_at.toISOString(), new Date('2026-02-01').toISOString());
      assert.equal((await ChatAssignment.findById(older).lean()).status, 'unassigned');
      const saved = await Contact.findById(keeper._id).lean();
      assert.equal(saved.chat_status, 'open');
      assert.equal(saved.resolved_at, null);
      assert.equal(await AssignmentQueue.countDocuments({ contact_id: keeper._id }), 0, 'an assigned chat stops waiting');
    });

    await t.test('a chat waiting under both ids waits once', async () => {
      const p = pair();
      const keeper = await addContact(ctx, { phone_number: p.phone });
      const dup = await addContact(ctx, { whatsapp_lid: p.lid });
      for (const [contact, number] of [[keeper, p.phone], [dup, p.lid]]) {
        await raw(AssignmentQueue).insertOne({ user_id: ctx.owner._id, whatsapp_phone_number_id: ctx.phoneId, contact_identifier: number, contact_id: contact._id, business_number: BUSINESS });
      }
      await link(ctx, p);
      const waiting = await AssignmentQueue.find({ contact_id: { $in: [keeper._id, dup._id] } }).lean();
      assert.deepEqual(waiting.map((row) => [row.contact_identifier, String(row.contact_id)]), [[p.phone, String(keeper._id)]]);
    });

    await t.test('an interrupted merge is finished by the next run', async () => {
      const p = pair();
      const keeper = await addContact(ctx, { phone_number: p.phone });
      const dup = await addContact(ctx, { whatsapp_lid: p.lid });
      await addMessage(ctx, dup, p.lid);
      const original = ChatTransfer.updateMany;
      ChatTransfer.updateMany = () => { throw new Error('connection lost'); };
      await assert.rejects(link(ctx, p), /connection lost/);
      ChatTransfer.updateMany = original;
      assert.equal((await Contact.findById(dup._id).lean()).deleted_at, null, 'not closed before its records moved');
      await link(ctx, p);
      assert.ok((await Contact.findById(dup._id).lean()).deleted_at);
      assert.equal(await Message.countDocuments({ contact_id: keeper._id, sender_number: p.phone }), 1);
    });

    await t.test('other owners, other workspaces and other numbers are never merged', async () => {
      const p = pair();
      const keeper = await addContact(ctx, { phone_number: p.phone });
      const foreign = await Contact.create({ name: 'Foreign', whatsapp_lid: p.lid, source: 'baileys', user_id: id(), created_by: id() });
      const otherWorkspace = await addContact(ctx, { whatsapp_lid: p.lid, workspace_id: id() });
      const sameNumberNoLid = await addContact(ctx, { name: 'Imported', phone_number: p.phone });
      const otherNumber = await addContact(ctx, { name: 'Old number', phone_number: '99933300000', whatsapp_lid: p.lid });
      await link(ctx, p);
      for (const contact of [keeper, foreign, otherWorkspace, sameNumberNoLid, otherNumber]) {
        assert.equal((await Contact.findById(contact._id).lean()).deleted_at, null, contact.name);
      }
      assert.equal((await Contact.findById(foreign._id).lean()).whatsapp_lid, p.lid);
      assert.equal((await Contact.findById(otherWorkspace._id).lean()).whatsapp_lid, p.lid);
      const other = await Contact.findById(otherNumber._id).lean();
      assert.deepEqual([other.phone_number, other.whatsapp_lid], ['99933300000', undefined]);
    });

    await t.test('QR messages: hidden, then known, stays one chat even when messages arrive together', async () => {
      const p = pair();
      const provider = new BaileysProvider();
      await receive(provider, ctx, `${p.phone}@s.whatsapp.net`, 'by number');
      await receive(provider, ctx, `${p.lid}@lid`, 'by hidden id');
      assert.equal((await live(ctx, { $or: [{ phone_number: p.phone }, { whatsapp_lid: p.lid }] })).length, 2, 'nothing links them yet');
      provider.rememberLidPhone(String(ctx.waba._id), `${p.lid}@lid`, `${p.phone}@s.whatsapp.net`);
      await Promise.all(['one', 'two', 'three'].map((text) => receive(provider, ctx, `${p.lid}@lid`, text, 'Sara')));
      const contacts = await live(ctx, { $or: [{ phone_number: p.phone }, { whatsapp_lid: p.lid }] });
      assert.equal(contacts.length, 1);
      assert.equal(contacts[0].name, 'Sara');
      assert.equal(await Message.countDocuments({ contact_id: contacts[0]._id, sender_number: p.phone }), 5);
      assert.equal(await Message.countDocuments({ sender_number: p.lid }), 0);
      await receive(provider, ctx, `${p.lid}@lid`, 'later');
      assert.equal((await live(ctx, { $or: [{ phone_number: p.phone }, { whatsapp_lid: p.lid }] })).length, 1, 'the closed duplicate does not come back');
    });

    await t.test('QR messages: an old contact saved with the hidden id as number is reused', async () => {
      const p = pair();
      const old = await addContact(ctx, { name: p.lid, phone_number: p.lid });
      await receive(new BaileysProvider(), ctx, `${p.lid}@lid`, 'hello');
      const contacts = await live(ctx, { $or: [{ phone_number: p.lid }, { whatsapp_lid: p.lid }] });
      assert.deepEqual(contacts.map((c) => String(c._id)), [String(old._id)]);
    });
  });
});

test('chat list and profile never show a hidden id and keep the assigned agent', async () => {
  await withDatabase(async (ctx) => {
    await Workspace.create({ _id: ctx.ws, user_id: ctx.owner._id, name: 'QR workspace' }).catch(() => {});
    const learned = pair();
    const hidden = pair();
    const old = pair();
    const learnedContact = await addContact(ctx, { name: 'WA User (4001)', whatsapp_lid: learned.lid });
    const hiddenContact = await addContact(ctx, { name: 'WA User (4002)', whatsapp_lid: hidden.lid });
    const oldContact = await addContact(ctx, { name: old.lid, phone_number: old.lid, whatsapp_lid: old.lid });
    for (const [contact, p] of [[learnedContact, learned], [hiddenContact, hidden], [oldContact, old]]) {
      await addMessage(ctx, contact, p.lid);
      await addAssignment(ctx, p.lid, ctx.agent);
    }
    await link(ctx, learned);

    const user = asAgent(ctx, ctx.agent);
    const { data } = await call(getRecentChats, ctx, user, {});
    const chat = (contact) => data.find((row) => row.contact.id === String(contact._id));
    const shown = (contact) => [chat(contact).contact.number, chat(contact).contact.name, chat(contact).contact.phone_number];
    assert.deepEqual(shown(learnedContact), [learned.phone, learned.phone, learned.phone]);
    assert.deepEqual(shown(hiddenContact), ['WA User (4002)', 'WA User (4002)', null]);
    assert.deepEqual(shown(oldContact), ['WhatsApp user', 'WhatsApp user', null]);
    for (const contact of [learnedContact, hiddenContact, oldContact]) assert.equal(chat(contact).assignment.is_mine, true, contact.name);

    const mine = await call(getRecentChats, ctx, user, { agent_id: String(ctx.agent._id) });
    assert.equal(mine.data.length, 3, '"Mine" includes chats whose number is hidden');
    const unassigned = await call(getRecentChats, ctx, user, { is_assigned: 'false' });
    assert.equal(unassigned.data.length, 0);

    const profile = async (contact, hide) => (await call(getContactProfile, ctx, user, { contact_id: String(contact._id) }, hide)).contact;
    const pick = ({ name, phone_number }) => [name, phone_number];
    assert.deepEqual(pick(await profile(learnedContact)), [learned.phone, learned.phone]);
    assert.deepEqual(pick(await profile(hiddenContact)), ['WA User (4002)', null]);
    assert.deepEqual(pick(await profile(oldContact)), ['WhatsApp user', null]);

    const masked = JSON.stringify([await call(getRecentChats, ctx, user, {}, true), await profile(learnedContact, true)]);
    assert.equal(masked.includes(learned.phone), false);
  });
});
