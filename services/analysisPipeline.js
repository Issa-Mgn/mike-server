/**
 * Pipeline d'analyse conversationnelle complète.
 *
 *  1. Analytics déterministes sur 100 % des messages
 *  2. Chunking exhaustif (chaque message est lu par le LLM)
 *  3. MAP : dossier structuré par tranche chronologique
 *  4. MERGE hiérarchique : fusion des tranches par lots
 *  5. GLOBAL : synthèse transversale de toute la conversation
 *  6. PARTICIPANT : portrait approfondi de chaque personne
 *  7. AWARDS distinctifs, sans seconde narration globale redondante
 *  8. Vérification des citations + assemblage
 */

const { countTokens } = require('../utils/tokenCounter');
const {
  computeConversationAnalytics,
  normalizeText,
  isNoiseToken,
  buildCompactAnalyticsBrief,
  buildParticipantEvidence
} = require('../utils/conversationAnalytics');
const { buildChunks } = require('../utils/chunking');
const { buildQuoteCorpus, verifyQuote, verifyEvidenceList, normalizeForQuote, verifyCitationRecord } = require('../utils/quoteVerifier');
const { extractConversationScenes } = require('../utils/sceneExtractor');
const { validateReport } = require('../utils/reportSchema');
const { isExcludedFromParticipants } = require('../utils/messageFilters');
const { parseJsonLoose } = require('../utils/jsonParser');
const {
  buildMapPrompt,
  buildPartialMergePrompt,
  buildGlobalSynthesisPrompt,
  buildParticipantPrompt,
  buildAwardsPrompt,
  buildNarrativePrompt,
  compactDossier,
  truncate
} = require('../prompts/analysisPrompts');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isFatalProviderError(error) {
  return Boolean(error?.fatal) || /Aucune clé API configurée/i.test(error?.message || '');
}

// Les périodes fusionnées sont des chaînes « début → fin ». Sans ce nettoyage,
// chaque vague de fusion concatène les chaînes précédentes et produit des
// périodes illisibles (et des doublons de dates).
function periodStart(period) {
  const parts = String(period || '').split('→').map(part => part.trim()).filter(Boolean);
  return parts[0] || '';
}

function periodEnd(period) {
  const parts = String(period || '').split('→').map(part => part.trim()).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function mergePeriods(first, last) {
  const start = periodStart(first);
  const end = periodEnd(last);
  if (start && end) return start === end ? start : `${start} → ${end}`;
  return start || end || '';
}

function uniqueSentences(texts, maxLength = 420) {
  const seen = new Set();
  const out = [];
  for (const text of texts || []) {
    for (const sentence of String(text || '').split(/(?<=[.!?])\s+/)) {
      const clean = sentence.trim();
      const key = normalizeForQuote(clean).slice(0, 140);
      if (!clean || !key || seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out.join(' ').slice(0, maxLength).trim();
}

async function runPool(items, concurrency, worker) {
  if (!items.length) return;
  let cursor = 0;
  let firstError = null;
  const count = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: count }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      try {
        await worker(items[idx], idx);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
  });
  await Promise.all(workers);
  if (firstError) throw firstError;
}

async function callJsonWithRetry(label, buildPrompt, options = {}, attempts = 2) {
  const system = options.system || 'Tu es un analyste conversationnel. Réponds uniquement en JSON valide, sans markdown.';
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      let userPrompt = buildPrompt(attempt);
      if (attempt > 0 && lastError) {
        // Rappel correctif : un modèle qui a produit un JSON tronqué ou mal formé
        // a tendance à répéter la même erreur si on renvoie exactement le même prompt.
        userPrompt += `\n\n[RAPPEL — ta réponse précédente était invalide (${lastError.message}). Réponds uniquement par un objet JSON complet et valide, sans texte autour, avec tous les champs demandés sous forme de tableaux JSON.]`;
      }
      const raw = await options.llmClient.chat(system, userPrompt, {
        jsonMode: true,
        temperature: options.temperature ?? 0.35,
        maxTokens: options.maxTokens || 1600,
        maxWaitMs: 45_000,
        maxRounds: 30,
        ...(options.chatOptions || {})
      });
      let parsed;
      try {
        parsed = parseJsonLoose(raw);
      } catch (error) {
        error.invalidOutput = true;
        throw error;
      }
      try {
        options.validate?.(parsed);
      } catch (error) {
        error.invalidOutput = true;
        throw error;
      }
      return parsed;
    } catch (error) {
      lastError = error;
      if (isFatalProviderError(error)) throw error;
      console.warn(`   ⚠️ ${label} : tentative ${attempt + 1}/${attempts} échouée — ${error.message}`);
      if (attempt < attempts - 1) await sleep(500 * (attempt + 1));
    }
  }
  throw lastError;
}

/**
 * Les LLM renvoient parfois un scalaire/objet au lieu d'un tableau malgré la
 * consigne. On répare au lieu de rejeter toute la réponse (et de perdre un
 * appel API ou de faire échouer l'analyse).
 */
function coerceArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined || value === '') return [];
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return [value];
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    const singleItemKeys = ['id', 'citation', 'expression', 'observation', 'pattern', 'theme', 'gag', 'preuve_id', 'texte'];
    if (keys.some(k => singleItemKeys.includes(k))) return [value];
    return Object.values(value);
  }
  return [value];
}

function validateMapResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MAP JSON invalide : objet attendu');
  // Liste alignée sur le JSON demandé par buildMapPrompt. MAP ne produit pas
  // de liens entre tranches ; cette information arrive à l'étape MERGE.
  for (const key of ['sujets', 'moments', 'sous_entendus', 'tics', 'faits', 'non_resolus', 'citations_cles']) {
    value[key] = coerceArray(value[key]);
  }
  for (const item of [...value.moments, ...value.citations_cles]) {
    if (!Number.isInteger(Number(item?.id))) throw new Error('MAP JSON invalide : preuve sans ID entier');
  }
  return value;
}

function validateDossierResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Dossier JSON invalide : objet attendu');
  for (const key of ['sujets', 'moments', 'sous_entendus', 'tics', 'faits', 'non_resolus', 'liens_transversaux', 'citations_cles']) {
    value[key] = coerceArray(value[key]);
  }
}

function validateGlobalResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Synthèse JSON invalide : objet attendu');
  for (const key of ['arc_chronologique', 'themes_majeurs', 'patterns_transversaux', 'preuves_clefs']) {
    value[key] = coerceArray(value[key]);
  }
}

function bindEvidence(item, messagesById, key = '') {
  if (typeof item === 'string' && /citation|preuve|indice/i.test(key)) {
    const target = normalizeForQuote(item);
    const matches = [...messagesById.entries()].filter(([, source]) => target.length >= 8 && normalizeForQuote(source.message).includes(target));
    if (matches.length !== 1) return null;
    const [id] = matches[0];
    return verifyCitationRecord({ id, citation: item }, messagesById);
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return Array.isArray(item) ? item.map(value => bindEvidence(value, messagesById, key)).filter(Boolean) : item;
  }
  if (typeof item.citation === 'string' && !Number.isInteger(Number(item.id))) {
    const target = normalizeForQuote(item.citation);
    const matches = [...messagesById.entries()].filter(([, source]) => target.length >= 8 && normalizeForQuote(source.message).includes(target));
    if (matches.length !== 1) return null;
    const [id] = matches[0];
    return verifyCitationRecord({ ...item, id }, messagesById);
  }
  const id = Number(item.id);
  const source = Number.isInteger(id) ? messagesById.get(id) : null;
  if (source && ('id' in item || 'citation' in item || 'auteur' in item || 'timestamp' in item)) {
    return verifyCitationRecord(item, messagesById);
  }
  if ('id' in item && !source) return null;
  return Object.fromEntries(Object.entries(item).map(([childKey, value]) => [childKey, bindEvidence(value, messagesById, childKey)]).filter(([, value]) => value !== null));
}

function capEvidenceReuse(value, seen = new Map()) {
  if (Array.isArray(value)) return value.map(item => capEvidenceReuse(item, seen)).filter(item => item !== null);
  if (!value || typeof value !== 'object') return value;
  if (Number.isInteger(value.id) && typeof value.citation === 'string') {
    const uses = seen.get(value.id) || 0;
    if (uses >= 1) return null;
    seen.set(value.id, uses + 1);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capEvidenceReuse(item, seen)]).filter(([, item]) => item !== null));
}

function wordsIn(value) {
  return normalizeForQuote(value).split(/\s+/).filter(Boolean).length;
}

