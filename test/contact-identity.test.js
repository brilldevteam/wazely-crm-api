import test from 'node:test';
import assert from 'node:assert/strict';
import { getContactTitle, getRealName, getRealPhone } from '../utils/contact-identity.js';

const LID = '111222333444001';
const PHONE = '99900000001';

test('a contact is shown by name, then number, and never by a hidden id', () => {
  const cases = [
    ['real name', { name: 'Sara', phone_number: PHONE, whatsapp_lid: LID }, 'Sara', PHONE],
    ['name is the number', { name: PHONE, phone_number: PHONE }, PHONE, PHONE],
    ['placeholder, number learned', { name: 'WA User (4001)', phone_number: PHONE, whatsapp_lid: LID }, PHONE, PHONE],
    ['placeholder, number hidden', { name: 'WA User (4001)', phone_number: null, whatsapp_lid: LID }, 'WA User (4001)', null],
    ['hidden id saved as name and number', { name: LID, phone_number: LID, whatsapp_lid: LID }, 'WhatsApp user', null],
    ['hidden id saved as name, number known', { name: LID, phone_number: PHONE, metadata: { whatsapp_lid: LID } }, PHONE, PHONE],
    ['Cloud hidden id saved as name', { name: 'QA.BSUID.1', whatsapp_bsuid: 'QA.BSUID.1' }, 'WhatsApp user', null],
    ['nothing known', {}, 'WhatsApp user', null]
  ];
  for (const [label, contact, title, phone] of cases) {
    assert.equal(getContactTitle(contact), title, label);
    assert.equal(getRealPhone(contact), phone, label);
  }
});

test('only an exact placeholder is treated as one', () => {
  assert.equal(getRealName({ name: 'WA User (Sales team)' }), 'WA User (Sales team)');
  assert.equal(getRealName({ name: 'WA User (4001)' }), null);
});
