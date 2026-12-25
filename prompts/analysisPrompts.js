/**
 * Prompts du pipeline d'analyse complète :
 *  1. MAP      : lecture exhaustive de chaque tranche chronologique
 *  2. MERGE    : fusion hiérarchique des tranches (si conversation longue)
 *  3. GLOBAL   : synthèse transversale de TOUTE la conversation
 *  4. PARTICIPANT : portrait approfondi de chaque participant
 *  5. AWARDS + NARRATION : rapport final style Mike
 *
 * Règles communes : citations littérales uniquement, identifiants de messages
 * conservés, aucune généralisation sans preuve, analyse nuancée et non générique.
 */

const { countTokens } = require('../utils/tokenCounter');

function truncate(str, max) {
  const s = String(str ?? '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * Réduit récursivement un objet pour tenir dans un budget de tokens donné.
 */
function fitObjectToBudget(obj, maxTokens) {
  const levels = [
    { str: 100000, arr: 1000, depth: 20 },
    { str: 320, arr: 12, depth: 10 },
    { str: 220, arr: 8, depth: 8 },
    { str: 160, arr: 6, depth: 6 },
    { str: 110, arr: 4, depth: 5 },
    { str: 70, arr: 3, depth: 4 }
  ];

  const apply = (value, level, depth = 0) => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return truncate(value, level.str);
    if (typeof value !== 'object') return value;
    if (depth >= level.depth) {
      if (Array.isArray(value)) return value.slice(0, Math.min(2, level.arr)).map(v => String(v).slice(0, level.str));
      return undefined;
    }
    if (Array.isArray(value)) {
      return value.slice(0, level.arr).map(v => apply(v, level, depth + 1)).filter(v => v !== undefined);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const applied = apply(v, level, depth + 1);
      if (applied !== undefined) out[k] = applied;
    }
    return out;
  };

  let last = obj;
  for (const level of levels) {
    const candidate = apply(obj, level);
    last = candidate;
    if (countTokens(JSON.stringify(candidate)) <= maxTokens) return candidate;
  }
  return last;
}

function fitTextToTokens(text, maxTokens) {
  const str = String(text || '');
  if (countTokens(str) <= maxTokens) return str;
  const lines = str.split('\n');
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const t = countTokens(line);
    if (used + t > maxTokens) break;
    kept.push(line);
    used += t;
  }
  if (!kept.length) {
    // Dernier recours : couper par caractères proportionnellement
    const ratio = maxTokens / Math.max(1, countTokens(str));
    return str.slice(0, Math.max(200, Math.floor(str.length * ratio))) + '…';
  }
  return kept.join('\n');
}

function compactDossier(d, opts = {}) {
  const q = (s, n = 140) => truncate(s, n);
  const citations = (d.citations_cles || []).slice(0, opts.maxQuotes || 8).map(c => ({
    id: c.id, auteur: c.auteur, timestamp: c.timestamp, citation: q(c.citation, 150)
  }));
  const moments = (d.moments || []).slice(0, opts.maxMoments || 6).map(m => ({
    id: m.id, auteur: m.auteur, timestamp: m.timestamp, citation: q(m.citation, 150),
    type: m.type, pourquoi: q(m.pourquoi, 120)
  }));
  return {
    periode: d.periode || d.periode_couverte || '',
    resume: q(d.resume || d.periode_resume || '', opts.maxResume || 280),
    sujets: (d.sujets || []).slice(0, 5),
    moments,
    dynamique: q(d.dynamique || '', 220),
    sous_entendus: (d.sous_entendus || []).slice(0, 4),
    ton: d.ton || d.emotions_ton?.global || d.emotions_ton || '',
    tics: (d.tics || []).slice(0, 5).map(t => ({
      auteur: t.auteur, expression: t.expression, occurrences: t.occurrences ?? t.occurrences_dans_tranche,
      exemple: q(t.exemple || t.citation_exacte || '', 100)
    })),
    faits: (d.faits || []).slice(0, 5),
    non_resolus: (d.non_resolus || []).slice(0, 4),
    liens_transversaux: (d.liens_transversaux || []).slice(0, 4),
    citations_cles: citations
  };
}

