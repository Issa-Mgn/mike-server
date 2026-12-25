const test = require('node:test');
const assert = require('node:assert/strict');
const { applyParticipantAliases } = require('../utils/participantAliases');
const { extractStats } = require('../utils/whatsappParser');

test('merged participant messages all use the first selected profile name once', () => {
  const input = [
    { id: 1, author: 'first profile', message: 'hello', timestamp: '04/03/26, 10:00', sourceType: 'conversation' },
    { id: 2, author: 'second profile', message: 'reply', timestamp: '04/03/26, 10:01', sourceType: 'conversation' },
    { id: 3, author: 'first profile', message: 'follow up', timestamp: '04/03/26, 10:02', sourceType: 'conversation' }
  ];
  const result = applyParticipantAliases(input, { 'second profile': 'first profile' });
  const stats = extractStats(result.messages);

  assert.equal(result.renamed, 1);
  assert.deepEqual(stats.participants, ['first profile']);
  assert.equal(stats.participantStats['first profile'].totalMessages, 3);
  assert.equal(result.messages[0].id, 1);
  assert.equal(result.messages[2].id, 3);
});
