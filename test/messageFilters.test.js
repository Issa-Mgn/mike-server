const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyMessage,
  classifyPastedText,
  isExcludedFromParticipants,
  isPersonalStyleMessage
} = require('../utils/messageFilters');

test('Meta AI and bot authors are removed from participant analysis', () => {
  const meta = { author: 'Meta AI', message: 'Réponse automatique', sourceType: classifyMessage('Réponse automatique', 'Meta AI') };
  const bot = { author: 'Helper Bot', message: 'Réponse automatique', sourceType: classifyMessage('Réponse automatique', 'Helper Bot') };
  assert.equal(isExcludedFromParticipants(meta), true);
  assert.equal(isExcludedFromParticipants(bot), true);
});

test('system notifications are not eligible as participants or evidence', () => {
  const notification = { author: 'System', message: 'Un membre a rejoint le groupe', sourceType: classifyMessage('Un membre a rejoint le groupe', 'System') };
  assert.equal(notification.sourceType, 'system');
  assert.equal(isExcludedFromParticipants(notification), true);
});

test('forwarded and long verse-indexed excerpts are excluded from personal style', () => {
  assert.equal(classifyPastedText('Transféré : ceci vient d’ailleurs'), 'forwarded');
  const excerpt = `${'extrait partagé '.repeat(22)} Jean 3:16 et Psaumes 23:1`;
  assert.equal(classifyPastedText(excerpt), 'pasted');
  assert.equal(isPersonalStyleMessage({ author: 'Camille', message: excerpt, sourceType: 'pasted' }), false);
  assert.equal(isPersonalStyleMessage({ author: 'Camille', message: 'On se retrouve demain ?', sourceType: 'conversation' }), true);
});

test('long verse-indexed excerpts with a single reference are excluded from personal style', () => {
  const chapter = `Jean 7:1-53 LSG ${Array.from({ length: 12 }, (_, i) => `[${i + 1}] Parole du chapitre collée sans être écrite par l'auteur du message.`).join(' ')}`;
  assert.equal(classifyPastedText(chapter), 'pasted');
  assert.equal(isPersonalStyleMessage({ author: 'Issa', message: chapter, sourceType: 'pasted' }), false);
});

test('ordinary long prose without forwarding or verse markers remains personal', () => {
  const prose = 'Je raconte en détail notre trajet, les horaires, les idées pour la semaine et les changements de programme. '.repeat(4);
  assert.equal(classifyPastedText(prose), null);
});
