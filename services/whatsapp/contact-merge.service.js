import mongoose from 'mongoose';
import {
  AgentAssignmentEvent, AppointmentBooking, AssignmentQueue, AutomationExecution, Campaign, ChatAssignment, ChatNote,
  ChatTransfer, Contact, ContactTag, EcommerceOrder, FacebookLead, KanbanItem, Message, MessageBot, Segment,
  WhatsappCallLog, WhatsappPhoneNumber, WhatsappWaba
} from '../../models/index.js';
import { getRealName, getRealPhone } from '../../utils/contact-identity.js';

/**
 * Joins the records of one person whom WhatsApp first showed by a hidden id
 * (LID) and later by phone number.
 *
 * Only called with a LID/phone pair WhatsApp itself confirmed. Every step can be
 * repeated: the contact that is kept gets its phone number, and a duplicate is
 * closed, only after its records have moved, so an interrupted run is finished
 * by the next one.
 */

// Records that point at a contact by a plain contact_id.
const CONTACT_ID_MODELS = [
  Message, ChatNote, AppointmentBooking, EcommerceOrder, FacebookLead, WhatsappCallLog, ChatTransfer,
  AgentAssignmentEvent, AssignmentQueue
];
const KEEP_DATES = { timestamps: false };
const WHATSAPP_SOURCES = ['whatsapp', 'baileys', null];

const sameId = (a, b) => String(a || '') === String(b || '');
const lidMatch = (lid) => [{ whatsapp_lid: lid }, { 'metadata.whatsapp_lid': lid }, { phone_number: lid }];
const hasLid = (contact, lid) =>
  contact.whatsapp_lid === lid || contact.metadata?.whatsapp_lid === lid || contact.phone_number === lid;
const latest = (...dates) => dates.filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] || null;

/**
 * The contact an incoming message belongs to when several match: a live one
 * before a deleted one, then the real phone number, then this workspace.
 */
export const pickBestContact = (contacts, { phone = null } = {}) => {
  const score = (contact) =>
    (contact.deleted_at ? 0 : 4) + (phone && contact.phone_number === phone ? 2 : 0) + (contact.workspace_id ? 1 : 0);
  return [...contacts].sort((a, b) => score(b) - score(a) || new Date(a.created_at) - new Date(b.created_at))[0] || null;
};

const pickKeeper = (contacts, lid, phone) => {
  const score = (contact) =>
    (contact.phone_number === phone ? 4 : 0) + (contact.workspace_id ? 2 : 0) + (hasLid(contact, lid) ? 0 : 1);
  return [...contacts].sort((a, b) => score(b) - score(a) || new Date(a.created_at) - new Date(b.created_at))[0];
};

// Fill what the kept contact is missing; never replace something it already has.
const mergeFields = async (keeper, duplicate) => {
  const set = {};
  if (!getRealName(keeper) && getRealName(duplicate)) set.name = getRealName(duplicate);
  for (const field of ['email', 'assigned_to', 'assigned_chatbot', 'assigned_call_agent_id', 'whatsapp_username', 'whatsapp_bsuid', 'workspace_id']) {
    if (!keeper[field] && duplicate[field]) set[field] = duplicate[field];
  }
  // Opting out, or pausing the bot, must survive on either record.
  for (const field of ['is_unsubscribed', 'is_pinned', 'chatbot_paused']) {
    if (!keeper[field] && duplicate[field]) set[field] = true;
  }
  for (const field of ['last_incoming_message_at', 'last_outgoing_message_at', 'out_of_hours_replied_at']) {
    const date = latest(keeper[field], duplicate[field]);
    if (date && date !== keeper[field]) set[field] = date;
  }
  if ((keeper.call_permission_status || 'unknown') === 'unknown' && duplicate.call_permission_status && duplicate.call_permission_status !== 'unknown') {
    set.call_permission_status = duplicate.call_permission_status;
    set.call_permission_type = duplicate.call_permission_type || null;
    set.call_permission_updated_at = duplicate.call_permission_updated_at || null;
  }

  const customFields = { ...(duplicate.custom_fields || {}), ...(keeper.custom_fields || {}) };
  if (Object.keys(customFields).length > Object.keys(keeper.custom_fields || {}).length) set.custom_fields = customFields;

  // Open if either chat was open. A contact without messages has no chat yet.
  const [keeperHasChat, duplicateHasChat] = await Promise.all(
    [keeper, duplicate].map((contact) => Message.exists({ contact_id: contact._id, deleted_at: null }))
  );
  if (duplicateHasChat) {
    const isOpen = (contact) => contact.chat_status !== 'resolved';
    const open = isOpen(duplicate) || Boolean(keeperHasChat && isOpen(keeper));
    if (open !== isOpen(keeper)) {
      set.chat_status = open ? 'open' : 'resolved';
      set.resolved_at = open ? null : duplicate.resolved_at || null;
    }
  }

  await Contact.updateOne({ _id: keeper._id }, {
    $set: set,
    $addToSet: { tags: { $each: duplicate.tags || [] }, segments: { $each: duplicate.segments || [] } }
  });
  return { ...keeper, ...set };
};

