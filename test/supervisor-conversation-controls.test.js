import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  ChatAssignment,
  Contact,
  Role,
  RolePermission,
  Team,
  TeamPermission,
  User,
  WhatsappPhoneNumber,
  WhatsappWaba
} from '../models/index.js';
import { transferConversation } from '../controllers/chat.controller.js';
import { getAgentConversationReplyPhone } from '../controllers/unified-whatsapp.controller.js';
import { getPermissions } from '../controllers/team.controller.js';
import { ensureSupervisorConversationPermissions } from '../utils/fix-platform-data.js';
import { hasEffectivePermission } from '../utils/effective-permission.js';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

const callTransfer = async (user, body) => {
  const res = response();
  await transferConversation({ user, body }, res);
  return res;
};

test('supervisor reply and transfer controls are independent and tenant-safe', async () => {
  const databaseName = `wapi_supervisor_controls_${process.pid}_${Date.now()}`;
  await mongoose.connect(`mongodb://127.0.0.1:27017/${databaseName}`, { autoIndex: false, autoCreate: false });
  try {
    const [userRole, adminRole, superAdminRole, agentRole] = await Role.create([
      { name: 'user' },
      { name: 'admin' },
      { name: 'super_admin' },
      { name: 'agent' }
    ]);
    const owner = await User.create({ name: 'Owner', email: 'supervisor-controls-owner@test.local', role_id: userRole._id });
    const foreignOwner = await User.create({ name: 'Foreign owner', email: 'supervisor-controls-foreign@test.local', role_id: userRole._id });
    const support = await Team.create({ user_id: owner._id, name: 'Support' });
    const supervisors = await Team.create({ user_id: owner._id, name: 'Supervisors' });
    const regular = await Team.create({ user_id: owner._id, name: 'Regular' });
    const agentA = await User.create({ name: 'Agent A', email: 'supervisor-controls-a@test.local', role_id: agentRole._id, created_by: owner._id, team_id: support._id });
    const agentB = await User.create({ name: 'Agent B', email: 'supervisor-controls-b@test.local', role_id: agentRole._id, created_by: owner._id, team_id: support._id });
    const supervisor = await User.create({ name: 'Supervisor', email: 'supervisor-controls-supervisor@test.local', role_id: agentRole._id, created_by: owner._id, team_id: supervisors._id });
    const regularAgent = await User.create({ name: 'Regular agent', email: 'supervisor-controls-regular@test.local', role_id: agentRole._id, created_by: owner._id, team_id: regular._id });

    const [replyPermission, transferPermission] = await ensureSupervisorConversationPermissions();
    assert.equal(await RolePermission.countDocuments({
      role_id: { $in: [userRole._id, adminRole._id, superAdminRole._id] },
      permission_id: { $in: [replyPermission._id, transferPermission._id] }
    }), 6);

    const picker = response();
    await getPermissions({ user: { id: owner._id } }, picker);
    const conversationGroup = picker.body.data.find((group) => group.module === 'conversations');
    assert.ok(conversationGroup);
    assert.ok(conversationGroup.submodules.some((item) => item.slug === 'reply_all.conversations' && item.name === 'Reply to all conversations'));
    assert.ok(conversationGroup.submodules.some((item) => item.slug === 'transfer_any.conversations' && item.name === 'Reassign any conversation'));

    await TeamPermission.create({ team_id: supervisors._id, permission_id: replyPermission._id });
    const supervisorUser = { id: supervisor._id, owner_id: owner._id, role: 'agent', team_id: supervisors._id };
    const regularUser = { id: regularAgent._id, owner_id: owner._id, role: 'agent', team_id: regular._id };
    assert.equal(await hasEffectivePermission(supervisorUser, 'reply_all.conversations'), true);
    assert.equal(await hasEffectivePermission(supervisorUser, 'transfer_any.conversations'), false);
    assert.equal(await hasEffectivePermission(regularUser, 'reply_all.conversations'), false);

    const waba = await WhatsappWaba.create({ user_id: owner._id, name: 'Main WABA' });
    const phone = await WhatsappPhoneNumber.create({
      user_id: owner._id,
      waba_id: waba._id,
      phone_number_id: 'supervisor-controls-phone',
      display_phone_number: '0000000000'
    });
    const foreignWaba = await WhatsappWaba.create({ user_id: foreignOwner._id, name: 'Foreign WABA' });
    const foreignPhone = await WhatsappPhoneNumber.create({
      user_id: foreignOwner._id,
      waba_id: foreignWaba._id,
      phone_number_id: 'supervisor-controls-foreign-phone',
      display_phone_number: '1111111111'
    });
    const contact = await Contact.create({ name: 'Customer', phone_number: '2000000000', source: 'whatsapp', user_id: owner._id, created_by: owner._id, chat_status: 'open' });
    const resolved = await Contact.create({ name: 'Resolved customer', phone_number: '3000000000', source: 'whatsapp', user_id: owner._id, created_by: owner._id, chat_status: 'resolved' });
    await ChatAssignment.create({
      sender_number: contact.phone_number,
      receiver_number: 'business',
      agent_id: agentA._id,
      assigned_by: owner._id,
      whatsapp_phone_number_id: String(phone._id)
    });

    assert.ok(await getAgentConversationReplyPhone({ user: supervisorUser, ownerId: owner._id, contact, whatsappPhoneNumberId: String(phone._id) }));
    assert.equal(await getAgentConversationReplyPhone({ user: regularUser, ownerId: owner._id, contact, whatsappPhoneNumberId: String(phone._id) }), null);
    assert.equal(await getAgentConversationReplyPhone({ user: supervisorUser, ownerId: owner._id, contact: resolved, whatsappPhoneNumberId: String(phone._id) }), null);
    assert.equal(await getAgentConversationReplyPhone({ user: supervisorUser, ownerId: owner._id, contact, whatsappPhoneNumberId: String(foreignPhone._id) }), null);

    const deniedTransfer = await callTransfer(supervisorUser, {
      contact_id: String(contact._id),
      whatsapp_phone_number_id: String(phone._id),
      destination_type: 'agent',
      agent_id: String(agentB._id)
    });
    assert.equal(deniedTransfer.statusCode, 403);

    await TeamPermission.create({ team_id: supervisors._id, permission_id: transferPermission._id });
    const allowedTransfer = await callTransfer(supervisorUser, {
      contact_id: String(contact._id),
      whatsapp_phone_number_id: String(phone._id),
      destination_type: 'agent',
      agent_id: String(agentB._id),
      note: 'Supervisor reassignment'
    });
    assert.equal(allowedTransfer.statusCode, 200);
    const latest = await ChatAssignment.findOne({ sender_number: contact.phone_number }).sort({ updated_at: -1 }).lean();
    assert.equal(String(latest.agent_id), String(agentB._id));
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
