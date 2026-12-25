const test = require('node:test');
const assert = require('node:assert/strict');
const { extractConversationScenes } = require('../utils/sceneExtractor');

test('extracts chronological scenes with IDs, authors and dates in the requested size', () => {
  const messages = [
    ['Mia', 'On garde samedi ?', '09:00'],
    ['Noé', 'Promis, je réserve.', '09:01'],
    ['Mia', 'Comme la dernière fois ?', '09:02'],
    ['Noé', 'Oui, et cette fois je ne disparais pas haha', '09:03'],
    ['Sam', 'On prend le pari.', '09:04'],
    ['Mia', 'Tu avais déjà dit ça.', '09:05'],
    ['Noé', 'Ok, celle-là je l’ai méritée.', '09:06']
  ].map(([author, message, time], index) => ({
    id: index + 1,
    author,
    timestamp: `04/03/26, ${time}`,
    message,
    sourceType: 'conversation'
  }));

  const [scene] = extractConversationScenes(messages, { maxScenes: 3, windowSize: 7 });
  assert.ok(scene);
  assert.ok(scene.messages.length >= 5 && scene.messages.length <= 15);
  assert.equal(scene.messages[0].id, 1);
  assert.equal(scene.messages[0].author, 'Mia');
  assert.equal(scene.messages[0].timestamp, '04/03/26, 09:00');
  assert.match(scene.type, /promesse|vanne|tension/i);
});
