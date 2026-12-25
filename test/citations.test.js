const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyCitationRecord } = require('../utils/quoteVerifier');

const messagesById = new Map([
  [20, { id: 20, author: 'Mia', timestamp: '04/03/26, 12:00', message: 'Je serai là dimanche à midi.', sourceType: 'conversation' }],
  [21, { id: 21, author: 'Noé', timestamp: '04/03/26, 12:02', message: 'Parfait, je réserve la table.', sourceType: 'conversation' }],
  [22, { id: 22, author: 'System', timestamp: '04/03/26, 12:03', message: 'Groupe mis à jour.', sourceType: 'system' }]
]);

test('citation verification requires a matching ID, author and source excerpt', () => {
  const valid = verifyCitationRecord({ id: 20, auteur: 'Mia', citation: 'Je serai là dimanche' }, messagesById);
  assert.equal(valid.id, 20);
  assert.equal(valid.auteur, 'Mia');
  assert.equal(valid.citation, 'Je serai là dimanche à midi.');

  assert.equal(verifyCitationRecord({ id: 20, auteur: 'Noé', citation: 'Je serai là dimanche' }, messagesById), null);
  assert.equal(verifyCitationRecord({ id: 21, auteur: 'Noé', citation: 'Je serai là dimanche' }, messagesById), null);
  assert.equal(verifyCitationRecord({ id: 22, auteur: 'System', citation: 'Groupe mis à jour' }, messagesById), null);
});