function buildMapPrompt(chunk, analyticsBrief) {
  const participants = Object.entries(chunk.participants || {})
    .map(([name, count]) => `${name}:${count}`).join(', ');
  const legend = Object.entries(chunk.byLetter || {})
    .map(([letter, name]) => `${letter}=${name}`).join(', ');
  return `Tu es un analyste conversationnel rigoureux. Tu lis la TRANCHE ${chunk.index + 1}/${chunk.total} d'une conversation WhatsApp, dans son intégralité (${chunk.messageCount} messages du ${chunk.startTimestamp} au ${chunk.endTimestamp} ; ${participants}${chunk.mediaCount ? ` ; ${chunk.mediaCount} médias` : ''}).

${analyticsBrief}

Légende : les lignes "== JJ/MM/AA ==" donnent la date ; chaque message commence par HH:MM puis son id puis la lettre de l'auteur (ex: "14:53 12 A: texte" = message #12). Une plage d'ids "12-18" = rafale de médias. [M] / [M×n] = média(s)/sticker(s)/vocal(aux) sans texte. Auteurs : ${legend}.
IMPORTANT : dans ta réponse JSON, écris toujours les VRAIS noms des auteurs (ex: ${Object.values(chunk.byLetter || {}).join(', ') || '...'}), jamais les lettres A/B, et pour les timestamps combine la date de l'en-tête avec l'heure du message (format JJ/MM/AA HH:MM).

MESSAGES DE CETTE TRANCHE (intégralité, ordre chronologique) :
${chunk.text}

TA MISSION : extraire la substance de CETTE tranche, sans inventer et sans généraliser à toute la conversation.
RÈGLES ABSOLUES :
- Toute citation doit être COPIÉE LITTÉRALEMENT depuis un message ci-dessus (max 180 caractères), avec son #id, son auteur et son timestamp exacts.
- Ne fabrique jamais un #id, une date ou une citation.
- Repère ce qui est concret, spécifique et révélateur : petites phrases, sous-entendus, sarcasme, taquineries, non-dits, tensions, alliances, demandes, aveux, changements de ton, blagues récurrentes, décisions, faits durables sur les participants.
- Distingue les faits observés de tes interprétations. Ne fais pas de psychologie de comptoir générique.

RÉPONDS UNIQUEMENT EN JSON VALIDE, sans markdown ni texte autour :
{
  "resume": "3-4 phrases précises : ce qui se passe, ton, évolution dans la tranche",
  "sujets": ["sujet précis — détail factuel"],
  "moments": [{"id": 123, "auteur": "...", "timestamp": "...", "citation": "texte EXACT", "type": "humour|conflit|tension|aveu|decision|plan|soutien|vanne|running_gag|changement_ton|demande|autre", "pourquoi": "en quoi c'est révélateur (1 phrase)"}],
  "dynamique": "4-5 phrases : qui initie, qui répond, qui esquive, qui taquine, qui s'excuse, qui domine la discussion, tensions, complicité, changements observables — avec indices concrets",
  "sous_entendus": ["observation subtile (sarcasme, non-dit, revendication, agacement...) + indice concret"],
  "ton": "ton dominant + variations dans la tranche",
  "tics": [{"auteur": "...", "expression": "expression exacte", "occurrences": 2, "exemple": "citation exacte"}],
  "faits": ["fait durable sur un participant ou la relation (études, travail, habitudes, événements, goûts) + preuve"],
  "non_resolus": ["question, tension ou sujet laissé en suspens"],
  "citations_cles": [{"id": 123, "auteur": "...", "timestamp": "...", "citation": "texte EXACT"}]
}
Limites : 5 moments max, 6 citations_cles max, 3 tics max, 3 sous_entendus max, 4 sujets max, 4 faits max. Les lignes [NON PERSONNEL] (publicité, lien, quiz, automatisation) ne servent jamais à déduire une personnalité ou une intention relationnelle. Distingue faits et interprétations. Une blague menaçante reste ambiguë sans contexte. N'invente aucune motivation ni opinion de tiers. Si les preuves manquent, écris « preuves insuffisantes ». Sois dense, concret et compact.`;
}

