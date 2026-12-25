const { normalizeForQuote } = require('./quoteVerifier');
const { isMediaMessage, parseTimestamp } = require('./conversationAnalytics');

const SIGNALS = [
  { kind: 'conflit ou tension', pattern: /\b(?:dispute|engueul|tu me saoules|tu abuses|n'importe quoi|pas d'accord|calme-toi|arrête|arrete|grave)\b/i, weight: 4 },
  { kind: 'vanne ou complicité', pattern: /\b(?:mdr|ptdr|lol|haha+|hihi+|😂|🤣|💀|bien joué|t'es con|t'es folle|ta gueule)\b/i, weight: 3 },
  { kind: 'promesse ou plan', pattern: /\b(?:promis|je vais|je te (?:rappelle|l'envoie|le fais)|on se voit|on fait ça|je m'en occupe|j'arrive|on y va)\b/i, weight: 3 },
  { kind: 'question et suite', pattern: /\?/i, weight: 1 }
];

function repeatedPhrases(messages) {
  const occurrences = new Map();
  for (const message of messages) {
    const text = normalizeForQuote(message.message);
    if (text.length < 12 || text.length > 100) continue;
    const phrase = text.replace(/\b\d+\b/g, '').trim();
    if (!phrase) continue;
    const list = occurrences.get(phrase) || [];
    list.push(message.author);
    occurrences.set(phrase, list);
  }
  return new Set([...occurrences].filter(([, authors]) => authors.length >= 2 && new Set(authors).size >= 2).map(([phrase]) => phrase));
}

function scoreWindow(messages, start, end, repeated) {
  const window = messages.slice(start, end);
  let score = 0;
  const kinds = new Set();
  let hasQuestion = false;
  for (const message of window) {
    const text = String(message.message || '');
    if (message.sourceType === 'non_personal' || isMediaMessage(text)) continue;
    for (const signal of SIGNALS) {
      if (signal.pattern.test(text)) {
        score += signal.weight;
        kinds.add(signal.kind);
        if (signal.kind === 'question et suite') hasQuestion = true;
      }
    }
    const normalized = normalizeForQuote(text);
    if (repeated.has(normalized)) {
      score += 3;
      kinds.add('running gag');
    }
  }

  let maxGapHours = 0;
  for (let i = 1; i < window.length; i++) {
    const before = parseTimestamp(window[i - 1].timestamp);
    const after = parseTimestamp(window[i].timestamp);
    if (before && after) maxGapHours = Math.max(maxGapHours, (after - before) / 3_600_000);
  }
  if (maxGapHours >= 6) {
    score += Math.min(5, 2 + Math.floor(maxGapHours / 24));
    kinds.add('silence après un échange');
  }
  if (hasQuestion && maxGapHours >= 2) score += 2;

  return { score, kinds: [...kinds], maxGapHours };
}

function extractConversationScenes(messages, { maxScenes = 10, windowSize = 9 } = {}) {
  if (!Array.isArray(messages) || messages.length < 5) return [];
  const width = Math.max(5, Math.min(15, windowSize));
  const repeated = repeatedPhrases(messages);
  const candidates = [];
  for (let start = 0; start + 5 <= messages.length; start++) {
    const end = Math.min(messages.length, start + width);
    if (end - start < 5) continue;
    const result = scoreWindow(messages, start, end, repeated);
    if (result.score < 3 || !result.kinds.length) continue;
    candidates.push({ start, end, ...result });
  }
  if (!candidates.length) return [];

  // Select one strong scene per chronological bucket, then trim overlap.
  const bucketCount = Math.min(maxScenes, candidates.length);
  const selected = [];
  for (let bucket = 0; bucket < bucketCount; bucket++) {
    const bucketStart = Math.floor(bucket * messages.length / bucketCount);
    const bucketEnd = Math.ceil((bucket + 1) * messages.length / bucketCount);
    const inBucket = candidates.filter(c => c.start >= bucketStart && c.start < bucketEnd)
      .sort((a, b) => b.score - a.score || a.start - b.start);
    const best = inBucket.find(candidate => selected.every(existing => {
      const overlap = Math.max(0, Math.min(candidate.end, existing.end) - Math.max(candidate.start, existing.start));
      return overlap < Math.min(candidate.end - candidate.start, existing.end - existing.start) * 0.6;
    }));
    if (best) selected.push(best);
  }

  return selected.sort((a, b) => a.start - b.start).map((scene, index) => ({
    scene: index + 1,
    type: scene.kinds.join(' + '),
    score: scene.score,
    startId: messages[scene.start].id ?? scene.start + 1,
    endId: messages[scene.end - 1].id ?? scene.end,
    messages: messages.slice(scene.start, scene.end).map(message => ({
      id: message.id,
      author: message.author,
      timestamp: message.timestamp,
      text: message.message,
      sourceType: message.sourceType
    }))
  }));
}

module.exports = { extractConversationScenes };