const moveTags = async (fromId, toId) => {
  const rows = await ContactTag.find({ contact_id: fromId }).lean();
  for (const row of rows) {
    const existing = await ContactTag.findOne({ contact_id: toId, tag_id: row.tag_id }).lean();
    if (!existing) {
      await ContactTag.updateOne({ _id: row._id }, { $set: { contact_id: toId } }, KEEP_DATES);
    } else if (existing.deleted_at && !row.deleted_at) {
      await ContactTag.updateOne({ _id: existing._id }, { $set: { deleted_at: null } });
    }
  }
};

const moveKanbanCards = async (fromId, toId) => {
  const cards = await KanbanItem.find({ globalItemId: fromId }).lean();
  for (const card of cards) {
    const alreadyThere = await KanbanItem.exists({ funnelId: card.funnelId, globalItemId: toId });
    await KanbanItem.updateOne(
      { _id: card._id },
      { $set: alreadyThere ? { isArchived: true } : { globalItemId: toId } },
      KEEP_DATES
    );
  }
};

const moveRecords = async (fromId, toId) => {
  for (const Model of CONTACT_ID_MODELS) {
    await Model.updateMany({ contact_id: fromId }, { $set: { contact_id: toId } }, KEEP_DATES);
  }
  await moveTags(fromId, toId);
  await moveKanbanCards(fromId, toId);
  for (const Model of [Campaign, MessageBot]) {
    await Model.updateMany({ specific_contacts: fromId }, { $addToSet: { specific_contacts: toId } }, KEEP_DATES);
    await Model.updateMany({ specific_contacts: fromId }, { $pull: { specific_contacts: fromId } }, KEEP_DATES);
  }
  for (const list of ['recipients', 'error_log']) {
    await Campaign.updateMany(
      { [`${list}.contact_id`]: fromId },
      { $set: { [`${list}.$[row].contact_id`]: toId } },
      { ...KEEP_DATES, arrayFilters: [{ 'row.contact_id': fromId }] }
    );
  }
};

// Chat assignments and the waiting queue are keyed by number, not by contact.
const moveAssignments = async ({ ownerId, phoneIds, lid, phone, contactId, chatOpen }) => {
  for (const phoneId of phoneIds) {
    const chat = { whatsapp_phone_number_id: phoneId };
    const numbers = { $in: [lid, phone] };
    const [current, ...older] = await ChatAssignment.find({ ...chat, $or: [{ sender_number: numbers }, { receiver_number: numbers }] })
      .sort({ updated_at: -1 }).lean();
    const underLid = [current, ...older].some((row) => row && (row.sender_number === lid || row.receiver_number === lid));
    if (underLid) {
      if (older.length) {
        // The latest decision about who handles the chat wins.
        await ChatAssignment.updateMany({ _id: { $in: older.map((row) => row._id) } }, { $set: { status: 'unassigned' } }, KEEP_DATES);
        if (chatOpen && current.is_solved) {
          await ChatAssignment.updateOne({ _id: current._id }, { $set: { is_solved: false } }, KEEP_DATES);
        }
      }
      await ChatAssignment.updateMany({ ...chat, sender_number: lid }, { $set: { sender_number: phone } }, KEEP_DATES);
      await ChatAssignment.updateMany({ ...chat, receiver_number: lid }, { $set: { receiver_number: phone } }, KEEP_DATES);
    }

    const queue = { user_id: ownerId, whatsapp_phone_number_id: phoneId };
    const waiting = await AssignmentQueue.findOne({ ...queue, contact_identifier: lid }).lean();
    if (!waiting) continue;
    const handled = current && current.status !== 'unassigned' && (current.agent_id || current.chatbot_id) && !current.is_solved;
    if (handled || await AssignmentQueue.exists({ ...queue, contact_identifier: phone })) {
      await AssignmentQueue.deleteOne({ _id: waiting._id });
    } else {
      await AssignmentQueue.updateOne({ _id: waiting._id }, { $set: { contact_identifier: phone, contact_id: contactId } }, KEEP_DATES);
    }
  }
};

const refreshSegmentCounts = async (segmentIds) => {
  for (const segmentId of segmentIds) {
    const count = await Contact.countDocuments({ segments: segmentId, deleted_at: null });
    await Segment.updateOne({ _id: segmentId }, { $set: { member_count: count } });
  }
};