function buildPartialMergePrompt(dossiers, batchIndex, totalBatches, periodLabel) {
  const compact = dossiers.map((d, i) => ({ tranche: i + 1, ...compactDossier(d) }));
  const payload = fitObjectToBudget(compact, 4200);
  return `Tu es un enquêteur qui fusionne des analyses de tranches chronologiques d'une conversation WhatsApp.
LOT ${batchIndex + 1}/${totalBatches} — période couverte : ${periodLabel}.

ANALYSES DES TRANCHES (ordre chronologique) :
${JSON.stringify(payload)}

MISSION : produire une synthèse dense de cette période qui relie les tranches entre elles (continuité, répétitions, évolutions, contradictions, gags qui reviennent, tensions qui montent ou retombent).
RÈGLES :
- Copie les citations LITTÉRALEMENT (max 140 caractères), conserve #id, auteur, timestamp quand ils existent.
- N'invente aucune citation, aucun id, aucun fait.
- Relie explicitement les tranches (ex: "dès la tranche 1... puis dans la tranche 3...").
- Conserve les faits durables et les non-dits importants, même s'ils paraissent mineurs.

RÉPONDS UNIQUEMENT EN JSON VALIDE :
{
  "periode": "${periodLabel}",
  "resume": "4-5 phrases sur la période",
  "sujets": ["..."],
  "moments": [{"id": 123, "auteur": "...", "timestamp": "...", "citation": "texte EXACT", "type": "...", "pourquoi": "..."}],
  "dynamique": "4-5 phrases sur l'évolution des rapports dans cette période",
  "sous_entendus": ["..."],
  "ton": "...",
  "tics": [{"auteur": "...", "expression": "...", "occurrences": 2, "exemple": "citation exacte"}],
  "faits": ["..."],
  "non_resolus": ["..."],
  "liens_transversaux": ["écho/répétition/évolution entre tranches, avec citation et id"],
  "citations_cles": [{"id": 123, "auteur": "...", "timestamp": "...", "citation": "texte EXACT"}]
}
Limites : 6 moments max, 8 citations_cles max, 5 tics max, 4 sous_entendus max, 5 sujets max, 5 faits max. Sois dense et compact.`;
}