function compactExactExcerpt(sourceText, maxChars = 120) {
  const text = String(sourceText || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  let excerpt = text.slice(0, maxChars);
  const minBoundary = Math.floor(maxChars * 0.55);
  let boundary = -1;
  for (const mark of ['. ', '! ', '? ', '; ', ', ']) {
    const idx = excerpt.lastIndexOf(mark);
    if (idx >= minBoundary) boundary = Math.max(boundary, idx + (mark === ', ' ? 0 : 1));
  }
  if (boundary > 0) {
    excerpt = excerpt.slice(0, boundary);
  } else {
    const lastSpace = excerpt.lastIndexOf(' ');
    if (lastSpace > 20) excerpt = excerpt.slice(0, lastSpace);
  }
  return excerpt.replace(/[\s,;:–—-]+$/g, '').trim();
}

function sanitizeInlineQuotes(value, corpus) {
  let out = String(value || '');
  if (!/[«»“”"]/.test(out)) return out;
  const patterns = [/«([^»]+)»/g, /“([^”]+)”/g, /"([^"]+)"/g];
  for (const re of patterns) {
    out = out.replace(re, (match, inner) => (corpus && verifyQuote(inner, corpus) ? match : ''));
  }
  return out.replace(/\s{2,}/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
}

function excerptAround(sourceText, needle) {
  const text = String(sourceText || '').replace(/\s+/g, ' ').trim();
  if (text.length <= 120) return text;
  const normalizedText = normalizeForQuote(text);
  const normalizedNeedle = normalizeForQuote(needle);
  if (!normalizedNeedle) return compactExactExcerpt(text, 120);
  // Repère la position approximative via les mots de l'expression dans le texte original.
  const needleWords = String(needle || '').split(/\s+/).filter(word => normalizeForQuote(word).length >= 2);
  let center = -1;
  const lower = normalizeText(text);
  for (const word of needleWords.length ? needleWords : [needle]) {
    const pos = lower.indexOf(normalizeText(String(word)));
    if (pos >= 0) { center = pos; break; }
  }
  if (center < 0 || normalizedText.length < normalizedNeedle.length) return compactExactExcerpt(text, 120);
  const start = Math.max(0, Math.min(center - 35, text.length - 120));
  let slice = text.slice(start, start + 120);
  if (start > 0) {
    const firstSpace = slice.indexOf(' ');
    if (firstSpace > 0 && firstSpace < 30) slice = slice.slice(firstSpace + 1);
  }
  if (start + 120 < text.length) {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace > 60) slice = slice.slice(0, lastSpace);
  }
  return slice.replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, '').trim();
}

function parseTicLine(raw) {
  const text = normalizeString(raw).trim();
  const firstSep = text.indexOf(' — ');
  if (firstSep <= 0) return null;
  const expression = text.slice(0, firstSep).trim().replace(/^[«"“']+|[»"”']+$/g, '').trim();
  const rest = text.slice(firstSep + 3).trim();
  const match = rest.match(/^#(\d+)\s*:\s*(.+)$/s);
  if (!match || !expression) return null;
  const tail = match[2].trim();
  const lastSep = tail.lastIndexOf(' — ');
  const excerptRaw = (lastSep > 0 ? tail.slice(0, lastSep) : tail).trim();
  const excerpt = excerptRaw.replace(/^[«"“']+|[»"”']+$/g, '').trim();
  const joke = lastSep > 0 ? tail.slice(lastSep + 3).trim() : '';
  if (!excerpt) return null;
  return { expression, id: Number(match[1]), excerpt, joke };
}

function containsQuoteText(source, submitted) {
  const haystack = normalizeForQuote(source);
  const needle = normalizeForQuote(submitted);
  return Boolean(needle && haystack.includes(needle));
}

const TIC_LOW_VALUE_TOKENS = new Set([
  // Verbes et tournures génériques qui ne constituent pas un tic distinctif.
  'avons', 'avez', 'allez', 'allons', 'fait', 'fais', 'faites', 'font', 'dis', 'dit', 'dire',
  'vois', 'voir', 'sais', 'sait', 'savez', 'peux', 'pouvez', 'peut', 'veux', 'voulez', 'veut',
  'prends', 'prenez', 'prend', 'mets', 'mettez', 'met', 'donne', 'donnez', 'viens', 'venez',
  'vient', 'pars', 'partez', 'part', 'arrive', 'arrivez', 'reste', 'restez', 'passe', 'passez',
  'regarde', 'regardez', 'ecoute', 'ecoutez', 'attends', 'attendez', 'attend', 'sommes', 'etes',
  'etait', 'etaient', 'sera', 'serai', 'serait', 'vais', 'vas', 'va', 'faut', 'falloir',
  'devrait', 'doit', 'doivent', 'peuvent', 'pourrait', 'pouvez', 'faisait', 'faisais', 'avait',
  'avais', 'avaient', 'aura', 'aurait', 'auront', 'seront', 'serez', 'serais', 'seraient',
  'allait', 'allaient', 'viennent', 'venu', 'venue', 'venir', 'parle', 'parler', 'repond',
  'repondre', 'aime', 'aimer', 'vouloir', 'pouvoir', 'rejoins', 'rejoindre', 'seulement',
  'aujourd', 'hui', 'hier', 'demain', 'matin', 'soir', 'maintenant', 'toujours', 'jamais',
  'souvent', 'parfois', 'encore', 'deja', 'deux', 'trois',
  // Noms de thèmes ou d'outils : ce sont des sujets de conversation, pas des tics de langage.
  'dieu', 'jesus', 'verset', 'versets', 'chapitre', 'chapitres', 'bible', 'eglise', 'priere',
  'cours', 'devoir', 'devoirs', 'projet', 'projets', 'expose', 'argent', 'somme', 'message',
  'messages', 'portable', 'telephone', 'tableur', 'document', 'documents', 'pdf', 'franc',
  'francs', 'prix', 'video', 'videos', 'photo', 'photos', 'groupe', 'classe', 'ecole',
  'universite', 'prof', 'profs', 'note', 'notes', 'matiere', 'matieres', 'composition',
  'compositions'
]);

function participantNameTokens(messagesById) {
  const names = new Set();
  for (const message of messagesById?.values() || []) {
    const first = normalizeText(message?.author || '').split(/[^a-z0-9]+/).filter(Boolean)[0];
    if (first && first.length >= 3) names.add(first);
  }
  return names;
}

function isAcceptableTicExpression(expression, participantNames = null) {
  const clean = normalizeString(expression || '').trim();
  if (clean.length < 3 || clean.length > 48) return false;
  if (!/\p{L}/u.test(clean)) return false;
  if (/\d/.test(clean)) return false;
  const normalized = normalizeText(clean).replace(/[’']/g, ' ');
  const parts = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  if (!parts.length) return false;
  if (parts.some(part => participantNames?.has(part))) return false;
  // Une expression d'un ou deux mots uniquement composée de mots vides, de
  // verbes banals ou de noms de sujets n'est pas un tic de langage.
  const allLowValue = parts.every(part => isNoiseToken(part) || TIC_LOW_VALUE_TOKENS.has(part));
  if (parts.length <= 2 && allLowValue) return false;
  return true;
}

function groundParticipantTics(profile, messagesById, pStat = null) {
  if (!profile || typeof profile !== 'object') return profile;
  const author = profile.nom;
  const authorMessages = [...(messagesById?.values() || [])]
    .filter(message => message?.author === author && !['bot', 'system', 'non_personal'].includes(message.sourceType));
  const participantNames = participantNameTokens(messagesById);
  const grounded = [];
  const seen = new Set();
  const seenExpressions = new Set();
  const pushTic = (text, expression) => {
    const key = normalizeForQuote(text);
    const exprKey = normalizeText(expression || '').replace(/[^a-z0-9]+/g, ' ').trim();
    const covered = exprKey && [...seenExpressions].some(seen => ` ${seen} `.includes(` ${exprKey} `));
    if (!key || seen.has(key) || !exprKey || seenExpressions.has(exprKey) || covered) return;
    seen.add(key);
    seenExpressions.add(exprKey);
    grounded.push(text);
  };

  for (const raw of ensureArray(profile.tics_de_langage)) {
    const text = normalizeString(raw).trim();
    if (!text || grounded.length >= 10) continue;
    const parsed = parseTicLine(text);
    if (!parsed) continue;
    if (!isAcceptableTicExpression(parsed.expression, participantNames)) continue;
    let source = messagesById?.get(parsed.id);
    let excerpt = parsed.excerpt;
    let excerptOk = source && source.author === author && containsQuoteText(source.message, excerpt);
    if (!excerptOk) {
      const matches = authorMessages.filter(message => containsQuoteText(message.message, excerpt));
      if (matches.length === 1) {
        source = matches[0];
        excerptOk = true;
      }
    }
    if (!excerptOk || !source) continue;
    // L'expression doit réellement figurer dans le message cité ET dans l'extrait.
    if (!containsQuoteText(source.message, parsed.expression) || !containsQuoteText(excerpt, parsed.expression)) continue;
    if (excerpt.length > 120) {
      excerpt = excerptAround(excerpt, parsed.expression);
      if (excerpt.length > 120 || !containsQuoteText(excerpt, parsed.expression)) continue;
    }
    const joke = parsed.joke ? ` — ${parsed.joke}` : '';
    const rebuilt = `${parsed.expression} — #${source.id} : ${excerpt}${joke}`;
    pushTic(rebuilt, parsed.expression);
  }

  // Complète avec des expressions réellement répétées et attestées dans les
  // messages du participant quand le modèle a fourni peu de tics solides.
  if (grounded.length < 10 && pStat) {
    const candidates = [
      ...ensureArray(pStat.repeatedPhrases),
      ...ensureArray(pStat.signatureExpressions),
      ...ensureArray(pStat.topExpressions)
    ];
    for (const candidate of candidates) {
      if (grounded.length >= 10) break;
      const expr = normalizeString(candidate?.expr || '').trim();
      if (!isAcceptableTicExpression(expr, participantNames)) continue;
      const id = Number(candidate?.example?.id);
      const source = Number.isInteger(id) ? messagesById?.get(id) : null;
      if (!expr || !source || source.author !== author) continue;
      if (!containsQuoteText(source.message, expr)) continue;
      const excerpt = excerptAround(source.message, expr);
      if (!excerpt || !containsQuoteText(excerpt, expr)) continue;
      const count = Number(candidate.count);
      const note = Number.isFinite(count) && count >= 2
        ? `répété ${count} fois dans le chat`
        : 'expression récurrente du dossier';
      pushTic(`${expr} — #${source.id} : ${excerpt} — ${note}.`, expr);
    }
  }

  profile.tics_de_langage = grounded.slice(0, 10);
  return profile;
}

function collectReferencedIds(text) {
  const ids = [];
  const matches = String(text || '').matchAll(/#(\d{1,7})\b/g);
  for (const match of matches) {
    const id = Number(match[1]);
    if (Number.isInteger(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function verifiedCitationForId(id, messagesById) {
  const record = verifyCitationRecord({ id: Number(id) }, messagesById);
  return record ? {
    id: record.id,
    auteur: record.auteur,
    timestamp: record.timestamp,
    citation: record.citation
  } : null;
}

/**
 * Les modèles écrivent souvent les #id dans le texte (description, origine…)
 * mais oublient le tableau citations/preuves. On relie ces #id vérifiés pour
 * ne pas perdre la preuve au moment de l'assemblage.
 */
function repairGlobalEvidence(dossier, messagesById) {
  if (!dossier || typeof dossier !== 'object') return dossier;
  const citationFromText = (text) => {
    for (const id of collectReferencedIds(text)) {
      const citation = verifiedCitationForId(id, messagesById);
      if (citation) return citation;
    }
    return null;
  };
  const citationsFromText = (text, limit = 2) => collectReferencedIds(text)
    .map(id => verifiedCitationForId(id, messagesById))
    .filter(Boolean)
    .slice(0, limit);

  for (const act of ensureArray(dossier.arc_chronologique)) {
    if (!ensureArray(act.preuves).length) {
      const citation = citationFromText(`${act.titre || ''} ${act.description || ''}`);
      if (citation) act.preuves = [citation];
    }
  }
  for (const theme of ensureArray(dossier.themes_majeurs)) {
    if (!ensureArray(theme.citations).length) {
      const citations = citationsFromText(`${theme.theme || ''} ${theme.description || ''}`);
      if (citations.length) theme.citations = citations;
    }
  }
  for (const pattern of ensureArray(dossier.patterns_transversaux)) {
    if (!ensureArray(pattern.citations).length) {
      const citations = citationsFromText(`${pattern.pattern || ''} ${pattern.interpretation || ''}`);
      if (citations.length) pattern.citations = citations;
    }
  }
  for (const item of ensureArray(dossier.sous_entendus)) {
    if (!item.indice || (typeof item.indice === 'object' && !Number.isInteger(Number(item.indice.id)))) {
      const citation = citationFromText(item.observation || '');
      if (citation) item.indice = citation;
    }
  }
  for (const item of ensureArray(dossier.contradictions)) {
    if (!ensureArray(item.preuves).length) {
      const citations = citationsFromText(`${item.qui || ''} ${item.contradiction || ''}`);
      if (citations.length) item.preuves = citations;
    }
  }
  for (const gag of ensureArray(dossier.running_gags)) {
    if (!ensureArray(gag.citations).length) {
      const citations = citationsFromText(`${gag.gag || ''} ${gag.origine || ''} ${gag.evolution || ''}`);
      if (citations.length) gag.citations = citations;
    }
  }
  for (const fact of ensureArray(dossier.faits_marquants)) {
    if (!fact.preuve || (typeof fact.preuve === 'string' && !Number.isInteger(Number(fact.preuve)))) {
      const citation = citationFromText(`${fact.date || ''} ${fact.fait || ''}`);
      if (citation) fact.preuve = citation;
    }
  }

  // Enrichit les preuves clés avec celles déjà vérifiées dans les rubriques.
  const proofIds = new Set(ensureArray(dossier.preuves_clefs).map(p => Number(p?.id)).filter(Number.isInteger));
  if (ensureArray(dossier.preuves_clefs).length < 8) {
    const pool = [
      ...ensureArray(dossier.preuves_clefs),
      ...ensureArray(dossier.arc_chronologique).flatMap(act => ensureArray(act.preuves)),
      ...ensureArray(dossier.themes_majeurs).flatMap(theme => ensureArray(theme.citations)),
      ...ensureArray(dossier.patterns_transversaux).flatMap(pattern => ensureArray(pattern.citations)),
      ...ensureArray(dossier.contradictions).flatMap(item => ensureArray(item.preuves)),
      ...ensureArray(dossier.running_gags).flatMap(gag => ensureArray(gag.citations))
    ];
    const enriched = [...ensureArray(dossier.preuves_clefs)];
    for (const item of pool) {
      if (enriched.length >= 10) break;
      const id = Number(item?.id ?? item);
      if (!Number.isInteger(id) || proofIds.has(id)) continue;
      const citation = verifiedCitationForId(id, messagesById);
      if (!citation) continue;
      proofIds.add(id);
      enriched.push({ ...citation, moment: '', type: '', pourquoi: '' });
    }
    dossier.preuves_clefs = enriched;
  }
  return dossier;
}

function withoutArcPreuves(dossier) {
  if (!dossier || typeof dossier !== 'object') return dossier;
  return {
    ...dossier,
    arc_chronologique: ensureArray(dossier.arc_chronologique).map(({ preuves, ...act }) => act)
  };
}

function enforceCommentedEvidence(value, messagesById, seenIds = new Set(), parentComment = '', corpus = null) {
  if (!corpus) corpus = buildQuoteCorpus([...messagesById.values()]);
  if (Array.isArray(value)) {
    return value.map(item => enforceCommentedEvidence(item, messagesById, seenIds, parentComment, corpus)).filter(item => item !== null);
  }
  if (typeof value === 'string') return sanitizeInlineQuotes(value, corpus);
  if (!value || typeof value !== 'object') return value;

  const ownComment = ['pourquoi', 'commentaire', 'interpretation', 'observation', 'description', 'fait', 'contradiction', 'gag', 'origine', 'evolution', 'role', 'gagnant', 'categorie']
    .map(key => value[key]).filter(item => typeof item === 'string' && item.trim()).join(' ');
  const comment = ownComment || parentComment;
  const evidenceId = Number(value.id);
  const hasQuote = Number.isInteger(evidenceId) && (
    typeof value.citation === 'string' || typeof value.preuve === 'string' || typeof value.quote === 'string' ||
    messagesById?.has(evidenceId)
  );
  if (hasQuote) {
    const verified = verifyCitationRecord(value, messagesById);
    if (!verified || seenIds.has(verified.id)) return null;
    const commentWords = wordsIn(comment);
    if (commentWords < 4) return null;
    const submitted = [value.citation, value.preuve, value.quote]
      .find(candidate => typeof candidate === 'string' && candidate.trim());
    let baseText = verified.citation;
    if (submitted && normalizeForQuote(verified.citation).includes(normalizeForQuote(submitted))) {
      baseText = submitted.trim();
    }
    if (wordsIn(baseText) < 4 && wordsIn(verified.citation) >= 4) baseText = verified.citation;
    const excerpt = compactExactExcerpt(baseText);
    if (!excerpt || excerpt.length < 4 || excerpt.length > 120 || wordsIn(excerpt) < 4) return null;
    const quoteKey = `quote:${normalizeForQuote(excerpt)}`;
    if (seenIds.has(quoteKey)) return null;
    seenIds.add(verified.id);
    seenIds.add(quoteKey);
    return {
      ...value,
      id: verified.id,
      auteur: verified.auteur,
      timestamp: verified.timestamp,
      ...(value.categorie ? {} : { pourquoi: normalizeString(value.pourquoi || value.commentaire || comment) }),
      ...(typeof value.citation === 'string' ? { citation: excerpt } : {}),
      ...(typeof value.preuve === 'string' ? { preuve: excerpt } : {}),
      ...(typeof value.quote === 'string' ? { quote: excerpt } : {}),
      ...(!['citation', 'preuve', 'quote'].some(key => typeof value[key] === 'string') ? { citation: excerpt } : {})
    };
  }

  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'tics_de_langage' && Array.isArray(child)) {
      // Un tic est un libellé libre (expression + #id + extrait + vanne) :
      // on doit préserver son texte, pas effacer l'expression entre guillemets.
      out[key] = child
        .map(item => (typeof item === 'string' ? item.trim() : ''))
        .filter(item => item.length > 0);
    } else if (['citations', 'preuves'].includes(key) && Array.isArray(child)) {
      const maxForBlock = key === 'preuves' && value.nom ? 3 : 1;
      out[key] = child.slice(0, maxForBlock)
        .map(item => enforceCommentedEvidence(item, messagesById, seenIds, comment, corpus))
        .filter(item => item !== null);
    } else if (key === 'preuves_clefs') {
      continue;
    } else {
      out[key] = enforceCommentedEvidence(child, messagesById, seenIds, comment, corpus);
    }
  }
  return out;
}

function bindMapEvidence(dossier, chunk, messagesById) {
  const allowed = new Set();
  for (let id = chunk.startId; id <= chunk.endId; id++) allowed.add(id);
  for (const key of ['moments', 'citations_cles']) {
    dossier[key] = ensureArray(dossier[key]).map(item => {
      const id = Number(item.id);
      if (!allowed.has(id) || !messagesById.has(id)) return null;
      const source = messagesById.get(id);
      if (item.auteur && item.auteur !== source.author) return null;
      return verifyCitationRecord(item, messagesById);
    }).filter(Boolean);
  }
  return dossier;
}

function ensureArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeString(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && (() => { try { JSON.parse(trimmed); return true; } catch { return false; } })()) return '';
    return v;
  }
  if (typeof v === 'object') return '';
  return String(v);
}

function normalizeDossier(d) {
  const obj = (d && typeof d === 'object') ? d : {};
  return {
    periode: normalizeString(obj.periode || obj.periode_couverte || ''),
    resume: normalizeString(obj.resume || obj.periode_resume || ''),
    sujets: ensureArray(obj.sujets).map(s => normalizeString(s)),
    moments: ensureArray(obj.moments).map(m => (typeof m === 'object' && m ? {
      id: m.id ?? null,
      auteur: normalizeString(m.auteur),
      timestamp: normalizeString(m.timestamp),
      citation: normalizeString(m.citation),
      type: normalizeString(m.type),
      pourquoi: normalizeString(m.pourquoi || m.pourquoi_notable)
    } : { citation: normalizeString(m) })),
    dynamique: normalizeString(obj.dynamique),
    sous_entendus: ensureArray(obj.sous_entendus).map(s => normalizeString(s)),
    ton: normalizeString(obj.ton || (typeof obj.emotions_ton === 'string' ? obj.emotions_ton : obj.emotions_ton?.global)),
    tics: ensureArray(obj.tics).map(t => (typeof t === 'object' && t ? {
      auteur: normalizeString(t.auteur),
      expression: normalizeString(t.expression),
      occurrences: Number(t.occurrences ?? t.occurrences_dans_tranche) || 0,
      exemple: normalizeString(t.exemple || t.citation_exacte)
    } : { expression: normalizeString(t), occurrences: 0, exemple: '' })),
    faits: ensureArray(obj.faits).map(s => normalizeString(s)),
    non_resolus: ensureArray(obj.non_resolus).map(s => normalizeString(s)),
    liens_transversaux: ensureArray(obj.liens_transversaux).map(s => normalizeString(s)),
    citations_cles: ensureArray(obj.citations_cles).map(c => (typeof c === 'object' && c ? {
      id: c.id ?? null,
      auteur: normalizeString(c.auteur),
      timestamp: normalizeString(c.timestamp),
      citation: normalizeString(c.citation)
    } : { citation: normalizeString(c) }))
  };
}

function fallbackMergedDossier(group) {
  const base = normalizeDossier({
    periode: mergePeriods(group[0]?.periode, group[group.length - 1]?.periode),
    resume: group.map(d => d.resume).filter(Boolean).join(' ').slice(0, 800),
    sujets: group.flatMap(d => d.sujets || []).slice(0, 10),
    moments: group.flatMap(d => d.moments || []).slice(0, 12),
    dynamique: group.map(d => d.dynamique).filter(Boolean).join(' ').slice(0, 500),
    sous_entendus: group.flatMap(d => d.sous_entendus || []).slice(0, 8),
    ton: group.map(d => d.ton).filter(Boolean).join(' | '),
    tics: group.flatMap(d => d.tics || []).slice(0, 10),
    faits: group.flatMap(d => d.faits || []).slice(0, 10),
    non_resolus: group.flatMap(d => d.non_resolus || []).slice(0, 8),
    liens_transversaux: group.flatMap(d => d.liens_transversaux || []).slice(0, 8),
    citations_cles: group.flatMap(d => d.citations_cles || []).slice(0, 14)
  });
  return base;
}

function groupDossiersForMerge(dossiers, maxGroupTokens = 2600, maxGroupSize = 6) {
  const groups = [];
  let current = [];
  let currentTokens = 0;
  for (const dossier of dossiers) {
    const compact = compactDossier(dossier);
    const tokens = countTokens(JSON.stringify(compact));
    if (current.length && (currentTokens + tokens > maxGroupTokens || current.length >= maxGroupSize)) {
      groups.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(dossier);
    currentTokens += tokens;
  }
  if (current.length) groups.push(current);
  return groups;
}

function isIdLike(value) {
  return value !== null && value !== undefined && value !== '' &&
    Number.isInteger(Number(value)) && Number(value) > 0;
}

function normalizeGlobalDossier(d) {
  const obj = (d && typeof d === 'object') ? d : {};
  const dyn = obj.dynamique_relationnelle;
  return {
    verdict_global: normalizeString(obj.verdict_global),
    arc_chronologique: ensureArray(obj.arc_chronologique).map(a => (typeof a === 'object' && a ? {
      periode: normalizeString(a.periode),
      dates: normalizeString(a.dates),
      titre: normalizeString(a.titre),
      description: normalizeString(a.description),
      preuves: ensureArray(a.preuves).map(p => (typeof p === 'object' && p ? {
        id: p.id ?? null,
        citation: normalizeString(p.citation),
        auteur: normalizeString(p.auteur),
        timestamp: normalizeString(p.timestamp)
      } : { citation: normalizeString(p) }))
    } : { titre: normalizeString(a) })),
    themes_majeurs: ensureArray(obj.themes_majeurs).map(t => (typeof t === 'object' && t ? {
      theme: normalizeString(t.theme),
      description: normalizeString(t.description),
      periodes: normalizeString(t.periodes),
      citations: ensureArray(t.citations).map(c => isIdLike(c) ? { id: Number(c) } : normalizeString(c))
    } : { theme: normalizeString(t) })),
    patterns_transversaux: ensureArray(obj.patterns_transversaux).map(p => (typeof p === 'object' && p ? {
      pattern: normalizeString(p.pattern),
      participants: ensureArray(p.participants).map(normalizeString),
      citations: ensureArray(p.citations).map(c => isIdLike(c) ? { id: Number(c) } : (typeof c === 'object' && c ? {
        id: c.id ?? null,
        citation: normalizeString(c.citation),
        auteur: normalizeString(c.auteur),
        timestamp: normalizeString(c.timestamp)
      } : { citation: normalizeString(c) })),
      interpretation: normalizeString(p.interpretation),
      pourquoi_invisible: normalizeString(p.pourquoi_invisible)
    } : { pattern: normalizeString(p) })),
    dynamique_relationnelle: dyn && typeof dyn === 'object' && !Array.isArray(dyn)
      ? Object.fromEntries(Object.entries(dyn).map(([k, v]) => [k, normalizeString(v)]))
      : (normalizeString(dyn) ? { resume: normalizeString(dyn) } : {}),
    sous_entendus: ensureArray(obj.sous_entendus).map(s => (typeof s === 'object' && s ? {
      observation: normalizeString(s.observation),
      indice: isIdLike(s.indice) ? { id: Number(s.indice) } : normalizeString(s.indice),
      participants: ensureArray(s.participants).map(normalizeString)
    } : { observation: normalizeString(s), indice: '', participants: [] })),
    contradictions: ensureArray(obj.contradictions).map(c => (typeof c === 'object' && c ? {
      qui: normalizeString(c.qui),
      contradiction: normalizeString(c.contradiction),
      preuves: ensureArray(c.preuves).map(p => isIdLike(p) ? { id: Number(p) } : normalizeString(p))
    } : { qui: '', contradiction: normalizeString(c), preuves: [] })),
    running_gags: ensureArray(obj.running_gags).map(g => (typeof g === 'object' && g ? {
      gag: normalizeString(g.gag),
      origine: normalizeString(g.origine),
      evolution: normalizeString(g.evolution),
      citations: ensureArray(g.citations).map(c => isIdLike(c) ? { id: Number(c) } : normalizeString(c))
    } : { gag: normalizeString(g), origine: '', evolution: '', citations: [] })),
    roles: (obj.roles && typeof obj.roles === 'object' && !Array.isArray(obj.roles))
      ? Object.fromEntries(Object.entries(obj.roles).map(([k, v]) => [k, normalizeString(v)]))
      : {},
    evolution: (obj.evolution && typeof obj.evolution === 'object' && !Array.isArray(obj.evolution))
      ? Object.fromEntries(Object.entries(obj.evolution).map(([k, v]) => [k, normalizeString(v)]))
      : (normalizeString(obj.evolution) ? { resume: normalizeString(obj.evolution) } : {}),
    faits_marquants: ensureArray(obj.faits_marquants).map(f => (typeof f === 'object' && f ? {
      date: normalizeString(f.date),
      fait: normalizeString(f.fait),
      preuve: isIdLike(f.preuve) ? { id: Number(f.preuve) } : normalizeString(f.preuve)
    } : { date: '', fait: normalizeString(f), preuve: '' })),
    questions_ouvertes: ensureArray(obj.questions_ouvertes).map(normalizeString),
    preuves_clefs: ensureArray(obj.preuves_clefs).map(p => (typeof p === 'object' && p ? {
      id: p.id ?? null,
      auteur: normalizeString(p.auteur),
      timestamp: normalizeString(p.timestamp),
      citation: normalizeString(p.citation || p.preuve),
      moment: normalizeString(p.moment),
      type: normalizeString(p.type),
      pourquoi: normalizeString(p.pourquoi)
    } : { citation: normalizeString(p), auteur: '', timestamp: '', moment: '', type: '', pourquoi: '' }))
  };
}

function buildFallbackGlobalDossier(dossiers, analytics) {
  const parts = dossiers.map((d, i) => ({ d, i }));
  const actCount = Math.min(3, Math.max(1, parts.length));
  const actSize = Math.max(1, Math.ceil(parts.length / actCount));
  const actLabels = ['Début de la conversation', 'Milieu de la conversation', 'Fin de la conversation'];
  const arc = [];
  for (let i = 0; i < parts.length; i += actSize) {
    const group = parts.slice(i, i + actSize).map(x => x.d);
    const idx = arc.length;
    arc.push({
      periode: actCount === 1 ? 'DÉBUT → FIN' : (['DÉBUT', 'MILIEU', 'FIN'][idx] || `ACTE ${idx + 1}`),
      dates: mergePeriods(group[0]?.periode, group[group.length - 1]?.periode),
      titre: actLabels[Math.min(idx, actLabels.length - 1)],
      description: uniqueSentences(group.map(d => d.resume).filter(Boolean), 420),
      preuves: group.flatMap(d => (d.citations_cles || []).slice(0, 2)).slice(0, 3)
    });
  }
  const allCitations = dedupeQuotes(
    dossiers.flatMap(d => d.citations_cles || []).filter(c => c?.citation)
  );
  const questions = [];
  const seenQuestions = new Set();
  for (const d of dossiers) {
    for (const q of d.non_resolus || []) {
      const clean = normalizeString(q).trim();
      const key = normalizeForQuote(clean).slice(0, 120);
      if (!clean || seenQuestions.has(key)) continue;
      seenQuestions.add(key);
      questions.push(clean);
    }
  }
  const transversal = [];
  const seenTransversal = new Set();
  for (const d of dossiers) {
    for (const lien of d.liens_transversaux || []) {
      const clean = normalizeString(lien).trim();
      const key = normalizeForQuote(clean).slice(0, 120);
      if (!clean || seenTransversal.has(key)) continue;
      seenTransversal.add(key);
      transversal.push(clean);
    }
  }
  const sousEntendus = [];
  const seenSousEntendus = new Set();
  for (const d of dossiers) {
    for (const item of d.sous_entendus || []) {
      const clean = normalizeString(item).trim();
      const key = normalizeForQuote(clean).slice(0, 120);
      if (!clean || seenSousEntendus.has(key)) continue;
      seenSousEntendus.add(key);
      sousEntendus.push({ observation: clean, indice: '', participants: [] });
    }
  }
  return normalizeGlobalDossier({
    verdict_global: '',
    arc_chronologique: arc,
    themes_majeurs: [],
    patterns_transversaux: transversal.slice(0, 4).map(lien => {
      const firstSentence = String(lien).split(/(?<=[.!?])\s+/)[0] || lien;
      return {
        pattern: truncate(firstSentence, 110),
        participants: [],
        citations: [],
        interpretation: lien,
        pourquoi_invisible: ''
      };
    }),
    dynamique_relationnelle: {},
    sous_entendus: sousEntendus.slice(0, 4),
    contradictions: [],
    running_gags: [],
    roles: {},
    evolution: {},
    faits_marquants: [],
    questions_ouvertes: questions.slice(0, 6),
    preuves_clefs: allCitations.slice(0, 12).map(c => ({
      id: c.id, auteur: c.auteur, timestamp: c.timestamp, citation: c.citation, moment: '', type: '', pourquoi: ''
    }))
  });
}

function buildDeterministicRelationship(analytics) {
  const people = Object.values(analytics.participants || {});
  const graphiques = {
    equilibre: {
      total: analytics.totalMessages || 0,
      items: people.map(p => ({
        nom: p.author,
        messages: p.messages,
        part: p.sharePct
      }))
    },
    initiative: {
      total: analytics.blockCount || 0,
      items: people.map(p => ({
        nom: p.author,
        blocs: p.initiated,
        part: p.initiatedPct
      }))
    },
    disponibilite: {
      items: people.map(p => ({
        nom: p.author,
        moyenneMin: p.medianResponseMin,
        medianeMin: p.medianResponseMin,
        rapides: p.fastReplies,
        rapidesPct: p.fastReplyPct
      }))
    }
  };
  return {
    equilibre: people.map(p => `${p.author} : ${p.messages} messages (${p.sharePct} %)`).join(' · '),
    initiative: people.map(p => `${p.author} : ${p.initiated} blocs initiés (${p.initiatedPct} %)`).join(' · '),
    disponibilite_et_reponse: people.map(p => `${p.author} : ${p.medianResponseMin === null ? 'temps médian indisponible' : `${p.medianResponseMin} min de réponse médiane`} ; ${p.fastReplies} réponses en moins de 5 min`).join(' · '),
    graphiques
  };
}

function dedupeByLabel(items, key) {
  const seen = new Set();
  return ensureArray(items).filter(item => {
    const label = normalizeForQuote(item?.[key] || '');
    if (!label || seen.has(label)) return false;
    seen.add(label);
    return true;
  });
}

function limitGlobalSections(dossier) {
  dossier.arc_chronologique = ensureArray(dossier.arc_chronologique).slice(0, 6);
  dossier.themes_majeurs = dedupeByLabel(dossier.themes_majeurs, 'theme').slice(0, 5);
  dossier.patterns_transversaux = dedupeByLabel(dossier.patterns_transversaux, 'pattern').slice(0, 4);
  dossier.sous_entendus = ensureArray(dossier.sous_entendus).slice(0, 4);
  dossier.contradictions = ensureArray(dossier.contradictions).slice(0, 3);
  dossier.running_gags = dedupeByLabel(dossier.running_gags, 'gag').slice(0, 4);
  dossier.faits_marquants = ensureArray(dossier.faits_marquants).slice(0, 8);
  dossier.questions_ouvertes = ensureArray(dossier.questions_ouvertes).slice(0, 8);
  dossier.preuves_clefs = ensureArray(dossier.preuves_clefs).slice(0, 12);
  for (const theme of dossier.themes_majeurs) theme.citations = ensureArray(theme.citations).slice(0, 2);
  for (const pattern of dossier.patterns_transversaux) pattern.citations = ensureArray(pattern.citations).slice(0, 2);
  for (const gag of dossier.running_gags) gag.citations = ensureArray(gag.citations).slice(0, 2);
  for (const contradiction of dossier.contradictions) contradiction.preuves = ensureArray(contradiction.preuves).slice(0, 2);
  return dossier;
}

function buildParticipantFallback(pStat, globalDossier, gender = 'unspecified') {
  const role = globalDossier?.roles?.[pStat.author] || '';
  // Un portrait non généré ne doit pas se déguiser en vrai dossier avec des
  // tics qui sont en réalité des onomatopées ou des statistiques recrachées.
  return {
    nom: pStat.author,
    accord_genre: gender,
    titre: '',
    role: role || '',
    style_communication: '',
    signature_linguistique: '',
    tics_de_langage: [],
    ratio_initiateur_repondeur: '',
    moment_revelateur: '',
    evolution: globalDossier?.evolution?.[pStat.author] || '',
    sous_texte: '',
    forces: [],
    angles_morts: [],
    relations: [],
    prediction_avis_groupe: '',
    preuves: [],
    note_sur_10: null,
    justification_note: ''
  };
}

function normalizeParticipantProfile(raw, author, corpus, messages, gender = 'unspecified') {
  const obj = (raw && typeof raw === 'object') ? raw : {};
  const tics = ensureArray(obj.tics_de_langage).map(t => {
    if (typeof t === 'string') return t;
    if (t && typeof t === 'object') {
      const expression = normalizeString(t.expression || t.tic || t.libelle || '').trim();
      const citation = normalizeString(t.citation || t.exemple || t.extrait || '').trim();
      const comment = normalizeString(t.commentaire || t.pourquoi || t.vanne || '').trim();
      const freq = t.frequence || t.occurrences;
      return [
        expression ? `« ${expression} »` : (citation ? `« ${citation} »` : ''),
        freq ? `(${freq})` : '',
        expression && citation ? `#id : ${citation}` : '',
        comment
      ].filter(Boolean).join(' — ');
    }
    return normalizeString(t);
  }).filter(Boolean);
  const preuvesRaw = ensureArray(obj.preuves).map(p => (typeof p === 'object' && p ? {
    citation: normalizeString(p.citation || p.texte || p.quote),
    timestamp: normalizeString(p.timestamp),
    pourquoi: normalizeString(p.pourquoi)
  } : { citation: normalizeString(p), timestamp: '', pourquoi: '' })).filter(p => p.citation);
  const verified = verifyEvidenceList(preuvesRaw, corpus).verified.flatMap(proof => {
    const quote = normalizeForQuote(proof.citation);
    if (quote.length < 8) return [];
    const matches = messages.filter(message => message.author === author && normalizeForQuote(message.message).includes(quote));
    if (!matches.length) return [];
    // Plusieurs messages identiques du même auteur restent une preuve valable.
    const source = matches[0];
    return [{ id: source.id, citation: source.message, timestamp: source.timestamp, auteur: source.author, pourquoi: proof.pourquoi }];
  }).slice(0, 3);
  let rawScoreValue = obj.note_sur_10;
  if (typeof rawScoreValue === 'string') {
    const match = rawScoreValue.match(/(\d+(?:[.,]\d+)?)/);
    rawScoreValue = match ? Number(match[1].replace(',', '.')) : NaN;
  }
  const rawScore = Number(rawScoreValue);
  const note = Number.isFinite(rawScore) && rawScore >= 1 && rawScore <= 10 ? rawScore : null;
  return {
    nom: author,
    accord_genre: gender,
    titre: normalizeString(obj.titre || ''),
    role: normalizeString(obj.role || ''),
    style_communication: normalizeString(obj.style_communication || ''),
    signature_linguistique: normalizeString(obj.signature_linguistique || ''),
    tics_de_langage: tics.slice(0, 10),
    ratio_initiateur_repondeur: normalizeString(obj.ratio_initiateur_repondeur || ''),
    moment_revelateur: normalizeString(obj.moment_revelateur || ''),
    evolution: normalizeString(obj.evolution || ''),
    sous_texte: normalizeString(obj.sous_texte || ''),
    forces: ensureArray(obj.forces).map(normalizeString).filter(Boolean).slice(0, 4),
    angles_morts: ensureArray(obj.angles_morts).map(normalizeString).filter(Boolean).slice(0, 3),
    relations: ensureArray(obj.relations).map(r => (typeof r === 'object' && r ? {
      avec: normalizeString(r.avec || r.nom),
      dynamique: normalizeString(r.dynamique || r.description)
    } : { avec: '', dynamique: normalizeString(r) })).slice(0, 8),
    prediction_avis_groupe: normalizeString(obj.prediction_avis_groupe || ''),
    preuves: verified,
    note_sur_10: note,
    justification_note: normalizeString(obj.justification_note || '')
  };
}

function normalizeAwards(raw, messagesById) {
  const arr = Array.isArray(raw) ? raw : ensureArray(raw?.awards);
  const usedProofs = new Set();
  return arr.map(a => {
    if (typeof a === 'string') return null;
    if (!a || typeof a !== 'object') return null;
    const id = Number(a.preuve_id ?? a.id);
    const source = Number.isInteger(id) ? messagesById?.get(id) : null;
    if (!source || source.sourceType === 'non_personal' || usedProofs.has(id)) return null;
    usedProofs.add(id);
    return {
      categorie: normalizeString(a.categorie || a.category || a.nom || 'Award'),
      gagnant: normalizeString(a.gagnant || a.winner || a.description || ''),
      id,
      preuve_id: id,
      preuve: source.message,
      auteur: source.author,
      timestamp: source.timestamp
    };
  }).filter(a => a && a.categorie && a.gagnant).slice(0, 20);
}

function normalizeNarrative(raw, globalDossier) {
  const obj = (raw && typeof raw === 'object') ? raw : {};
  return {
    verdict_global: normalizeString(obj.verdict_global || globalDossier.verdict_global || ''),
    dynamiques_cachees: normalizeString(obj.dynamiques_cachees || ''),
    verdict_final: normalizeString(obj.verdict_final || '')
  };
}

function buildFallbackNarrative(globalDossier) {
  const acts = ensureArray(globalDossier?.arc_chronologique)
    .map(act => [act.periode || act.dates, act.titre, act.description].filter(Boolean).join(' — '))
    .filter(Boolean);
  const dynamics = acts.length
    ? acts.join('\n\n')
    : ensureArray(globalDossier?.themes_majeurs).map(theme => `${theme.theme} : ${theme.description}`).filter(Boolean).join('\n\n');
  return {
    verdict_global: globalDossier?.verdict_global || 'Une conversation riche en rebondissements, lue du début à la fin.',
    dynamiques_cachees: dynamics,
    verdict_final: globalDossier?.verdict_global || 'Le dossier est complet.'
  };
}

function buildCoverageAwareVerdicts(globalDossier, analytics, { mapFailures = 0, chunkCount = 0 } = {}) {
  const participants = Object.values(analytics.participants || {});
  const names = participants.map(p => p.author).filter(Boolean);
  const coverage = mapFailures > 0
    ? `À partir des tranches exploitables (${chunkCount - mapFailures}/${chunkCount}), `
    : 'À la lecture de la conversation, ';
  const distribution = participants
    .slice()
    .sort((a, b) => (b.sharePct || 0) - (a.sharePct || 0))
    .slice(0, 2)
    .map(p => `${p.author} porte ${p.sharePct}% des messages`)
    .join(' tandis que ');
  const fallbackGlobal = `${coverage}${names.length ? `l’échange entre ${names.join(', ')} ` : 'les participants '}s’étend sur ${analytics.durationMonths} mois${distribution ? ` ; ${distribution}` : ''}.`;
  const rawVerdictGlobal = normalizeString(globalDossier.verdict_global) || fallbackGlobal;
  const verdictGlobal = mapFailures > 0
    ? `Analyse partielle (${chunkCount - mapFailures}/${chunkCount} tranches exploitables) : ${rawVerdictGlobal}`
    : rawVerdictGlobal;
  const strongestPattern = (globalDossier.patterns_transversaux || []).find(p => p?.interpretation || p?.pattern);
  const openQuestion = (globalDossier.questions_ouvertes || []).find(Boolean);
  const ending = strongestPattern?.interpretation || strongestPattern?.pattern || openQuestion;
  const verdictFinal = mapFailures > 0
    ? `Verdict provisoire : ${ending ? normalizeString(ending) : 'les éléments disponibles ne suffisent pas à trancher la dynamique avec certitude.'} ${mapFailures} tranche(s) n’ont pas pu être analysées, donc cette lecture reste partielle.`
    : (ending
      ? `Verdict final : ${normalizeString(ending)}`
      : `Verdict final : ${verdictGlobal}`);

  return { verdict_global: verdictGlobal, verdict_final: verdictFinal };
}

function awardKey(a) {
  return `${a.categorie}|${a.gagnant}`.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Retient uniquement les awards proposés, sans ajouter de contenu de remplissage. */
function supplementAwards(awards) {
  const out = [];
  const seen = new Set();
  const add = (categorie, gagnant, item) => {
    const cat = String(categorie || '').trim();
    const win = String(gagnant || '').trim();
    if (!cat || !win) return;
    const award = {
      categorie: compactExactExcerpt(cat, 90),
      gagnant: compactExactExcerpt(win, 180),
      preuve: String(item?.preuve || '').trim().slice(0, 120),
      auteur: String(item?.auteur || ''),
      timestamp: String(item?.timestamp || '')
    };
    if (Number.isInteger(item?.id)) {
      award.id = item.id;
      award.preuve_id = item.id;
    }
    const key = awardKey(award);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(award);
  };

  for (const a of awards || []) add(a.categorie, a.gagnant, a);

  /* Do not pad the report with repeated or weak awards. */
  return out.slice(0, 20);

}

function buildAwardCandidateEvidence(messages, analytics, excludedIds = new Set(), perParticipant = 7) {
  const out = [];
  const seenTexts = new Set();
  for (const pStat of Object.values(analytics.participants || {})) {
    const pool = buildParticipantEvidence(messages, pStat.author, 28)
      .filter(item => item && Number.isInteger(Number(item.id)) && !excludedIds.has(Number(item.id)) && item.message);
    if (!pool.length) continue;
    const take = Math.min(perParticipant, pool.length);
    for (let i = 0; i < take; i++) {
      const idx = take === 1 ? 0 : Math.round(i * (pool.length - 1) / (take - 1));
      const item = pool[idx];
      const key = normalizeForQuote(item.message).slice(0, 90);
      if (!key || seenTexts.has(key)) continue;
      seenTexts.add(key);
      out.push({ id: Number(item.id), auteur: pStat.author, timestamp: item.timestamp, citation: item.message });
    }
  }
  return out;
}

function dedupeQuotes(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const citation = typeof item === 'string' ? item : item?.citation;
    if (!citation) continue;
    const key = citation.toLowerCase().replace(/\s+/g, ' ').slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(typeof item === 'string' ? { citation: item, auteur: '', timestamp: '' } : item);
  }
  return out;
}

/**
 * @param {Object} params
 * @param {Array} params.messages
 * @param {Object} params.stats
 * @param {LLMClient} params.llmClient
 * @param {(progress: Object) => void} [params.onProgress]
 */
const CHAT_CONTEXT_LABELS = {
  partner: 'Relation amoureuse / couple (partenaire, crush, ex, situationship…)',
  'friends-group': "Groupe d'amis (crew, voyage, équipe de sport…)",
  'close-friend': 'Ami proche (meilleur ami, ami d’enfance, collègue préféré…)',
  family: 'Famille (groupe familial, parents, frères et sœurs…)',
  work: 'Travail / équipe (collègues, patron, projet…)',
  other: 'Autre (colocataires, voisins, tout le reste…)'
};

async function runAnalysisPipeline({ messages, stats, llmClient, context = null, chatTitle = '', viewerParticipant = '', participantGenders = {}, onProgress = () => {} }) {
  messages = (messages || []).filter(message => !isExcludedFromParticipants(message));
  const validGenders = new Set(['unspecified', 'feminine', 'masculine', 'neutral']);
  const genderFor = author => validGenders.has(participantGenders?.[author]) ? participantGenders[author] : 'unspecified';
  const contextParts = [];
  if (context && CHAT_CONTEXT_LABELS[context]) {
    contextParts.push(`Type de conversation indiqué par l'utilisateur : ${CHAT_CONTEXT_LABELS[context]}.`);
  }
  const cleanTitle = String(chatTitle || '').trim();
  if (cleanTitle) {
    contextParts.push(`Nom donné à la conversation par l'utilisateur : « ${cleanTitle} » (tu peux t'en servir pour titrer le dossier, sans jamais inventer de faits).`);
  }
  const contextHint = contextParts.length
    ? `${contextParts.join(' ')} Adapte le ton et les angles d'analyse à ce type de relation sans jamais contredire les preuves du chat.`
    : '';

  const report = (stage, percent, message, extra = {}) => {
    try {
      onProgress({ stage, percent: Math.max(0, Math.min(100, Math.round(percent))), message, ...extra });
    } catch {
      // Ne jamais faire échouer l'analyse à cause du reporting de progression
    }
  };

  // ── 1. Analytics déterministes sur 100 % des messages ────────────────────
  report('analytics', 3, 'Calcul des statistiques sur 100 % des messages…');
  const analytics = computeConversationAnalytics(messages);
  const analyticsBrief = buildCompactAnalyticsBrief(analytics);
  const corpus = buildQuoteCorpus(messages);
  const messagesById = new Map(messages.map((message, index) => [message.id ?? index + 1, message]));
  const scenes = extractConversationScenes(messages, { maxScenes: 10, windowSize: 9 });
  console.log(`📈 Analytics : ${analytics.totalMessages} messages, ${analytics.activeDays} jours actifs, ${analytics.sessionCount} sessions`);

  // ── 2. Chunking exhaustif ────────────────────────────────────────────────
  report('chunking', 6, 'Découpage de toute la conversation en tranches chronologiques…');
  const chunks = buildChunks(messages, { maxTokens: Number(process.env.MAP_CHUNK_TOKENS) || 3000 });
  const totalChunkTokens = chunks.reduce((n, c) => n + c.tokens, 0);
  console.log(`🔪 ${messages.length} messages → ${chunks.length} tranches exhaustives (${totalChunkTokens} tokens de messages)`);

  const poolInfo = llmClient.getPoolSummary ? llmClient.getPoolSummary() : { totalKeys: 1 };
  // Multi-provider pools can still hit shared provider/model quotas. La
  // concurrence par défaut est plus élevée depuis que les requêtes sont
  // réparties entre fournisseurs (le client limite déjà 1 requête/clé).
  const concurrency = Math.max(1, Number(process.env.MAP_CONCURRENCY) || 6);

  // ── 3. MAP : analyser chaque tranche (100 % des messages) ────────────────
  report('map', 7, `Lecture intégrale : ${chunks.length} tranche(s) à analyser…`, { done: 0, total: chunks.length });
  const dossiers = new Array(chunks.length).fill(null);
  let mapDone = 0;
  let mapFailures = 0;

  await runPool(chunks, concurrency, async (chunk, idx) => {
    const prompt = buildMapPrompt(chunk, analyticsBrief);
    let dossier = null;
    let lastError = null;
    for (let attempt = 0; attempt < 3 && !dossier; attempt++) {
      try {
        let attemptPrompt = prompt;
        if (attempt > 0 && lastError) {
          attemptPrompt += `\n\n[RAPPEL — ta réponse précédente était invalide (${lastError.message}). Réponds uniquement par un objet JSON complet et valide, sans texte autour, avec tous les champs demandés sous forme de tableaux JSON.]`;
        }
        const raw = await llmClient.chat(
          'Tu es un analyste conversationnel rigoureux. Tu réponds uniquement en JSON valide, sans markdown.',
          attemptPrompt,
          { jsonMode: true, temperature: attempt === 0 ? 0.25 : 0.35, maxTokens: 2800, maxWaitMs: 45_000, maxRounds: 30 }
        );
        dossier = bindMapEvidence(normalizeDossier(validateMapResult(parseJsonLoose(raw))), chunk, messagesById);
        dossier.periode = dossier.periode || `${chunk.startTimestamp} → ${chunk.endTimestamp}`;
      } catch (error) {
        lastError = error;
        if (isFatalProviderError(error)) throw error;
        console.warn(`   ⚠️ Tranche ${idx + 1}/${chunks.length} : tentative ${attempt + 1}/3 échouée — ${error.message}`);
        if (attempt < 2) await sleep(400 * (attempt + 1));
      }
    }

    if (!dossier) {
      mapFailures++;
      console.warn(`   ❌ Tranche ${idx + 1}/${chunks.length} non analysée : ${lastError?.message} — dossier vide de repli`);
      dossier = normalizeDossier({ periode: `${chunk.startTimestamp} → ${chunk.endTimestamp}` });
    }
    dossiers[idx] = dossier;
    mapDone++;
    const pct = 7 + (mapDone / chunks.length) * 43;
    report('map', pct, `Lecture intégrale : ${mapDone}/${chunks.length} tranches analysées`, { done: mapDone, total: chunks.length });
    console.log(`   📖 Tranche ${mapDone}/${chunks.length} OK (${dossier.moments.length} moments, ${dossier.citations_cles.length} citations)`);
  });

  console.log(`✅ MAP terminé : ${chunks.length} tranches, ${mapFailures} échec(s)`);

  // ── 4. MERGE hiérarchique ────────────────────────────────────────────────
  let currentDossiers = dossiers.slice();
  let wave = 0;
  let mergeFailures = 0;
  while (currentDossiers.length > 6 && wave < 8) {
    wave++;
    report('merge', 50 + Math.min(12, wave * 3), `Fusion hiérarchique des analyses (vague ${wave})…`);
    const groups = groupDossiersForMerge(currentDossiers, 4000, 10);
    if (groups.length >= currentDossiers.length) break;
    const nextDossiers = new Array(groups.length).fill(null);
    let done = 0;

    await runPool(groups, concurrency, async (group, gi) => {
      if (group.length === 1) {
        nextDossiers[gi] = normalizeDossier(group[0]);
      } else {
        const periodLabel = mergePeriods(group[0].periode, group[group.length - 1].periode);
        try {
          const parsed = await callJsonWithRetry(
            `Fusion lot ${gi + 1}`,
            () => buildPartialMergePrompt(group, gi, groups.length, periodLabel),
            {
              llmClient,
              system: 'Tu es un enquêteur qui relie des tranches chronologiques. Réponds uniquement en JSON valide.',
              temperature: 0.35,
              maxTokens: 2800,
              validate: validateDossierResult
            },
            3
          );
          const merged = normalizeDossier(parsed);
          merged.periode = merged.periode || periodLabel;
          nextDossiers[gi] = merged;
        } catch (error) {
          if (isFatalProviderError(error)) throw error;
          mergeFailures++;
          console.warn(`   ⚠️ Fusion lot ${gi + 1} échouée : ${error.message} — fallback concaténation`);
          nextDossiers[gi] = fallbackMergedDossier(group);
        }
      }
      done++;
      report('merge', 50 + (done / groups.length) * 12, `Fusion hiérarchique : ${done}/${groups.length} lots`, { done, total: groups.length });
    });

    currentDossiers = nextDossiers;
    console.log(`✅ Vague de fusion ${wave} : ${groups.length} lots → ${currentDossiers.length} dossiers`);
  }

  // ── 5. Synthèse globale ──────────────────────────────────────────────────
  report('global', 64, 'Synthèse transversale de toute la conversation…');
  let globalDossier = null;
  let globalFallbackUsed = false;
  const monthlyCoverage = analytics.timeline
    .map(month => `${month.period}: ${month.total} messages (${Object.entries(month.byParticipant).map(([name, count]) => `${name} ${count}`).join(', ')})`)
    .join('\n');
  let lastGlobalError = null;
  for (const mode of [{ tight: false, waitMs: 60_000, attempts: 2 }, { tight: true, waitMs: 120_000, attempts: 2 }]) {
    try {
      const rawGlobal = await callJsonWithRetry(
        mode.tight ? 'Synthèse globale (version compacte)' : 'Synthèse globale',
        () => buildGlobalSynthesisPrompt(currentDossiers, contextHint, monthlyCoverage, scenes, { tight: mode.tight }),
        {
          llmClient,
          system: 'Tu es Mike, stand-upper et enquêteur-analyste d’une conversation complète : très drôle, direct, cash et mordant sur les comportements, mais toujours factuel. Réponds uniquement en JSON valide, sans markdown.',
          temperature: mode.tight ? 0.4 : 0.45,
          maxTokens: mode.tight ? 3800 : 4800,
          validate: validateGlobalResult,
          chatOptions: { maxWaitMs: mode.waitMs }
        },
        mode.attempts
      );
      globalDossier = repairGlobalEvidence(
        bindEvidence(normalizeGlobalDossier(rawGlobal), messagesById),
        messagesById
      );
      globalDossier = capEvidenceReuse(withoutArcPreuves(globalDossier));
      if (globalDossier.arc_chronologique?.length || globalDossier.themes_majeurs?.length || globalDossier.patterns_transversaux?.length) {
        globalFallbackUsed = false;
        break;
      }
      globalDossier = null;
    } catch (error) {
      if (isFatalProviderError(error)) throw error;
      lastGlobalError = error;
      console.warn(`⚠️ Synthèse globale${mode.tight ? ' compacte' : ''} échouée : ${error.message}`);
    }
  }
  if (!globalDossier) {
    console.warn(`⚠️ Synthèse globale en repli structuré${lastGlobalError ? ` (${lastGlobalError.message})` : ''}`);
    globalFallbackUsed = true;
    globalDossier = repairGlobalEvidence(buildFallbackGlobalDossier(currentDossiers, analytics), messagesById);
  }

  globalDossier = limitGlobalSections(capEvidenceReuse(withoutArcPreuves(globalDossier)));
  if (!globalDossier.verdict_global) {
    globalDossier.verdict_global = buildCoverageAwareVerdicts(globalDossier, analytics, {
      mapFailures,
      chunkCount: chunks.length
    }).verdict_global;
  }
  globalDossier.dynamique_relationnelle = buildDeterministicRelationship(analytics);
  const globalVerification = verifyEvidenceList(globalDossier.preuves_clefs, corpus);
  console.log(`🔎 Preuves clés vérifiées : ${globalVerification.verified.length}/${globalVerification.total}`);
  globalDossier.preuves_clefs = globalVerification.verified.slice(0, 20);
  if (!globalDossier.preuves_clefs.length) {
    // Repli sur les citations des dossiers (issues directement des messages)
    const fallbackQuotes = dedupeQuotes(
      currentDossiers.flatMap(d => d.citations_cles || [])
    ).slice(0, 12);
    const verifiedFallback = verifyEvidenceList(fallbackQuotes, corpus).verified;
    globalDossier.preuves_clefs = verifiedFallback.slice(0, 8).map(q => ({
      id: q.id, auteur: q.auteur, timestamp: q.timestamp, citation: q.citation, moment: '', type: '', pourquoi: ''
    }));
  }
  console.log(`✅ Dossier global : ${globalDossier.arc_chronologique.length} actes, ${globalDossier.patterns_transversaux.length} patterns, ${globalDossier.preuves_clefs.length} preuves`);

  // ── 6. Portraits approfondis + awards en parallèle ──────────────────────
  report('participants', 72, 'Rédaction des portraits et des awards en parallèle…');
  const participantStatsList = Object.values(analytics.participants);
  const participantProfiles = new Array(participantStatsList.length).fill(null);
  let participantsDone = 0;
  let participantFailures = 0;
  const otherRoles = globalDossier.roles || {};
  const failedParticipantIndexes = [];

  const buildParticipantRequest = (pStat, { tight = false, maxQuotes = 42 } = {}) => {
    const quotes = buildParticipantEvidence(messages, pStat.author, maxQuotes);
    const gender = genderFor(pStat.author);
    return {
      pStat,
      gender,
      system: 'Tu es "Mike", stand-upper et analyste rigoureux de conversations WhatsApp : TRÈS DRÔLE, DIRECT, cash, punchlines nettes, roast affectueux, faits vérifiés. Pas de langue de bois. Réponds uniquement en JSON valide, sans markdown.',
      options: {
        llmClient,
        system: 'Tu es "Mike", stand-upper et analyste rigoureux de conversations WhatsApp : TRÈS DRÔLE, DIRECT, cash, punchlines nettes, roast affectueux, faits vérifiés. Pas de langue de bois. Réponds uniquement en JSON valide, sans markdown.',
        temperature: tight ? 0.6 : 0.75,
        maxTokens: tight ? 2600 : 3800,
        validate: value => {
          // Validation volontairement souple : un portrait avec une note
          // manquante reste mille fois plus utile qu'un fallback statistique.
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error('Portrait JSON invalide : objet attendu');
          }
          const hasContent = [value.role, value.style_communication, value.titre]
            .some(field => typeof field === 'string' && field.trim());
          if (!hasContent) throw new Error('Portrait JSON invalide : contenu du portrait manquant');
        },
        chatOptions: tight ? { maxWaitMs: 120_000 } : { maxWaitMs: 60_000 }
      },
      prompt: () => buildParticipantPrompt(
        pStat, quotes, globalDossier, otherRoles, analyticsBrief, contextHint,
        pStat.author === viewerParticipant, scenes, gender,
        { tight, maxQuotes }
      )
    };
  };

  await runPool(participantStatsList, concurrency, async (pStat, idx) => {
    const request = buildParticipantRequest(pStat, { tight: false, maxQuotes: 42 });
    let profile = null;
    try {
      const parsed = await callJsonWithRetry(
        `Portrait ${pStat.author}`,
        request.prompt,
        request.options,
        2
      );
      profile = groundParticipantTics(normalizeParticipantProfile(parsed, pStat.author, corpus, messages, request.gender), messagesById, pStat);
    } catch (error) {
      if (isFatalProviderError(error)) throw error;
      console.warn(`⚠️ Portrait de ${pStat.author} échoué : ${error.message} — nouvelle tentative après les autres`);
      participantFailures++;
      failedParticipantIndexes.push(idx);
      profile = buildParticipantFallback(pStat, globalDossier, request.gender);
    }
    participantProfiles[idx] = profile;
    participantsDone++;
    report('participants', 72 + (participantsDone / participantStatsList.length) * 14,
      `Portraits : ${participantsDone}/${participantStatsList.length} participants`, { done: participantsDone, total: participantStatsList.length });
    console.log(`   👤 Portrait de ${pStat.author} terminé (${profile.preuves.length} preuves vérifiées)`);
  });

  // Deuxième passe séquentielle, contexte compact et attente plus longue :
  // quand le pool IA sature après le MAP, les premiers portraits échouent
  // puis les suivants passent. On rattrape les échecs au lieu de livrer un
  // profil factice « Figure du dossier ».
  if (failedParticipantIndexes.length) {
    console.log(`🔁 Nouvelle tentative pour ${failedParticipantIndexes.length} portrait(s) en repli…`);
    for (const idx of [...failedParticipantIndexes]) {
      const pStat = participantStatsList[idx];
      const request = buildParticipantRequest(pStat, { tight: true, maxQuotes: 26 });
      try {
        const parsed = await callJsonWithRetry(
          `Portrait ${pStat.author} (repli compact)`,
          request.prompt,
          { ...request.options, temperature: 0.4, chatOptions: { maxWaitMs: 180_000 } },
          2
        );
        participantProfiles[idx] = groundParticipantTics(normalizeParticipantProfile(parsed, pStat.author, corpus, messages, request.gender), messagesById, pStat);
        participantFailures = Math.max(0, participantFailures - 1);
        failedParticipantIndexes.splice(failedParticipantIndexes.indexOf(idx), 1);
        console.log(`   ✅ Portrait de ${pStat.author} récupéré en repli compact`);
      } catch (error) {
        if (isFatalProviderError(error)) throw error;
        console.warn(`   ⚠️ Portrait de ${pStat.author} toujours indisponible : ${error.message}`);
      }
    }
  }
  const fallbackParticipantNames = participantProfiles
    .map((profile, idx) => (profile?.titre ? null : participantStatsList[idx]?.author))
    .filter(Boolean);

  // ── 7. Awards, puis récit et verdict dans des appels distincts ────────────
  report('report', 87, 'Sélection des awards distinctifs…');
  const usedParticipantProofIds = new Set(
    participantProfiles.flatMap(profile => ensureArray(profile?.preuves).map(proof => Number(proof?.id)))
      .filter(Number.isInteger)
  );
  const awardCandidates = buildAwardCandidateEvidence(messages, analytics, usedParticipantProofIds, 7);
  const awardsOutcome = await callJsonWithRetry(
    'Awards',
    () => buildAwardsPrompt(globalDossier, contextHint, scenes, awardCandidates),
    {
      llmClient,
      system: 'Tu es Mike : un stand-upper observateur, très drôle, direct et précis. Chaque award doit faire rire par sa justesse et trancher sans détour. Réponds uniquement en JSON valide.',
      temperature: 0.95,
      maxTokens: 3400,
      validate: value => {
        if (!value || typeof value !== 'object') throw new Error('Awards JSON invalide : objet attendu');
        if (!Array.isArray(value)) value.awards = coerceArray(value.awards ?? value);
      }
    },
    3
  ).then(raw => ({ raw }), error => ({ error }));
  let awardsResult = [];
  if (awardsOutcome.error) {
    if (isFatalProviderError(awardsOutcome.error)) throw awardsOutcome.error;
    console.warn(`⚠️ Awards échoués : ${awardsOutcome.error.message}`);
  } else {
    awardsResult = normalizeAwards(awardsOutcome.raw, messagesById);
  }

  let narrative = buildFallbackNarrative(globalDossier);
  try {
    const narrativeRaw = await callJsonWithRetry(
      'Récit et verdict',
      () => buildNarrativePrompt(globalDossier, participantProfiles.map(profile => ({
        nom: profile?.nom,
        accord_genre: profile?.accord_genre,
        role: profile?.role,
        evolution: profile?.evolution,
        forces: profile?.forces,
        angles_morts: profile?.angles_morts
      })), analyticsBrief, contextHint, scenes),
      {
        llmClient,
        system: 'Tu es Mike, stand-upper observateur : punchlines, callbacks et chutes sèches, cash et direct, toujours adossés aux preuves du chat. Zéro langue de bois. Réponds uniquement en JSON valide.',
        temperature: 0.85,
        maxTokens: 3600,
        validate: value => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Récit JSON invalide');
          for (const field of ['verdict_global', 'dynamiques_cachees', 'verdict_final']) {
            if (value[field] !== undefined && typeof value[field] !== 'string') throw new Error(`Récit JSON invalide : ${field}`);
          }
        }
      },
      3
    );
    narrative = normalizeNarrative(narrativeRaw, globalDossier);
  } catch (error) {
    if (isFatalProviderError(error)) throw error;
    console.warn(`⚠️ Récit/verdict échoué : ${error.message} — repli sur la synthèse`);
  }

  // ── 8. Assemblage + validation ───────────────────────────────────────────
  report('finalize', 96, 'Vérification et assemblage du rapport final…');

  // Garantir qu'aucun participant des stats ne manque
  let finalParticipants = participantStatsList.map((pStat, idx) => {
    const profile = participantProfiles[idx] || buildParticipantFallback(pStat, globalDossier, genderFor(pStat.author));
    const ratioBase = `${pStat.initiatedPct}% des reprises de bloc (${pStat.initiated} blocs), réponse médiane ${pStat.medianResponseMin ?? '?'} min`;
    const ratioFromProfile = normalizeString(profile.ratio_initiateur_repondeur || '').trim();
    const ratioHasRealStats = ratioFromProfile &&
      (!Number.isFinite(Number(pStat.initiatedPct)) || ratioFromProfile.includes(String(pStat.initiatedPct))) &&
      (pStat.medianResponseMin === null || pStat.medianResponseMin === undefined || ratioFromProfile.includes(String(pStat.medianResponseMin)));
    const ratioText = ratioFromProfile
      ? (ratioHasRealStats ? ratioFromProfile : `${ratioBase} — ${ratioFromProfile}`)
      : ratioBase;
    return {
      ...profile,
      nom: pStat.author,
      accord_genre: genderFor(pStat.author),
      tics_de_langage: ensureArray(profile.tics_de_langage).map(normalizeString).filter(Boolean).slice(0, 10),
      preuves: ensureArray(profile.preuves).slice(0, 3),
      ratio_initiateur_repondeur: ratioText,
      note_sur_10: Number.isFinite(profile.note_sur_10) ? profile.note_sur_10 : null
    };
  });

  let awards = supplementAwards(awardsResult);
  // Les preuves d'actes ne sont pas exposées dans le rapport final : on les
  // retire avant le plafonnement global pour qu'elles ne consomment pas un
  // identifiant de citation unique au détriment des thèmes et patterns.
  const cappedSections = capEvidenceReuse({
    globalDossier: withoutArcPreuves(globalDossier),
    participants: finalParticipants,
    awards
  });
  globalDossier = cappedSections.globalDossier;
  finalParticipants = cappedSections.participants;
  awards = cappedSections.awards;

  const verdicts = buildCoverageAwareVerdicts(globalDossier, analytics, {
    mapFailures,
    chunkCount: chunks.length
  });
  const analysisDraft = {
    verdict_global: narrative.verdict_global || verdicts.verdict_global,
    participants: finalParticipants,
    awards,
    dynamiques_cachees: narrative.dynamiques_cachees || '',
    verdict_final: narrative.verdict_final || verdicts.verdict_final,

    // Champs enrichis (analyse profonde, affichables par le frontend)
    arc_chronologique: globalDossier.arc_chronologique.map(({ preuves, ...act }) => act),
    themes_majeurs: globalDossier.themes_majeurs,
    patterns_transversaux: globalDossier.patterns_transversaux,
    dynamique_relationnelle: globalDossier.dynamique_relationnelle,
    sous_entendus: globalDossier.sous_entendus,
    contradictions: globalDossier.contradictions,
    running_gags: globalDossier.running_gags,
    evolution: globalDossier.evolution,
    faits_marquants: globalDossier.faits_marquants,
    questions_ouvertes: globalDossier.questions_ouvertes,

    meta: {
      couverture: mapFailures === 0 ? '100% des messages' : 'Analyse partielle',
      messagesAnalyses: messages.length,
      messagesTexte: analytics.textMessages,
      messagesMedias: analytics.mediaMessages,
      tranchesAnalysees: chunks.length,
      tranchesEchouees: mapFailures,
      fusionsEchouees: mergeFailures,
      portraitsEchoues: participantFailures,
      portraitsRepli: fallbackParticipantNames,
      syntheseGlobaleRepli: globalFallbackUsed,
      vaguesFusion: wave,
      periode: analytics.dateRange,
      dureeMois: analytics.durationMonths,
      contexte: context || null,
      titreConversation: cleanTitle || null,
      viewerParticipant: viewerParticipant || null,
      sessions: analytics.sessionCount,
      citationsVerifiees: { preuvesGlobales: { verifiees: globalVerification.verified.length, total: globalVerification.total } },
      poolIA: llmClient.getPoolSummary ? llmClient.getPoolSummary() : undefined
    }
  };

  const analysis = enforceCommentedEvidence(analysisDraft, messagesById);
  // Evidence cleanup may rebuild nested objects. Reassert the participant
  // contract here so an optional provider field can never invalidate the
  // entire report at the final schema check.
  const cleanedParticipants = ensureArray(analysis.participants);
  analysis.participants = finalParticipants.map((source, idx) => {
    // Evidence filtering can remove a nested object. Reassociate by name so
    // one removed profile cannot shift every later profile onto the wrong
    // participant, and retain the source profile if cleanup removed it.
    const cleaned = cleanedParticipants.find(item => item?.nom === source.nom) || cleanedParticipants[idx];
    const normalized = cleaned && typeof cleaned === 'object' ? cleaned : {};
    const score = normalized.note_sur_10 ?? source.note_sur_10;
    const validScore = score === null || (typeof score === 'number' && Number.isFinite(score) && score >= 1 && score <= 10);
    const cleanedTics = ensureArray(normalized.tics_de_langage).map(normalizeString).filter(Boolean);
    const fallbackTics = ensureArray(source.tics_de_langage).map(normalizeString).filter(Boolean);
    return {
      ...source,
      ...normalized,
      nom: normalizeString(normalized.nom || source.nom),
      accord_genre: ['unspecified', 'feminine', 'masculine', 'neutral'].includes(normalized.accord_genre)
        ? normalized.accord_genre
        : (source.accord_genre || 'unspecified'),
      titre: normalizeString(normalized.titre || source.titre || ''),
      role: normalizeString(normalized.role || source.role),
      tics_de_langage: cleanedTics.length ? cleanedTics : fallbackTics,
      prediction_avis_groupe: normalizeString(normalized.prediction_avis_groupe ?? source.prediction_avis_groupe),
      ratio_initiateur_repondeur: normalizeString(normalized.ratio_initiateur_repondeur ?? source.ratio_initiateur_repondeur),
      note_sur_10: validScore ? score : null,
      justification_note: normalizeString(normalized.justification_note ?? source.justification_note),
      preuves: ensureArray(normalized.preuves ?? source.preuves)
    };
  });
  const reportValidation = validateReport(analysis);
  if (!reportValidation.valid) {
    throw new Error(`Rapport invalide : ${reportValidation.errors.slice(0, 5).join('; ')}`);
  }

  if (!analysis.verdict_global && !analysis.participants.length) {
    throw new Error('Schéma de réponse invalide — aucun contenu utilisable');
  }

  report('done', 100, 'Analyse terminée');
  return { analysis, analytics };
}

module.exports = {
  runAnalysisPipeline,
  normalizeDossier,
  normalizeGlobalDossier,
  normalizeParticipantProfile,
  normalizeAwards,
  normalizeNarrative,
  buildFallbackGlobalDossier,
  buildParticipantFallback,
  buildCoverageAwareVerdicts,
  enforceCommentedEvidence,
  groundParticipantTics,
  repairGlobalEvidence
};
