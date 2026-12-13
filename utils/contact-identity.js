/**
 * What a WhatsApp contact may be shown as.
 *
 * WhatsApp can hide a sender's phone number behind an internal id (LID for QR
 * connections, BSUID for the Cloud API). Such an id is never shown to people.
 */

const FALLBACK_TITLE = 'WhatsApp user';
// Name given to a hidden sender who has no WhatsApp profile name.
const PLACEHOLDER_NAME = /^WA User \((\d{1,4}|LID)\)$/;

const text = (value) => (value === null || value === undefined ? '' : String(value).trim());

const hiddenIdsOf = (contact) =>
  [contact?.whatsapp_lid, contact?.metadata?.whatsapp_lid, contact?.whatsapp_bsuid].map(text).filter(Boolean);

export const isPlaceholderName = (name) => PLACEHOLDER_NAME.test(text(name));

/** The contact's phone number, or null when only a hidden id is known. */
export const getRealPhone = (contact) => {
  const phone = text(contact?.phone_number);
  return phone && !hiddenIdsOf(contact).includes(phone) ? phone : null;
};

/** A name a person would recognise: not a number, a hidden id or our placeholder. */
export const getRealName = (contact) => {
  const name = text(contact?.name);
  if (!name || name === text(contact?.phone_number)) return null;
  if (hiddenIdsOf(contact).includes(name) || isPlaceholderName(name)) return null;
  return name;
};

/** Real name, else the phone number, else the placeholder, else "WhatsApp user". */
export const getContactTitle = (contact) =>
  getRealName(contact) ||
  getRealPhone(contact) ||
  (isPlaceholderName(contact?.name) ? text(contact.name) : FALLBACK_TITLE);
