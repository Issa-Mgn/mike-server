const test = require('node:test');
const assert = require('node:assert/strict');
const { computeConversationAnalytics, isNoiseToken, buildParticipantEvidence } = require('../utils/conversationAnalytics');
const { enforceCommentedEvidence, buildFallbackGlobalDossier, buildParticipantFallback, normalizeDossier } = require('../services/analysisPipeline');
const { buildParticipantPrompt, buildAwardsPrompt, buildNarrativePrompt, buildGlobalSynthesisPrompt } = require('../prompts/analysisPrompts');

const msg = (id, author, message, timestamp = `04/03/26, 10:0${id % 10}`) => ({
  id, author, message, timestamp, sourceType: 'conversation'
});

test('interjections and filler words are not counted as linguistic tics', () => {
  assert.equal(isNoiseToken('inh'), true);
  assert.equal(isNoiseToken('ahi'), true);
  assert.equal(isNoiseToken("d'accord"), true);
  assert.equal(isNoiseToken('ouiiii'), true);
  assert.equal(isNoiseToken('projet'), false);

  const messages = [
    msg(1, 'Mia', "inh d'accord ok"),
    msg(2, 'Noé', 'inh ouiiii mdr'),
    msg(3, 'Mia', "inh d'accord ok"),
    msg(4, 'Noé', 'inh ouiiii mdr'),
    msg(5, 'Mia', "inh d'accord ok"),
    msg(6, 'Noé', 'inh ouiiii mdr')
  ];
  const analytics = computeConversationAnalytics(messages);
  const labels = [
    ...analytics.globalTopExpressions.map(e => e.expr),
    ...Object.values(analytics.participants).flatMap(p => p.topExpressions.map(e => e.expr))
  ];
  assert.equal(labels.includes('inh'), false);
  assert.equal(labels.includes('ouiiii'), false);
  assert.equal(labels.some(label => label.includes('mia') || label.includes('noe')), false);
});

test('participant evidence prefers informative messages over phatic fragments', () => {
  const messages = [
    msg(1, 'Mia', 'ok'),
    msg(2, 'Mia', 'Tu as'),
    msg(3, 'Mia', 'Je réserve la table pour samedi midi, on se retrouve devant la gare ?'),
    msg(4, 'Noé', 'Parfait'),
    msg(5, 'Mia', 'Bien le'),
    msg(6, 'Mia', 'Le paiement du stage a été validé ce matin, je vous envoie la preuve.')
  ];
  const evidence = buildParticipantEvidence(messages, 'Mia', 2);
  assert.equal(evidence.length, 2);
  assert.ok(evidence.every(item => item.message.length > 20));
});

test('enforced citations keep a meaningful excerpt instead of a two-word fragment', () => {
  const longMessages = new Map([
    [1, {
      id: 1,
      author: 'Mia',
      timestamp: '04/03/26, 10:00',
      message: 'Je réserve la table pour samedi midi et je confirme au groupe avant ce soir.',
      sourceType: 'conversation'
    }]
  ]);
  const raw = {
    patterns_transversaux: [{
      interpretation: 'Mia prend les réservations en main et confirme toujours au groupe.',
      citations: [{ id: 1, auteur: 'Mia', citation: 'Je réserve la table pour samedi midi' }]
    }]
  };
  const cleaned = enforceCommentedEvidence(raw, longMessages);
  const citation = cleaned.patterns_transversaux[0].citations[0];
  assert.ok(citation.citation.split(/\s+/).length >= 6);
  assert.ok(citation.citation.length <= 120);
});

test('fallback global does not concatenate arrows of periods and fallback portraits stay honest', () => {
  const dossiers = [
    normalizeDossier({ periode: '01/03/2026, 10:00 → 02/03/2026, 11:00', resume: 'Mia propose un ciné.', citations_cles: [{ id: 1, auteur: 'Mia', timestamp: '01/03/26', citation: 'On va au ciné samedi ?' }] }),
    normalizeDossier({ periode: '03/03/2026, 09:00 → 04/03/2026, 12:00', resume: 'Noé réserve finalement le restaurant.', citations_cles: [{ id: 2, auteur: 'Noé', timestamp: '03/03/26', citation: 'Je prends le resto pour six.' }] })
  ];
  const global = buildFallbackGlobalDossier(dossiers, { totalMessages: 2, durationMonths: 0.1, participants: { Mia: {}, Noé: {} } });
  assert.ok(global.arc_chronologique.length >= 1);
  for (const act of global.arc_chronologique) {
    assert.equal((act.dates.match(/→/g) || []).length, 1);
    assert.ok(!act.titre.includes('…'));
    assert.ok(!act.titre.includes('Mia'));
  }
  const firstDates = global.arc_chronologique[0].dates;
  assert.ok(firstDates.startsWith('01/03/2026, 10:00'));

  const fallback = buildParticipantFallback({ author: 'Mia', messages: 10, sharePct: 12, avgWords: 4 }, global, 'feminine');
  assert.equal(fallback.titre, '');
  assert.deepEqual(fallback.tics_de_langage, []);
  assert.equal(fallback.role.includes('%'), false);
});


test('user-facing prompts require real stand-up punchlines, not just facts', () => {
  const messages = [
    msg(1, 'Mia', 'Je réserve la table pour samedi midi, on se retrouve devant la gare ?'),
    msg(2, 'Mia', 'Je confirme au groupe avant ce soir, promis.'),
    msg(3, 'Mia', 'Finalement je ne viens pas, gros contretemps.')
  ];
  const analytics = computeConversationAnalytics(messages);
  const participant = analytics.participants.Mia;

  const participantPrompt = buildParticipantPrompt(participant, [], {}, {}, '');
  const awardsPrompt = buildAwardsPrompt({});
  const narrativePrompt = buildNarrativePrompt({}, [], '');
  const globalPrompt = buildGlobalSynthesisPrompt([], '', '', []);

  for (const prompt of [participantPrompt, awardsPrompt, narrativePrompt]) {
    assert.match(prompt, /RÈGLES DE COMÉDIE/);
    assert.match(prompt, /RÈGLES DE FRANCHISE/);
  }
  assert.match(participantPrompt, /au moins deux vraies vannes/);
  assert.match(participantPrompt, /sans langue de bois/i);
  assert.match(awardsPrompt, /proposer 4 awards/);
  assert.match(awardsPrompt, /cash/);
  assert.match(narrativePrompt, /punchline de stand-up/);
  assert.match(narrativePrompt, /verdict cash/);
  assert.match(globalPrompt, /COMÉDIE/);
  assert.match(globalPrompt, /FRANCHISE/);
});
