const test = require('node:test');
const assert = require('node:assert/strict');
const { computeConversationAnalytics, isNoiseToken, buildParticipantEvidence } = require('../utils/conversationAnalytics');
const { enforceCommentedEvidence, buildFallbackGlobalDossier, buildParticipantFallback, normalizeDossier, normalizeParticipantProfile, normalizeAwards, normalizeGlobalDossier, groundParticipantTics, repairGlobalEvidence } = require('../services/analysisPipeline');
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
  assert.match(participantPrompt, /8 à 10 tics/);
  assert.match(participantPrompt, /prediction_avis_groupe/);
  assert.match(awardsPrompt, /proposer 15 à 20 awards/);
  assert.match(awardsPrompt, /cash/);
  assert.match(narrativePrompt, /punchline de stand-up/);
  assert.match(narrativePrompt, /verdict cash/);
  assert.match(narrativePrompt, /450 mots minimum/);
  assert.match(globalPrompt, /COMÉDIE/);
  assert.match(globalPrompt, /FRANCHISE/);
});

test('rich report fields and large award lists survive normalization', () => {
  const messages = Array.from({ length: 12 }, (_, i) => msg(i + 1, i % 2 ? 'Noé' : 'Mia', `Message ${i + 1} avec un vrai contenu sur le projet du groupe.`));
  const tics = Array.from({ length: 8 }, (_, i) => `« expression ${i + 1} » — #${i + 1} : extrait exact — vanne`);
  const profile = normalizeParticipantProfile({
    titre: 'Le titre drôle',
    role: 'Rôle riche',
    prediction_avis_groupe: 'Le groupe pense que Mia gère tout.',
    ratio_initiateur_repondeur: '50% des reprises de bloc (4 blocs), réponse médiane 2 min — vanne',
    tics_de_langage: tics,
    forces: ['force 1', 'force 2', 'force 3'],
    angles_morts: ['angle 1', 'angle 2'],
    preuves: []
  }, 'Mia', 'message 1 avec un vrai contenu sur le projet du groupe', messages, 'feminine');
  assert.equal(profile.tics_de_langage.length, 8);
  assert.equal(profile.prediction_avis_groupe, 'Le groupe pense que Mia gère tout.');
  assert.match(profile.ratio_initiateur_repondeur, /50%/);
  assert.equal(profile.forces.length, 3);

  const messagesById = new Map(messages.map(message => [message.id, message]));
  const rawAwards = Array.from({ length: 12 }, (_, i) => ({
    categorie: `Prix créatif ${i + 1}`,
    gagnant: `Mia — vanne ${i + 1} sur le projet`,
    preuve_id: i + 1
  }));
  const awards = normalizeAwards({ awards: rawAwards }, messagesById);
  assert.equal(awards.length, 12);
});