function buildGlobalSynthesisPrompt(dossiers, contextHint = '', monthlyCoverage = '') {
  const compact = dossiers.map((d, i) => ({ dossier: i + 1, ...compactDossier(d, { maxMoments: 5, maxQuotes: 6, maxResume: 220 }) }));
  const payload = fitObjectToBudget(compact, 2300);
  const contextBlock = contextHint ? `\nCONTEXTE :\n${contextHint}\n` : '';

  return `Tu es l'enquêteur-analyste principal. Tu dois produire le DOSSIER GLOBAL d'une conversation WhatsApp entière à partir de l'analyse de TOUTES ses tranches chronologiques et de statistiques calculées sur 100 % des messages.
${contextBlock}
COUVERTURE MENSUELLE CALCULÉE PAR LE CODE (tous les mois doivent être considérés) :
${monthlyCoverage}

ANALYSES DE TOUTES LES PÉRIODES (début → fin) :
${JSON.stringify(payload)}

MISSION : produire une synthèse courte où chaque rubrique apporte une information différente.
RÈGLES ABSOLUES :
- L'arc ne raconte que les changements observables par période ; les thèmes décrivent des sujets récurrents ; les patterns décrivent des comportements répétés. Ne répète pas la même idée entre rubriques.
- Chaque affirmation d'interprétation doit être liée à un ID de preuve Map. Ne réécris jamais une citation.
- Ne force pas une couverture début/milieu/fin si une période n'apporte rien de distinct.
- Ne calcule ni ne compare aucun chiffre dans le texte. Les statistiques chiffrées sont calculées et affichées par le code.
- Décris les comportements observables. N'infère pas pouvoir, intentions, motivations ou avis de tiers depuis des mots vides, un tic ou un délai. Une plaisanterie n'est pas une menace sans contexte. Les contenus [NON PERSONNEL] ne prouvent pas la personnalité.
- INTERDIT : phrases génériques valables pour n'importe quel groupe ("il est drôle", "elle est à l'écoute") sans preuve précise ; inventions ; citations reformulées.
- Si les preuves sont ambiguës, note la nuance au lieu d'affirmer.

RÉPONDS UNIQUEMENT EN JSON VALIDE, compact :
{
  "arc_chronologique": [
    {"periode": "DÉBUT", "dates": "MM/AAAA → MM/AAAA", "titre": "titre court", "description": "1 phrase sur le changement propre à cette période", "preuves": [{"id": 123}]}
  ],
  "themes_majeurs": [
    {"theme": "sujet distinct", "description": "1 phrase", "periodes": "périodes concernées", "citations": [123]}
  ],
  "patterns_transversaux": [
    {"pattern": "comportement distinct", "participants": ["..."], "citations": [123, 456], "interpretation": "1 phrase prudente", "pourquoi_invisible": ""}
  ],
  "sous_entendus": [{"observation": "...", "indice": 123, "participants": ["..."]}],
  "contradictions": [{"qui": "...", "contradiction": "...", "preuves": ["citation A", "citation B"]}],
  "running_gags": [{"gag": "...", "origine": "...", "evolution": "...", "citations": ["..."]}],
  "roles": {"NOM": "rôle nuancé + évolution + preuve"},
  "evolution": {"NOM": "comment il/elle a changé du début à la fin, avec dates", "relation": "..."},
  "faits_marquants": [{"date": "...", "fait": "...", "preuve": "..."}],
  "questions_ouvertes": ["..."],
  "preuves_clefs": [{"id": 123, "auteur": "...", "timestamp": "...", "citation": "texte EXACT", "moment": "début|milieu|fin", "type": "...", "pourquoi": "..."}]
}
Limites : 3 actes, 3 thèmes réellement distincts, 2 patterns, 2 sous-entendus, 1 contradiction, 2 running gags et 8 preuves clés. Omet une rubrique si elle répète une autre ou manque de preuve.`;
}

function compactParticipantStats(p) {
  return {
    nom: p.author,
    messages: p.messages,
    partDesMessages: `${p.sharePct}%`,
    motsParMessage: `moy ${p.avgWords}, médiane ${p.medianWords}`,
    reprisesDeBloc: `${p.initiated} (${p.initiatedPct}% des blocs)`,
    relancesApresSilence: `${p.sessionStarts} après ≥6h, ${p.restarts24h} après ≥24h`,
    tempsDeReponse: `moy ${p.avgResponseMin ?? '?'} min, médiane ${p.medianResponseMin ?? '?'} min`,
    reponsesRapidesMoins5Min: p.fastReplies,
    questionsPct: p.questionPct,
    exclamationsPct: p.exclamationPct,
    majusculesPct: p.uppercasePct,
    rires: p.laughs,
    medias: `${p.media} (${p.mediaPct}%)`,
    messagesConsecutifs: `${p.doubleTexts} (${p.doubleTextPct}%), rafale max ${p.maxBurst}`,
    derniersMots: p.lastWords,
    messagesNocturnes: `${p.nightMessages} (${p.nightPct}%)`,
    picActivite: p.peakHour,
    emojisFavoris: p.emojis.map(e => `${e.emoji}×${e.count}`).join(' '),
    expressionsRecurrentes: p.topExpressions.slice(0, 8).map(e => `«${e.expr}»×${e.count}`).join(', '),
    signaturesLinguistiques: p.signatureExpressions.slice(0, 6).map(e => `«${e.expr}»×${e.count}`).join(', '),
    lexiques: p.lexicons
  };
}

