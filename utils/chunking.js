/**
 * Chunking exhaustif de la conversation :
 * - lit 100 % des messages (aucun segment n'est ignoré ou sous-échantillonné)
 * - découpe selon un budget de tokens fixe (par défaut 3400 tokens de messages)
 * - privilégie les coupures aux frontières de sessions (silence >= 2h)
 * - conserve chaque message multimédia comme unité identifiée
 * - format compact : en-têtes de date + HH:MM + #id pour garder un maximum de
 *   texte réel dans le budget de tokens
 * - conserve les identifiants globaux des messages pour vérifier les citations
 */

const { countTokens } = require('./tokenCounter');
const { isMediaMessage, parseTimestamp } = require('./conversationAnalytics');

function toAuthorLetters(authors) {
  const legend = {};
  const byLetter = {};
  authors.forEach((author, idx) => {
    let letter = String.fromCharCode(65 + (idx % 26));
    if (idx >= 26) letter += Math.floor(idx / 26);
    legend[author] = letter;
    byLetter[letter] = author;
  });
  return { legend, byLetter };
}

function getDayKey(ts) {
  const m = String(ts || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return '';
  let [, day, month, year] = m;
  if (year.length === 4) year = year.slice(2);
  return `${String(Number(day)).padStart(2, '0')}/${String(Number(month)).padStart(2, '0')}/${year}`;
}

function getTimeOnly(ts) {
  const m = String(ts || '').match(/(\d{1,2}:\d{2})(?::\d{2})?\s*([AP]M)?/i);
  if (!m) return String(ts || '').replace(/,/g, ' ').trim();
  return `${m[1]}${m[2] ? ' ' + m[2].toUpperCase() : ''}`;
}

function compactTimestamp(ts) {
  const str = String(ts || '').trim();
  const m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}:\d{2})(?::\d{2})?\s*([AP]M)?$/i);
  if (!m) return str.replace(/,/g, ' ');
  let [, day, month, year, time, ampm] = m;
  if (year.length === 4) year = year.slice(2);
  const d = String(Number(day)).padStart(2, '0');
  const mo = String(Number(month)).padStart(2, '0');
  return `${d}/${mo}/${year} ${time}${ampm ? ' ' + ampm.toUpperCase() : ''}`;
}

function buildUnits(messages, legend) {
  const units = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const rawText = String(msg.message || '').replace(/\s+/g, ' ').trim();
    const isMedia = isMediaMessage(rawText);
    const id = msg.id ?? i + 1;
    const dayKey = getDayKey(msg.timestamp);

    if (!isMedia) {
      // Garder chaque message complet : le pipeline promet une lecture exhaustive.
      // Le budget de chunk peut être dépassé par un message isolé, mais son texte
      // ne doit jamais être coupé avant l'analyse.
      const text = rawText;
      const letter = legend[msg.author] || msg.author;
      units.push({
        line: `${getTimeOnly(msg.timestamp)} ${id} ${letter}${msg.sourceType === 'non_personal' ? ' [NON PERSONNEL]' : ''}: ${text}`,
        dayKey,
        firstId: id,
        lastId: id,
        messageCount: 1,
        mediaCount: 0,
        participants: { [msg.author]: 1 },
        startTimestamp: msg.timestamp,
        endTimestamp: msg.timestamp,
        startDate: parseTimestamp(msg.timestamp),
        endDate: parseTimestamp(msg.timestamp)
      });
      i++;
      continue;
    }

    const letter = legend[msg.author] || msg.author;
    const line = `${getTimeOnly(msg.timestamp)} ${id} ${letter}: [MÉDIA]`;

    units.push({
      line,
      dayKey,
      firstId: id,
      lastId: id,
      messageCount: 1,
      mediaCount: 1,
      participants: { [msg.author]: 1 },
      startTimestamp: msg.timestamp,
      endTimestamp: msg.timestamp,
      startDate: parseTimestamp(msg.timestamp),
      endDate: parseTimestamp(msg.timestamp)
    });
    i++;
  }
  return units;
}

function buildChunks(messages, options = {}) {
  const maxTokens = options.maxTokens || Number(process.env.MAP_CHUNK_TOKENS) || 3400;
  const authorOrder = [];
  const seen = new Set();
  for (const m of messages) {
    if (!seen.has(m.author)) { seen.add(m.author); authorOrder.push(m.author); }
  }
  const { legend, byLetter } = toAuthorLetters(authorOrder);
  const units = buildUnits(messages, legend);

  const chunks = [];
  let current = null;
  let lastEndDate = null;

  const flush = () => {
    if (!current || current.lines.length === 0) return;
    chunks.push(current);
    current = null;
  };

  const newChunk = (unit) => ({
    lines: [],
    tokens: 0,
    startId: unit.firstId,
    endId: unit.lastId,
    startTimestamp: unit.startTimestamp,
    endTimestamp: unit.endTimestamp,
    messageCount: 0,
    mediaCount: 0,
    participants: {},
    legend,
    byLetter,
    lastDayKey: null
  });

  for (const unit of units) {
    const lineTokens = countTokens(unit.line);
    const headerTokens = countTokens(`== ${unit.dayKey} ==`);
    const gapHours = unit.startDate && lastEndDate
      ? (unit.startDate.getTime() - lastEndDate.getTime()) / 3_600_000
      : null;

    if (current) {
      const extra = lineTokens + (current.lastDayKey !== unit.dayKey ? headerTokens : 0);
      const wouldExceed = current.tokens + extra > maxTokens;
      const atSessionBoundary = gapHours !== null && gapHours >= 2 && current.tokens >= maxTokens * 0.65;
      if (wouldExceed || atSessionBoundary) flush();
    }

    if (!current) current = newChunk(unit);

    if (current.lastDayKey !== unit.dayKey) {
      const header = `== ${unit.dayKey} ==`;
      current.lines.push(header);
      current.tokens += countTokens(header);
      current.lastDayKey = unit.dayKey;
    }
    current.lines.push(unit.line);
    current.tokens += lineTokens;
    current.endId = unit.lastId;
    current.endTimestamp = unit.endTimestamp;
    current.messageCount += unit.messageCount;
    current.mediaCount += unit.mediaCount;
    for (const [author, count] of Object.entries(unit.participants)) {
      current.participants[author] = (current.participants[author] || 0) + count;
    }
    if (unit.endDate) lastEndDate = unit.endDate;
    if (unit.startDate && (!lastEndDate || unit.startDate.getTime() > lastEndDate.getTime())) {
      lastEndDate = unit.startDate;
    }
  }
  flush();

  return chunks.map((c, i) => ({
    ...c,
    index: i,
    total: chunks.length,
    text: c.lines.join('\n'),
    lines: undefined
  }));
}

module.exports = {
  buildChunks,
  compactTimestamp,
  toAuthorLetters
};