test('hallucinated tics are dropped and wrong proof ids are repaired', () => {
  const messages = [
    msg(1, 'Mia', 'Oui vieux, je prends le bus de Calavi.'),
    msg(2, 'Mia', "Entk ce que je sais c'est que le bus est encore en retard."),
    msg(3, 'Noé', 'On attend seulement.')
  ];
  const messagesById = new Map(messages.map(message => [message.id, { ...message, sourceType: 'conversation' }]));
  const profile = groundParticipantTics(normalizeParticipantProfile({
    titre: 'La reine du retard',
    role: 'Rôle',
    tics_de_langage: [
      'vieux — #2 : Oui vieux — Le titre officiel de Mia.',
      'entk — #2 : Entk ce que je sais — Sa formule de lancement.',
      'jesus — #1 : Oui vieux — Tic inventé qui ne figure pas dans le message.'
    ]
  }, 'Mia', '', messages, 'unspecified'), messagesById);
  assert.equal(profile.tics_de_langage.length, 2);
  assert.match(profile.tics_de_langage[0], /^vieux — #1 : Oui vieux/);
  assert.match(profile.tics_de_langage[1], /^entk — #2 : Entk ce que je sais/);
});

test('weak tics are dropped and replaced by repeated expressions grounded in messages', () => {
  const messages = [
    msg(1, 'Mia', 'Oun ça va les amis ?'),
    msg(2, 'Mia', 'Oun ça va les amis ?'),
    msg(3, 'Mia', 'Ça va les amis ?'),
    msg(4, 'Mia', 'Ça va les amis ?'),
    msg(5, 'Mia', "Verset 39 qu'on aime 9000 fois")
  ];
  const messagesById = new Map(messages.map(message => [message.id, { ...message, sourceType: 'conversation' }]));
  const pStat = {
    repeatedPhrases: [
      { expr: 'oun', count: 2, example: { id: 1 } },
      { expr: 'ca va les amis', count: 2, example: { id: 3 } }
    ],
    signatureExpressions: [],
    topExpressions: []
  };
  const profile = groundParticipantTics(normalizeParticipantProfile({
    titre: 'La reine du tic',
    role: 'Rôle',
    tics_de_langage: [
      '9000 — #5 : 9000 fois — Un chiffre.',
      'verset — #5 : Verset 39 — Un thème.',
      "qu’on — #5 : qu'on aime — Une tournure vide.",
      'oun — #1 : Oun ça va — Le vrai tic.',
      'libellé libre non sourcé'
    ]
  }, 'Mia', '', messages, 'unspecified'), messagesById, pStat);
  assert.equal(profile.tics_de_langage.some(tic => tic.startsWith('9000')), false);
  assert.equal(profile.tics_de_langage.some(tic => tic.startsWith('verset')), false);
  assert.equal(profile.tics_de_langage.some(tic => /^qu[’']on/.test(tic)), false);
  assert.equal(profile.tics_de_langage.some(tic => tic.includes('libellé libre')), false);
  assert.equal(profile.tics_de_langage.some(tic => tic.includes('comment allez')), false);
  assert.match(profile.tics_de_langage[0], /^oun — #1 : Oun ça va/);
  assert.match(profile.tics_de_langage[1], /^ca va les amis — #3 : Ça va les amis/);
});

test('global synthesis missing citation arrays are rebuilt from verified #id references', () => {
  const messages = [
    msg(1, 'Mia', 'Je réserve la table pour samedi midi au restaurant.'),
    msg(2, 'Noé', 'Je confirme le restaurant pour samedi midi.')
  ];
  const messagesById = new Map(messages.map(message => [message.id, { ...message, sourceType: 'conversation' }]));
  const repaired = repairGlobalEvidence(normalizeGlobalDossier({
    arc_chronologique: [{ titre: 'Le plan resto', description: 'Mia lance la réservation (#1).', preuves: [] }],
    themes_majeurs: [{ theme: 'Le resto du samedi', description: 'Le groupe valide le restaurant (#2).', citations: [] }],
    patterns_transversaux: [],
    contradictions: [{ qui: 'Noé', contradiction: 'Change d’avis sur le resto (#2).', preuves: [] }],
    running_gags: [],
    preuves_clefs: []
  }), messagesById);
  assert.equal(repaired.arc_chronologique[0].preuves[0].id, 1);
  assert.equal(repaired.themes_majeurs[0].citations[0].id, 2);
  assert.equal(repaired.contradictions[0].preuves[0].id, 2);
  assert.ok(repaired.preuves_clefs.length >= 2);
});

test('verified inline quotes and tics are preserved while unverified quotes are removed', () => {
  const messagesById = new Map([[1, {
    id: 1, author: 'Mia', timestamp: '04/03/26, 10:00',
    message: 'Je réserve la table pour samedi midi et je confirme au groupe avant ce soir.',
    sourceType: 'conversation'
  }]]);
  const cleaned = enforceCommentedEvidence({
    verdict_global: 'Mia dit « Je réserve la table pour samedi midi » mais invente « citation qui n existe pas ».',
    participants: [{
      nom: 'Mia',
      tics_de_langage: ['« je confirme au groupe » — #1 : extrait exact — vanne']
    }]
  }, messagesById);
  assert.match(cleaned.verdict_global, /Je réserve la table pour samedi midi/);
  assert.doesNotMatch(cleaned.verdict_global, /citation qui n existe pas/);
  assert.equal(cleaned.participants[0].tics_de_langage.length, 1);
  assert.match(cleaned.participants[0].tics_de_langage[0], /je confirme au groupe/);
});
