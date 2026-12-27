/**
 * Vérification déterministe des citations générées par le LLM :
 * une citation est valide seulement si elle existe littéralement dans la
 * conversation (insensible à la casse/ponctuation/accents).
 */

const { normalizeText } = require('./conversationAnalytics');

function normalizeForQuote(str) {
  return normalizeText(str)
    .replace(/[^a-z0-9_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildQuoteCorpus(messages) {
  const normalized = messages.map(m => normalizeForQuote(m.message)).filter(Boolean);
  return ` ${normalized.join(' _sep_ ')} `;
}

function stripWrappingQuotes(str) {
  return String(str || '')
    .trim()
    .replace(/^[«"“'‘]+/, '')
    .replace(/[»"”'’]+$/, '')
    .trim();
}

function verifyQuote(quote, corpus) {
  const cleaned = stripWrappingQuotes(quote);
  if (!cleaned) return false;
  const normalized = normalizeForQuote(cleaned);
  if (!normalized) return false;
  if (corpus.includes(normalized)) return true;

  // Gérer les citations avec ellipses ("début… fin" ou "début…" tronqué)
  if (/…|\.\.\./.test(cleaned)) {
    const parts = cleaned.split(/…|\.\.\./).map(p => normalizeForQuote(p)).filter(p => p.length >= 3);
    if (parts.length >= 2 || (parts.length === 1 && parts[0].length >= 6)) {
      let cursor = 0;
      let allFound = true;
      for (const part of parts) {
        const idx = corpus.indexOf(part, cursor);
        if (idx === -1) { allFound = false; break; }
        cursor = idx + part.length;
      }
      if (allFound) return true;
    }
  }
  return false;
}

function verifyEvidenceList(items, corpus) {
  if (!Array.isArray(items)) return { verified: [], rejected: [], total: 0 };
  const verified = [];
  const rejected = [];
  for (const item of items) {
    const quote = typeof item === 'string' ? item : (item?.citation || item?.preuve || item?.quote || '');
    if (quote && verifyQuote(quote, corpus)) {
      verified.push(item);
    } else {
      rejected.push(item);
    }
  }
  return { verified, rejected, total: items.length };
}

function verifyCitationRecord(record, messagesById) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const id = Number(record.id ?? record.preuve_id);
  if (!Number.isInteger(id)) return null;
  const source = messagesById?.get(id);
  if (!source || ['bot', 'system', 'non_personal'].includes(source.sourceType)) return null;
  if (record.auteur && record.auteur !== source.author) return null;
  const submitted = record.citation || record.preuve || record.quote;
  if (submitted) {
    const expected = normalizeForQuote(source.message);
    const quote = normalizeForQuote(submitted);
    if (!quote || !expected.includes(quote)) return null;
  }
  return {
    ...record,
    id,
    auteur: source.author,
    timestamp: source.timestamp,
    citation: source.message
  };
}

function countQuotedSegmentsVerified(text, corpus) {
  const str = String(text || '');
  const segments = [];
  const patterns = [/«([^»]{5,220})»/g, /"([^"]{5,220})"/g, /“([^”]{5,220})”/g];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(str)) !== null) segments.push(m[1]);
  }
  if (!segments.length) return { total: 0, verified: 0 };
  const verifiedCount = segments.filter(s => verifyQuote(s, corpus)).length;
  return { total: segments.length, verified: verifiedCount };
}

module.exports = {
  normalizeForQuote,
  buildQuoteCorpus,
  verifyQuote,
  verifyEvidenceList,
  verifyCitationRecord,
  countQuotedSegmentsVerified
};