const link = async ({ ownerId, workspaceId, wabaId, lid, phone }) => {
  const owner = { $or: [{ user_id: ownerId }, { created_by: ownerId }] };
  const workspace = { workspace_id: workspaceId ? { $in: [workspaceId, null] } : null };
  const found = await Contact.find({
    $and: [owner, { $or: [...lidMatch(lid), { phone_number: phone }] }],
    ...workspace,
    source: { $in: WHATSAPP_SOURCES },
    deleted_at: null
  }).lean();

  // A contact with another real number is not this person's duplicate.
  const isOther = (contact) => {
    const number = getRealPhone(contact);
    return Boolean(number && number !== phone && number !== lid);
  };
  const candidates = found.filter((contact) => !isOther(contact));
  if (!candidates.length) return null;

  let keeper = pickKeeper(candidates, lid, phone);
  const duplicates = candidates.filter((contact) => !sameId(contact._id, keeper._id) && hasLid(contact, lid));
  const others = found.filter(isOther);
  if (!duplicates.length && !others.length && keeper.phone_number === phone && keeper.whatsapp_lid === lid) return keeper._id;

  // The hidden id now belongs to this number only.
  if (others.length) {
    await Contact.updateMany(
      { _id: { $in: others.map((contact) => contact._id) } },
      { $unset: { whatsapp_lid: 1, 'metadata.whatsapp_lid': 1 } }
    );
  }

  const segmentIds = new Set();
  for (const duplicate of duplicates) {
    keeper = await mergeFields(keeper, duplicate);
    await moveRecords(duplicate._id, keeper._id);
    (duplicate.segments || []).forEach((id) => segmentIds.add(String(id)));
  }

  const ownerObjectId = new mongoose.Types.ObjectId(String(ownerId));
  const ownMessages = { user_id: ownerObjectId, $or: [{ contact_id: keeper._id }, workspace] };
  await Message.updateMany({ ...ownMessages, sender_number: lid }, { $set: { sender_number: phone } }, KEEP_DATES);
  await Message.updateMany({ ...ownMessages, recipient_number: lid }, { $set: { recipient_number: phone } }, KEEP_DATES);

  const wabas = await WhatsappWaba.find({ user_id: ownerId, ...workspace }).select('_id').lean();
  const phones = await WhatsappPhoneNumber.find({ waba_id: { $in: [...wabas.map((waba) => waba._id), wabaId].filter(Boolean) } })
    .select('_id').lean();
  await moveAssignments({
    ownerId,
    phoneIds: phones.map((item) => String(item._id)),
    lid,
    phone,
    contactId: keeper._id,
    chatOpen: keeper.chat_status !== 'resolved'
  });

  // Flows have no workspace: leave them alone if another workspace still knows this person by the hidden id.
  const usedElsewhere = await Contact.exists({
    $and: [owner, { $or: lidMatch(lid) }],
    _id: { $nin: found.map((contact) => contact._id) },
    deleted_at: null
  });
  if (!usedElsewhere) {
    await AutomationExecution.updateMany(
      { user_id: ownerId, contact_identifier: lid, status: 'waiting' },
      { $set: { contact_identifier: phone } },
      KEEP_DATES
    );
  }

  for (const duplicate of duplicates) {
    // Without its ids the closed duplicate can no longer match, and reopen on, a new message.
    const metadata = { ...(duplicate.metadata || {}), merged_into: keeper._id, merged_lid: lid, merged_at: new Date() };
    delete metadata.whatsapp_lid;
    await Contact.updateOne(
      { _id: duplicate._id },
      { $set: { deleted_at: new Date(), phone_number: null, metadata }, $unset: { whatsapp_lid: 1, whatsapp_username: 1, whatsapp_bsuid: 1 } }
    );
    // Anything saved on the duplicate while its records were moving.
    await moveRecords(duplicate._id, keeper._id);
  }
  await Contact.updateOne(
    { _id: keeper._id },
    { $set: { phone_number: phone, whatsapp_lid: lid, ...(keeper.metadata ? { 'metadata.whatsapp_lid': lid } : { metadata: { whatsapp_lid: lid } }) } }
  );
  await refreshSegmentCounts(segmentIds);
  return keeper._id;
};

// One run at a time per person, so two messages arriving together don't both merge.
const running = new Map();

/** Returns the id of the person's contact, or null when none is stored yet. */
export const linkHiddenContact = async ({ ownerId, workspaceId = null, wabaId = null, lid, phone }) => {
  if (!ownerId || !/^\d+$/.test(lid || '') || !/^\d+$/.test(phone || '') || lid === phone) return null;
  const key = `${ownerId}:${phone}`;
  const run = (running.get(key) || Promise.resolve())
    .catch(() => {})
    .then(() => link({ ownerId, workspaceId, wabaId, lid, phone }));
  running.set(key, run);
  try {
    return await run;
  } finally {
    if (running.get(key) === run) running.delete(key);
  }
};

/** Follows a contact that was merged while a message was being handled. */
export const getMergedContact = async (contactId) => {
  const contact = await Contact.findById(contactId).select('metadata').lean();
  return contact?.metadata?.merged_into ? Contact.findById(contact.metadata.merged_into) : null;
};