function buildParticipantPrompt(participant, quotes, globalDossier, otherRoles, analyticsDigestBrief, contextHint = '', isViewer = false) {
  const stats = compactParticipantStats(participant);
  const quoteLines = quotes.map(q => `#${q.id} [${q.timestamp}] ${truncate(q.message, 180)}`).join('\n');
  const dossier = fitObjectToBudget(globalDossier, 1500);
  const digest = fitTextToTokens(analyticsDigestBrief, 700);
  const contextBlock = contextHint ? `\nCONTEXTE :\n${contextHint}\n` : '';

  return `Tu es "Mike", analyste comédien de conversations WhatsApp — drôle et cash, mais surtout RIGOUREUX et NUANCÉ. Tu établis le dossier approfondi d'un participant à partir de TOUTE la conversation.
${contextBlock}
STATISTIQUES RÉELLES DE ${participant.author} (100 % de ses messages) :
${JSON.stringify(stats)}

CONTEXTE GLOBAL (100 % des messages) :
${digest}

DOSSIER GLOBAL DE LA CONVERSATION (toutes les périodes) :
${JSON.stringify(dossier)}

RÔLES DES AUTRES PARTICIPANTS :
${JSON.stringify(otherRoles || {})}

MESSAGES RÉELS DE ${participant.author} RÉPARTIS SUR TOUTE LA CHRONOLOGIE (#id [timestamp] message) :
${quoteLines}

MISSION : dresser un portrait approfondi, cohérent et étayé de ${participant.author} qui relie le début, le milieu et la fin de la conversation.
RÈGLES ABSOLUES :
- ${isViewer ? `CETTE PERSONNE EST L'UTILISATEUR. Adresse-toi directement à ${participant.author} en disant « tu/te/ton », comme si cette personne était en face de toi. Parle-lui franchement de sa place dans CETTE discussion, sans faire semblant de connaître ses pensées. Ne rédige pas un portrait à la troisième personne.` : `Rédige le portrait de ${participant.author} à la troisième personne, puisque ce profil n'est pas celui de l'utilisateur.`}
- Chaque affirmation forte doit être appuyée par une citation EXACTE (copiée d'un message ou du dossier global) et/ou un chiffre réel des statistiques.
- Utilise les VRAIS pourcentages et fréquences (ratio, temps de réponse, part des messages, tics).
- Parle de son évolution dans le temps, de ses contradictions, de son sous-texte, de ce que les autres réagissent à son comportement.
- Évite les descriptions génériques ; chaque phrase doit être spécifique à CETTE personne et à CETTE conversation.
- Reste drôle dans le ton (roast entre potes), sans être méchant sur santé/apparence/argent.
- Fais une lecture de la relation et des comportements observables, pas une liste de statistiques déguisée en personnalité. Relie les preuves du début, du milieu et de la fin et explique pourquoi elles comptent.
- Quand plusieurs interprétations sont possibles, nomme l'ambiguïté et propose l'autre lecture plausible au lieu de prétendre lire dans les pensées.
- Aucune citation inventée ; si tu cites entre guillemets, le texte doit être présent dans les messages/dossier fournis.

RÉPONDS UNIQUEMENT EN JSON VALIDE, sans markdown :
{
  "nom": "${participant.author}",
  "titre": "surnom drôle et spécifique",
  "role": "1 phrase sur son rôle observable, sans chiffre",
  "style_communication": "1 phrase qualitative, sans reprendre rythme, horaires ou compteurs",
  "signature_linguistique": "",
  "tics_de_langage": ["jusqu'à 4 expressions, sans lecture de caractère"],
  "ratio_initiateur_repondeur": "",
  "moment_revelateur": "",
  "evolution": "1 phrase sur un changement net, ou preuves insuffisantes",
  "sous_texte": "1 phrase prudente, ou preuves insuffisantes",
  "forces": ["au plus 1 observation distincte"],
  "angles_morts": ["au plus 1 observation distincte"],
  "relations": [{"avec": "NOM EXACT", "dynamique": "1 phrase qui n'est pas déjà dans le dossier global"}],
  "prediction_avis_groupe": "",
  "preuves": [{"citation": "texte EXACT", "timestamp": "...", "pourquoi": "..."}],
  "note_sur_10": 5,
  "justification_note": ""
}
3 preuves max. N'utilise pas de preuve déjà employée dans une autre rubrique du dossier global.`;
}

function compactParticipantForReport(p) {
  return {
    nom: p.nom,
    titre: p.titre,
    role: p.role,
    style_communication: p.style_communication,
    evolution: p.evolution,
    sous_texte: p.sous_texte,
    tics_de_langage: (p.tics_de_langage || []).slice(0, 4),
    moment_revelateur: p.moment_revelateur,
    note_sur_10: p.note_sur_10,
    justification_note: p.justification_note
  };
}

function buildAwardsPrompt(globalDossier, contextHint = '') {
  const dossier = fitObjectToBudget(globalDossier, 1700);
  const contextBlock = contextHint ? `\nCONTEXTE :\n${contextHint}\n` : '';
  return `Tu es "Mike", analyste comédien. Génère les AWARDS distinctifs d'une conversation WhatsApp entière à partir du dossier global.
${contextBlock}
DOSSIER GLOBAL :
${JSON.stringify(dossier)}

MISSION : proposer jusqu'à 4 awards créatifs, tous différents entre eux et des thèmes déjà présents, seulement si les preuves suffisent.
RÈGLES :
- Chaque award doit s'appuyer sur une preuve par ID déjà disponible dans le dossier.
- Chaque preuve_id ne peut servir qu'une fois dans les awards. N'étiquette pas deux fois le même pattern.
- N'invente aucune citation.
- "gagnant" = nom exact d'un participant + commentaire drôle ; "preuve_id" = id entier existant dans le dossier. Le code récupère le texte, l'auteur et la date exacts. Aucun calcul statistique.
- Réponds de façon compacte : une ligne par award, pas de texte autour.

RÉPONDS UNIQUEMENT EN JSON VALIDE :
{
  "awards": [
    {"categorie": "catégorie créative drôle", "gagnant": "Nom — commentaire bref", "preuve_id": 123}
  ]
}`;
}

function buildNarrativePrompt(globalDossier, participantsSummary, analyticsDigest, contextHint = '') {
  const dossier = fitObjectToBudget(globalDossier, 1800);
  const summary = fitObjectToBudget(participantsSummary, 650);
  const digest = fitTextToTokens(analyticsDigest, 1100);
  const contextBlock = contextHint ? `\nCONTEXTE :\n${contextHint}\n` : '';
  return `Tu es "Mike", analyste comédien de conversations WhatsApp — style dossier d'enquête + roast entre potes.
${contextBlock}
STATISTIQUES (100 % des messages) :
${digest}

DOSSIER GLOBAL (analyse transverse de toute la conversation) :
${JSON.stringify(dossier)}

PORTRAITS DES PARTICIPANTS :
${JSON.stringify(summary)}

MISSION : rédiger une seule observation transversale qui n'est pas déjà formulée dans l'arc, les thèmes, les patterns ou les portraits.
RÈGLES ABSOLUES :
- "dynamiques_cachees" : au plus 2 phrases. Si aucune observation nouvelle n'est justifiée, renvoie une chaîne vide.
- Chaque affirmation doit être proposition du dossier ou des stats ; n'invente aucune citation ni date.
- N'inclus aucun chiffre statistique ni comparaison numérique ; ceux-ci sont affichés depuis les calculs du code.
- Le ton est drôle, cash, vivant, mais jamais méchant sur santé/apparence/argent.
- Emojis avec parcimonie (1 max toutes les 2 lignes).

RÉPONDS UNIQUEMENT EN JSON VALIDE :
{
  "verdict_global": "une phrase de résumé, sans reprendre les titres des thèmes",
  "dynamiques_cachees": "une observation nouvelle ou vide",
  "verdict_final": ""
}`;
}

module.exports = {
  buildMapPrompt,
  buildPartialMergePrompt,
  buildGlobalSynthesisPrompt,
  buildParticipantPrompt,
  buildAwardsPrompt,
  buildNarrativePrompt,
  compactDossier,
  compactParticipantForReport,
  fitObjectToBudget,
  fitTextToTokens,
  truncate
};
