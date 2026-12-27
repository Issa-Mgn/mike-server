/**
 * Analytics déterministes calculés sur 100 % des messages de la conversation.
 * Fournit au LLM des preuves chiffrées, des séries temporelles, des citations
 * réellement représentatives de toute la discussion (pas seulement d'un extrait).
 */

const EMOJI_REGEX = /\p{Extended_Pictographic}/gu;
const LINK_REGEX = /https?:\/\/|www\./i;
const MEDIA_PLACEHOLDER_REGEX = /^\[média\]$/i;
const MEDIA_REGEX = /<Médias omis>|<Media omitted>|<[^>]{0,80}(?:omis|omise|omitted|média|media|vocal|audio|sticker)[^>]{0,40}>|\.jpg|\.jpeg|\.png|\.mp4|\.webp|\.pdf/i;
const VOCAL_REGEX = /🎤|vocal|message vocal|\baudio\b/gi;
const LAUGH_REGEX = /(h+a+|h+e+|hehe|hihi|lol|mdr+|ptdr+|lmao|😂|🤣|💀)/gi;
const QUESTION_REGEX = /\?|\b(pourquoi|comment|quand|où|qui|qu'est|qu'est-ce|est-ce|combien)\b/i;
const GREETINGS_REGEX = /bonjour|bonsoir|coucou|salut|bonne nuit|bjr|bsr|cc\b/i;
const { isPersonalStyleMessage } = require('./messageFilters');

const LEXICONS = {
  apologies: /\b(désolé|desole|désolée|desolee|pardon|excuse|excuses|m'excuse|mea culpa|navré|navrée|scuse)\b/gi,
  affection: /\b(je t'aime|je t aime|mon frère|mon frere|ma sœur|ma soeur|mon pote|mon ami|mon amie|ma chérie|mon chéri|bisous|tendresse|câlin|calin|coeur|❤️|🥰|😘|🤗|🫶)\b/gi,
  conflict: /\b(conflit|dispute|engueul|fâch|fach|bêtise|betise|menteur|menteuse|arrête|arrete|tu me saoules|ferme|dégage|degage|n'importe quoi|tu abuses|pas d'accord|problème|probleme|calme-toi|respect|à la limite|a la limite|tu m'énerves|tu m enerves|grave)\b/gi,
  help: /\b(aide|aider|besoin|peux-tu|peux tu|tu peux|svp|s'il te plaît|s'il te plait|stp|rends-moi|prête-moi|prete-moi)\b/gi,
  plans: /\b(demain|ce soir|ce matin|on se voit|rendez-vous|\brdv\b|on va|prévoir|prevoir|organiser|j'arrive|viens|vient|dispo)\b/gi,
  gratitude: /\b(merci|merci beaucoup|thanks|thx|je te remercie|reconnaissant|reconnaissante)\b/gi
};

const STOPWORDS = new Set([
  'les', 'des', 'une', 'dans', 'pour', 'pas', 'que', 'qui', 'quoi', 'est', 'sont', 'avec', 'sur', 'mais',
  // Interjections, onomatopées et accusations de clavier qui ne sont pas des tics de langage
  'inh', 'ahi', 'ah', 'ahh', 'aah', 'unh', 'uh', 'uhh', 'oh', 'ohh', 'eh', 'hein', 'hum', 'hmm', 'euh', 'euhh',
  'ooo', 'oooh', 'ohhh', 'mdr', 'mdrr', 'ptdr', 'lol', 'lmao', 'pfff', 'pf', 'bof', 'bah', 'ben', 'bref',
  'dac', 'daccord', "d'accord", 'd’accord', 'accord', 'ok', 'okay', 'oki', 'okii', 'oe', 'wsh', 'wesh',
  'slt', 'bjr', 'bsr', 'cv', 'qq', 'qqn', 'tkt', 'jpp', 'ptn', 'bon', 'bah', 'hein', 'quoi', 'nan', 'ouais', 'ouai',
  'merci', 'svp', 'stp', 'pardon', 'desole', 'désolé', 'desolee', 'désolée', 'cool', 'super', 'parfait', 'exact',
  'genre', 'truc', 'trucs', 'machin', 'chose', 'choses', 'voila', 'voilà', 'vraiment', 'grave', 'trop', 'quand même',
  'ou', 'et', 'en', 'du', 'de', 'la', 'le', 'un', 'ce', 'cette', 'ces', 'mon', 'ma', 'mes', 'ton', 'ta',
  'tes', 'son', 'sa', 'ses', 'notre', 'nos', 'votre', 'vos', 'leur', 'leurs', 'au', 'aux', 'il', 'elle',
  'ils', 'elles', 'je', 'tu', 'nous', 'vous', 'on', 'me', 'te', 'se', 'ne', 'pas', 'plus', 'moi', 'toi',
  'lui', 'eux', 'y', 'à', 'a', 'd', 'l', 's', 't', 'n', 'j', 'm', 'c', 'qu', 'si', 'bien', 'tres', 'très',
  'tout', 'tous', 'toute', 'toutes', 'comme', 'fait', 'faire', 'être', 'etre', 'avoir', 'suis', 'es',
  'sommes', 'etes', 'êtes', 'sont', 'était', 'etait', 'sera', 'serai', 'vais', 'va', 'vas', 'aller',
  'peux', 'peut', 'peu', 'ici', 'là', 'la', 'oui', 'non', 'ah', 'oh', 'eh', 'ben', 'bah', 'bon', 'ok',
  'okay', 'oui', 'nan', 'voilà', 'voila', 'donc', 'alors', 'aussi', 'encore', 'déjà', 'deja', 'même',
  'meme', 'autre', 'autres', 'rien', 'quelque', 'chose', 'truc', 'trucs', 'gens', 'jour', 'fois',
  'peu', 'beaucoup', 'trop', 'assez', 'vraiment', 'vrmt', 'genre', 'juste', 'parce', 'car', 'quand',
  'comment', 'pourquoi', 'combien', 'quel', 'quelle', 'quels', 'quelles', 'cet', 'cette', 'ces', 'ton',
  "c'est", 'c’est', "j'ai", 'j’ai', "t'as", 't’as', "c'est", 'j’étais', 'j’etais', 'j’étais',
  'votre', 'notre', 'leurs', 'chaque', 'depuis', 'pendant', 'avant', 'après', 'apres', 'sans', 'sous',
  'entre', 'vers', 'chez', 'par', 'pour', 'dans', 'hors', 'lors', 'alors', 'ainsi', 'puis', 'ensuite',
  'ça', 'ca', 'cela', 'ceci', 'celui', 'celle', 'ceux', 'celles', 'dont', 'lequel', 'laquelle', 'lesquels',
  'lesquelles', 'quoi', 'quelque', 'quelques', 'aucun', 'aucune', 'aucuns', 'aucunes', 'chaque', 'plusieurs',
  'certain', 'certains', 'certaine', 'certaines', 'mieux', 'moins', 'très', 'tres', 'assez', 'tellement',
  'vachement', 'grave', 'franchement', 'genre', 'bref', 'vois', 'vois-tu', 'voici', 'voilà', 'hein', 'quoi',
  'ouais', 'ouai', 'wesh', 'frère', 'frere', 'soeur', 'sœur', 'mec', 'gars', 'fille', 'fais', 'fait', 'font',
  'faut', 'falloir', 'devrait', 'doit', 'doivent', 'peuvent', 'peut-être', 'peutetre', 'serait', 'seraient',
  'étais', 'etais', 'étiez', 'etiez', 'étions', 'etions', 'étaient', 'etaient', 'avais', 'avait', 'avaient',
  'aura', 'aurait', 'auront', 'sera', 'seront', 'serez', 'serais', 'serait', 'seraient', 'allait', 'allaient',
  'viens', 'vient', 'viennent', 'venu', 'venue', 'venir', 'dis', 'dit', 'dire', 'dira', 'parle', 'parler',
  'parlé', 'parle', 'vois', 'voir', 'vu', 'sais', 'sait', 'savent', 'savoir', 'connais', 'connait', 'connaît',
  'prends', 'prend', 'prendre', 'donne', 'donner', 'mets', 'met', 'mettre', 'passe', 'passer', 'reste', 'rester',
  'arrive', 'arriver', 'part', 'partir', 'attends', 'attend', 'attendre', 'demande', 'demander', 'répond', 'repond',
  'répondre', 'repondre', 'aime', 'aimer', 'veux', 'veut', 'vouloir', 'peux', 'pouvoir', 'besoin', 'merci',
  'salut', 'bonjour', 'bonsoir', 'coucou', 'bonne', 'nuit', 'matin', 'soir', 'aujourd', 'hier', 'demain', 'maintenant',
  'encore', 'toujours', 'jamais', 'souvent', 'parfois', 'après', 'apres', 'puis', 'ensuite', 'pendant', 'depuis'
]);

function parseTimestamp(ts) {
  if (!ts) return null;
  // Format FR : JJ/MM/AAAA, HH:MM(:SS)  |  Format US : M/D/YY, H:MM AM/PM
  const m = String(ts).match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4}).*?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?/i);
  if (!m) return null;
  let [, day, month, year, hour, minute, second, ampm] = m;
  year = Number(year);
  if (year < 100) year += year > 30 ? 1900 : 2000;
  hour = Number(hour);
  if (ampm) {
    if (/PM/i.test(ampm) && hour < 12) hour += 12;
    if (/AM/i.test(ampm) && hour === 12) hour = 0;
  }
  const d = new Date(year, Number(month) - 1, Number(day), hour, Number(minute), Number(second || 0));
  return Number.isNaN(d.getTime()) ? null : d;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function round(n, d = 1) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function avg(values) {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '');
}

function tokenize(text) {
  return normalizeText(text)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9'’\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2);
}

const NOISE_INTERJECTION = /^(?:h+a*|h+e+|h+i+|h+u+|h+m+|o+h+|o+h*h+|a+h+|a+h*h+|e+h+|e+u+h+|b+a+h+|b+e+n+|b+o+n+|n+a+n+|n+o+n+|o+u+i+s?|o+u+a+i+s?|w+e+s+h+|s+l+t+|b+j+r+|b+s+r+|c+c+|m+d+r+|p+t+d+r+|l+o+l+|l+m+a+o+|x+d+|p+f+f+|b+r+r+|s+i+u+|j+a+j+a+|m+e+r+c+i|s+v+p+|s+t+p+|o+k+a*y?|d+a+c+|a+y+i+|a+y+e+|y+e+p+|n+d+a+n+g+|w+a+i+|w+a+l+o+|w+h+a+t+|t+a+s+|t+s+|r+i+e+n+|o+e+|p+u+t+a+i+n+|f+o+i+s+|c+a+r+r+e*m*e+n+t+|m+o+r+e*|d+e+g+a+g+e+|a+r+r+e*t+e+|s+i+s+i+|s+a+m+a+|s+m+a+h+|h+a+a+n+|m+e*u+f+|w+a+h+|k+h+a+|k+h+a+r+a+|z+a+m+a+n+)$/i;

function isNoiseToken(token) {
  const t = String(token || '').toLowerCase();
  if (!t) return true;
  if (STOPWORDS.has(t)) return true;
  if (NOISE_INTERJECTION.test(t)) return true;
  // Allongements d'une même lettre (ex: "ouiiiii", "nonnn", "hahaha")
  if (/^(.)\1{2,}$/u.test(t)) return true;
  // Mots d'une seule lettre utile (y, a...) ou chiffres isolés
  if (t.length < 3) return true;
  return false;
}

function isMediaMessage(text) {
  const trimmed = String(text || '').trim();
  return MEDIA_PLACEHOLDER_REGEX.test(trimmed) || MEDIA_REGEX.test(trimmed);
}

/**
 * Compte unigrammes (hors stopwords) et bigrammes (contenant au moins un mot porteur)
 */
function countExpressionsFromTokens(tokensList, excludedTokens = null) {
  const excluded = excludedTokens instanceof Set ? excludedTokens : new Set();
  const counts = new Map();
  for (const self of tokensList) {
    for (let i = 0; i < self.tokens.length; i++) {
      const w = self.tokens[i];
      if (!isNoiseToken(w) && !excluded.has(w)) {
        counts.set(w, (counts.get(w) || 0) + 1);
      }
      if (i + 1 < self.tokens.length) {
        const a = self.tokens[i];
        const b = self.tokens[i + 1];
        // Un bigramme dont un mot est un prénom du groupe ou une onomatopée
        // décrit juste "qui parle de qui", pas une signature linguistique.
        if (excluded.has(a) || excluded.has(b)) continue;
        if (isNoiseToken(a) && isNoiseToken(b)) continue;
        if (a.length + b.length >= 4) {
          const bi = `${a} ${b}`;
          counts.set(bi, (counts.get(bi) || 0) + 1);
        }
      }
    }
  }
  return counts;
}

function sortCounts(counts, minCount = 3, limit = 15) {
  return [...counts.entries()]
    .filter(([, c]) => c >= minCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([expr, count]) => ({ expr, count }));
}

function topExpressions(texts, limit = 12) {
  const tokensList = texts.map(t => ({ tokens: tokenize(t) }));
  return sortCounts(countExpressionsFromTokens(tokensList), 3, limit);
}

function tokenContainedInMessage(tokens, exprTokens) {
  if (!exprTokens.length || tokens.length < exprTokens.length) return false;
  for (let i = 0; i <= tokens.length - exprTokens.length; i++) {
    let ok = true;
    for (let j = 0; j < exprTokens.length; j++) {
      if (tokens[i + j] !== exprTokens[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function computeConversationAnalytics(messages) {
  const total = messages.length;
  const byAuthor = new Map();
  const dates = [];
  const timelineMap = new Map();
  const dayMap = new Map();
  const silences = [];
  const fastestReplies = [];
  const longMessages = [];
  const laughPeaks = [];
  const allTexts = [];
  const emojiGlobal = new Map();
  const responseMatrix = new Map(); // "from→to" -> { count, minutes[] }

  let lastDate = null;
  let lastAuthor = null;
  let lastText = '';
  let sessionsCount = 0;

  // Blocs de conversation (coupés dès qu'il y a > 30 min de silence)
  let blockCount = 0;

  // Rafales de messages consécutifs d'un même auteur
  let runAuthor = null;
  let runLength = 0;
  let runStartGapOk = true;

  const ensure = (author) => {
    if (!byAuthor.has(author)) {
      byAuthor.set(author, {
        author,
        count: 0,
        textCount: 0,
        words: 0,
        wordsPerMessage: [],
        questions: 0,
        exclamations: 0,
        upperChars: 0,
        letters: 0,
        laughs: 0,
        emojis: new Map(),
        links: 0,
        media: 0,
        vocals: 0,
        greetings: 0,
        nightMessages: 0,
        hours: new Map(),
        texts: [],
        tokensList: [],
        shortPhrases: new Map(),
        initiated: 0,
        sessionStarts: 0,
        restarts6h: 0,
        restarts24h: 0,
        responseTimes: [],
        fastReplies: 0,
        doubleTexts: 0,
        runs: [],
        lastWords: 0,
        lexicons: {
          apologies: 0, affection: 0, conflict: 0, help: 0, plans: 0, gratitude: 0
        }
      });
    }
    return byAuthor.get(author);
  };

  const closeRun = () => {
    if (!runAuthor || runLength === 0) return;
    const p = ensure(runAuthor);
    p.runs.push(runLength);
    if (runLength > 1) p.doubleTexts += runLength - 1;
    runAuthor = null;
    runLength = 0;
  };

  messages.forEach((msg, index) => {
    const author = msg.author;
    const text = String(msg.message || '');
    const date = parseTimestamp(msg.timestamp);
    if (date) dates.push(date);

    const p = ensure(author);
    p.count++;

    const media = isMediaMessage(text);
    const excluded = !isPersonalStyleMessage(msg);
    const words = media ? [] : tokenize(text);
    if (!media && !excluded) {
      p.textCount++;
      p.words += words.length;
      p.wordsPerMessage.push(words.length);
      allTexts.push(text);
      p.texts.push(text);
      p.tokensList.push({ tokens: words, index, timestamp: msg.timestamp, text });
      // Phrases courtes répétées mot pour mot (salutations, interjections,
      // running gags) : matière première fiable pour les tics de langage.
      const phraseKey = normalizeText(text).replace(/[^a-z0-9'’\s]/g, ' ').replace(/\s+/g, ' ').trim();
      const phraseTokens = phraseKey.split(' ').filter(Boolean);
      if (phraseKey.length >= 2 && phraseKey.length <= 80 && phraseTokens.length <= 8 &&
        !phraseTokens.every(token => isNoiseToken(token))) {
        const entry = p.shortPhrases.get(phraseKey);
        if (entry) entry.count++;
        else p.shortPhrases.set(phraseKey, {
          expr: phraseKey,
          count: 1,
          original: text.trim(),
          id: msg.id ?? index + 1,
          timestamp: msg.timestamp
        });
      }
      if (words.length >= 12 && text.length <= 400) {
        longMessages.push({ index, author, timestamp: msg.timestamp, words: words.length, text: text.slice(0, 240) });
      }
    } else if (media) {
      p.media++;
    }

    if (!excluded && !media && QUESTION_REGEX.test(text)) p.questions++;
    if (!excluded && !media && text.includes('!')) p.exclamations++;
    const letters = media || excluded ? '' : text.replace(/[^\p{L}]/gu, '');
    p.letters += letters.length;
    p.upperChars += (letters.match(/\p{Lu}/gu) || []).length;

    const laughs = media || excluded ? 0 : (text.match(LAUGH_REGEX) || []).length;
    p.laughs += laughs;
    if (laughs >= 2) laughPeaks.push({ index, author, timestamp: msg.timestamp, text: text.slice(0, 220), laughs });

    if (!media && !excluded) {
      for (const emoji of text.match(EMOJI_REGEX) || []) {
        p.emojis.set(emoji, (p.emojis.get(emoji) || 0) + 1);
        emojiGlobal.set(emoji, (emojiGlobal.get(emoji) || 0) + 1);
      }
      if (LINK_REGEX.test(text)) p.links++;
      if (VOCAL_REGEX.test(text)) p.vocals++;
      if (GREETINGS_REGEX.test(text)) p.greetings++;
      for (const [key, regex] of Object.entries(LEXICONS)) {
        const matches = text.match(regex);
        if (matches) p.lexicons[key] += matches.length;
      }
    }

    if (date) {
      const h = date.getHours();
      if (!excluded) {
        p.hours.set(h, (p.hours.get(h) || 0) + 1);
        if (h >= 0 && h < 6) p.nightMessages++;
      }

      const period = `${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`;
      if (!timelineMap.has(period)) {
        timelineMap.set(period, {
          period, total: 0, byParticipant: {}, texts: [], media: 0, laughs: 0, questions: 0, words: 0, textCount: 0
        });
      }
      const tl = timelineMap.get(period);
      tl.total++;
      tl.byParticipant[author] = (tl.byParticipant[author] || 0) + 1;
      if (media) tl.media++;
      else if (!excluded) {
        tl.textCount++;
        tl.words += words.length;
        tl.laughs += laughs;
        if (QUESTION_REGEX.test(text)) tl.questions++;
        if (words.length >= 2) tl.texts.push(text);
      }

      const dayKey = date.toLocaleDateString('fr-FR');
      if (!dayMap.has(dayKey)) dayMap.set(dayKey, { date: dayKey, total: 0, byParticipant: {} });
      const dm = dayMap.get(dayKey);
      dm.total++;
      dm.byParticipant[author] = (dm.byParticipant[author] || 0) + 1;

      if (lastDate) {
        const gapMs = Math.max(0, date.getTime() - lastDate.getTime());
        const gapHours = gapMs / 3_600_000;

        // Nouveau bloc si silence > 30 min
        if (gapHours > 0.5) {
          if (lastAuthor) ensure(lastAuthor).lastWords++;
          blockCount++;
          p.initiated++;
          if (gapHours >= 6) sessionsCount++;
          if (gapHours >= 6 && gapHours < 24 * 365) p.restarts6h++;
          if (gapHours >= 24 && gapHours < 24 * 365) p.restarts24h++;
          if (gapHours >= 6) p.sessionStarts++;
        }

        if (gapHours >= 0 && gapHours <= 0.25 && author !== lastAuthor) {
          fastestReplies.push({
            index, author, replyTo: lastAuthor, seconds: Math.round(gapMs / 1000),
            timestamp: msg.timestamp, text: text.slice(0, 160)
          });
        }
        if (gapHours > 6 && gapHours < 24 * 90) {
          silences.push({
            gapHours: round(gapHours, 1), after: lastAuthor, before: author, date: msg.timestamp,
            afterText: lastText.slice(0, 140), beforeText: text.slice(0, 140)
          });
        }
        if (author !== lastAuthor && gapHours >= 0 && gapHours < 24) {
          const minutes = gapHours * 60;
          p.responseTimes.push(gapHours * 3600);
          if (minutes <= 5) p.fastReplies++;
          const key = `${lastAuthor}→${author}`;
          if (!responseMatrix.has(key)) responseMatrix.set(key, { from: lastAuthor, to: author, count: 0, minutes: [] });
          const entry = responseMatrix.get(key);
          entry.count++;
          entry.minutes.push(minutes);
        }

      } else {
        // Tout premier message : démarre le premier bloc
        blockCount++;
        p.initiated++;
        sessionsCount++;
      }
      // Conserver la date la plus récente (l'export peut contenir de rares
      // inversions de quelques secondes/minutes)
      lastDate = (!lastDate || date.getTime() > lastDate.getTime()) ? date : lastDate;
    }

    // Gestion des rafales (messages consécutifs du même auteur)
    if (author === runAuthor) {
      runLength++;
    } else {
      closeRun();
      runAuthor = author;
      runLength = 1;
    }

    lastAuthor = author;
    lastText = text;
  });

  closeRun();
  // Dernier mot du dernier bloc de conversation
  if (lastAuthor) ensure(lastAuthor).lastWords++;

  // Expressions : comptage global et par participant.
  // Les prénoms du groupe et les interjections sont exclus des tics.
  const authorNameTokens = new Set();
  for (const author of byAuthor.keys()) {
    for (const token of tokenize(author)) authorNameTokens.add(token);
  }
  const globalTokens = [];
  for (const p of byAuthor.values()) {
    for (const t of p.tokensList) globalTokens.push(t);
  }
  const globalCounts = countExpressionsFromTokens(globalTokens, authorNameTokens);
  const selectedExpressions = new Set(
    sortCounts(globalCounts, 3, 60).map(e => e.expr)
  );

  const participantCounts = new Map();
  for (const [author, p] of byAuthor.entries()) {
    const counts = countExpressionsFromTokens(p.tokensList, authorNameTokens);
    participantCounts.set(author, counts);
    for (const e of sortCounts(counts, 3, 30)) selectedExpressions.add(e.expr);
  }

  // Signatures linguistiques : expression sur-représentée chez un participant
  const signaturesByAuthor = new Map();
  for (const [author, p] of byAuthor.entries()) {
    const own = participantCounts.get(author) || new Map();
    const expectedShare = total ? p.count / total : 1;
    const signatures = [];
    for (const [expr, ownCount] of own.entries()) {
      if (ownCount < 3) continue;
      const totalCount = globalCounts.get(expr) || ownCount;
      const dominance = ownCount / Math.max(1, totalCount);
      const lift = dominance / Math.max(0.05, expectedShare);
      if (dominance >= 0.65 && lift >= 1.35) {
        signatures.push({ expr, count: ownCount, dominance: round(dominance, 2) });
        selectedExpressions.add(expr);
      }
    }
    signatures.sort((a, b) => (b.count * b.dominance) - (a.count * a.dominance));
    signaturesByAuthor.set(author, signatures.slice(0, 8));
  }

  // Occurrences des expressions sélectionnées (pour exemples + adoption inter-participants)
  const occurrences = new Map();
  for (const expr of selectedExpressions) occurrences.set(expr, []);
  const exprTokensCache = new Map();
  for (const expr of selectedExpressions) exprTokensCache.set(expr, expr.split(' '));

  for (const [author, p] of byAuthor.entries()) {
    for (const item of p.tokensList) {
      for (const expr of selectedExpressions) {
        const list = occurrences.get(expr);
        if (!list || list.length >= 60) continue;
        if (tokenContainedInMessage(item.tokens, exprTokensCache.get(expr))) {
          list.push({ index: item.index, author, timestamp: item.timestamp, text: item.text });
        }
      }
    }
  }

  const participants = {};
  const responseMatrixObj = {};
  const pairStats = {};
  for (const [key, entry] of responseMatrix.entries()) {
    const avgMin = entry.count ? avg(entry.minutes) : 0;
    const medMin = entry.count ? median(entry.minutes) : 0;
    responseMatrixObj[key] = {
      from: entry.from, to: entry.to, count: entry.count,
      avgMin: round(avgMin, 1), medianMin: round(medMin, 1)
    };
    if (!pairStats[entry.from]) pairStats[entry.from] = {};
    pairStats[entry.from][entry.to] = responseMatrixObj[key];
  }

  for (const [author, p] of byAuthor.entries()) {
    const emojis = [...p.emojis.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([emoji, count]) => ({ emoji, count }));
    const hours = [...p.hours.entries()].sort((a, b) => b[1] - a[1]);
    const validResponses = p.responseTimes.filter(t => Number.isFinite(t) && t >= 0 && t < 86400);
    const ownCounts = participantCounts.get(author) || new Map();

    const buildExprList = (limit, minCount = 3) =>
      sortCounts(ownCounts, minCount, limit).map(e => {
        const occ = occurrences.get(e.expr) || [];
        const ownOcc = occ.filter(o => o.author === author);
        const example = ownOcc[0] || occ[0] || null;
        return {
          expr: e.expr,
          count: e.count,
          example: example ? {
            id: example.index + 1,
            timestamp: example.timestamp,
            citation: example.text.slice(0, 160)
          } : null
        };
      });

    const topExpressionsList = buildExprList(10, 3);
    const signatures = (signaturesByAuthor.get(author) || []).map(s => {
      const occ = occurrences.get(s.expr) || [];
      const ownOcc = occ.filter(o => o.author === author);
      const example = ownOcc[0] || occ[0] || null;
      return {
        expr: s.expr,
        count: s.count,
        dominance: s.dominance,
        example: example ? {
          id: example.index + 1,
          timestamp: example.timestamp,
          citation: example.text.slice(0, 160)
        } : null
      };
    });

    const burstLengths = p.runs;
    const avgResponseMin = validResponses.length ? round(avg(validResponses) / 60, 1) : null;
    const medResponseMin = validResponses.length ? round(median(validResponses) / 60, 1) : null;
    const repeatedPhrases = [...p.shortPhrases.values()]
      .filter(entry => entry.count >= 2 && !authorNameTokens.has(entry.expr))
      .sort((a, b) => (b.count * Math.min(b.expr.length, 24)) - (a.count * Math.min(a.expr.length, 24)))
      .slice(0, 16)
      .map(entry => ({
        expr: entry.expr,
        count: entry.count,
        example: {
          id: entry.id,
          timestamp: entry.timestamp,
          citation: entry.original.slice(0, 160)
        }
      }));

    participants[author] = {
      author,
      messages: p.count,
      sharePct: total ? round((p.count / total) * 100) : 0,
      textMessages: p.textCount,
      words: p.words,
      avgWords: p.textCount ? round(p.words / p.textCount) : 0,
      medianWords: median(p.wordsPerMessage),
      questions: p.questions,
      questionPct: p.count ? round((p.questions / p.count) * 100) : 0,
      exclamationPct: p.count ? round((p.exclamations / p.count) * 100) : 0,
      uppercasePct: p.letters ? round((p.upperChars / p.letters) * 100) : 0,
      laughs: p.laughs,
      laughPer100: p.textCount ? round((p.laughs / p.textCount) * 100) : 0,
      emojis,
      links: p.links,
      media: p.media,
      mediaPct: p.count ? round((p.media / p.count) * 100) : 0,
      vocals: p.vocals,
      greetings: p.greetings,
      nightMessages: p.nightMessages,
      nightPct: p.count ? round((p.nightMessages / p.count) * 100) : 0,
      peakHour: hours.length ? `${hours[0][0]}h` : '—',
      initiated: p.initiated,
      initiatedPct: blockCount ? round((p.initiated / blockCount) * 100) : 0,
      sessionStarts: p.sessionStarts,
      sessionStartsPct: Math.max(1, sessionsCount) ? round((p.sessionStarts / Math.max(1, sessionsCount - 1)) * 100) : 0,
      restarts6h: p.restarts6h,
      restarts24h: p.restarts24h,
      avgResponseMin,
      medianResponseMin: medResponseMin,
      fastReplies: p.fastReplies,
      fastReplyPct: validResponses.length ? round((p.fastReplies / validResponses.length) * 100) : 0,
      doubleTexts: p.doubleTexts,
      doubleTextPct: p.count ? round((p.doubleTexts / p.count) * 100) : 0,
      maxBurst: burstLengths.length ? Math.max(...burstLengths) : 0,
      avgBurst: burstLengths.length ? round(avg(burstLengths), 1) : 0,
      lastWords: p.lastWords,
      lexicons: p.lexicons,
      repeatedPhrases,
      topExpressions: topExpressionsList,
      signatureExpressions: signatures
    };
  }

  // Expresssions adoptées : une personne lance, l'autre reprend ensuite
  const adoptedExpressions = [];
  for (const [expr, occ] of occurrences.entries()) {
    if (occ.length < 3) continue;
    const by = new Map();
    for (const o of occ) {
      if (!by.has(o.author)) by.set(o.author, []);
      by.get(o.author).push(o);
    }
    if (by.size < 2) continue;
    const sortedOcc = [...occ].sort((a, b) => a.index - b.index);
    const initiator = sortedOcc[0].author;
    const adopters = [];
    for (const [author, list] of by.entries()) {
      if (author === initiator) continue;
      const afterFirst = list.filter(o => o.index > sortedOcc[0].index);
      if (afterFirst.length >= 2) {
        adopters.push({ auteur: author, occurrences: afterFirst.length, premiere: afterFirst[0].timestamp });
      }
    }
    if (!adopters.length) continue;
    // Éviter les trop petits bigrammes communs sans intérêt
    if (!expr.includes(' ') && expr.length < 5) continue;
    adoptedExpressions.push({
      expression: expr,
      initiateur: initiator,
      totalOccurrences: occ.length,
      premiereUtilisation: sortedOcc[0].timestamp,
      adoptants: adopters
    });
  }
  adoptedExpressions.sort((a, b) => b.totalOccurrences - a.totalOccurrences);

  const timeline = [...timelineMap.values()]
    .sort((a, b) => {
      const [ma, ya] = a.period.split('/').map(Number);
      const [mb, yb] = b.period.split('/').map(Number);
      return (ya - yb) || (ma - mb);
    })
    .map(tl => ({
      period: tl.period,
      total: tl.total,
      media: tl.media,
      byParticipant: tl.byParticipant,
      avgWords: tl.textCount ? round(tl.words / tl.textCount) : 0,
      laughs: tl.laughs,
      questions: tl.questions,
      topExpressions: sortCounts(countExpressionsFromTokens(tl.texts.map(t => ({ tokens: tokenize(t) })), authorNameTokens), 2, 4)
    }));

  const busiestDays = [...dayMap.values()]
    .sort((a, b) => b.total - a.total)
    .slice(0, 6);

  const firstDate = dates.length ? new Date(Math.min(...dates.map(d => d.getTime()))) : null;
  const lastDateObj = dates.length ? new Date(Math.max(...dates.map(d => d.getTime()))) : null;
  const durationDays = firstDate && lastDateObj
    ? Math.round((lastDateObj - firstDate) / 86_400_000)
    : 0;

  const globalTopExpressions = sortCounts(globalCounts, 3, 16).map(e => {
    const occ = occurrences.get(e.expr) || [];
    const example = occ[0] || null;
    return {
      expr: e.expr,
      count: e.count,
      example: example ? { id: example.index + 1, timestamp: example.timestamp, citation: example.text.slice(0, 160) } : null
    };
  });

  return {
    totalMessages: total,
    textMessages: allTexts.length,
    mediaMessages: total - allTexts.length,
    dateRange: firstDate && lastDateObj
      ? { start: firstDate.toLocaleDateString('fr-FR'), end: lastDateObj.toLocaleDateString('fr-FR') }
      : null,
    durationDays,
    durationMonths: round(durationDays / 30, 1),
    activeDays: dayMap.size,
    sessionCount: Math.max(1, sessionsCount),
    blockCount,
    avgMessagesPerActiveDay: dayMap.size ? round(total / dayMap.size) : 0,
    participants,
    timeline,
    busiestDays,
    globalTopExpressions,
    adoptedExpressions: adoptedExpressions.slice(0, 10),
    emojiTop: [...emojiGlobal.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([emoji, count]) => ({ emoji, count })),
    silences: silences.sort((a, b) => b.gapHours - a.gapHours).slice(0, 6),
    fastestReplies: fastestReplies.sort((a, b) => a.seconds - b.seconds).slice(0, 8),
    longestMessages: longMessages.sort((a, b) => b.words - a.words).slice(0, 10),
    laughPeaks: laughPeaks.sort((a, b) => b.laughs - a.laughs).slice(0, 10),
    responseMatrix: responseMatrixObj,
    pairStats
  };
}

/**
 * Sélectionne des messages représentatifs d'un participant répartis sur TOUTE
 * la chronologie (échantillonnage stratifié), avec leurs identifiants globaux.
 */
function evidenceQualityScore(text) {
  const raw = String(text || '').trim();
  if (!raw) return -100;
  const words = raw.split(/\s+/).filter(Boolean);
  const contentTokens = tokenize(raw).filter(t => !isNoiseToken(t));
  let score = contentTokens.length * 2 + Math.min(words.length, 16);
  if (raw.length >= 24 && raw.length <= 180) score += 3;
  if (raw.length < 12) score -= 4;
  if (/\?/.test(raw)) score += 1;
  if (/[!]/.test(raw)) score += 1;
  if (contentTokens.length < 2) score -= 6;
  // Les réponses purement phatiques ("ok", "d'accord", "mdr") ne prouvent rien.
  if (/^(?:ok(?:ay)?|d'accord|d’accord|oui|non|mdr+|ptdr+|lol|merci|svp|stp|pardon)[\s.!?]*$/i.test(raw)) score -= 8;
  return score;
}

function buildParticipantEvidence(messages, author, maxQuotes = 60) {
  // On retire le bruit (prénoms/onomatopées) des messages pour mieux classer.
  const authorNameTokens = new Set();
  const seenAuthors = new Set();
  for (const m of messages) {
    if (seenAuthors.has(m.author)) continue;
    seenAuthors.add(m.author);
    for (const token of tokenize(m.author)) authorNameTokens.add(token);
  }
  const candidates = [];
  messages.forEach((m, index) => {
    if (m.author !== author || !isPersonalStyleMessage(m)) return;
    const text = String(m.message || '').trim();
    if (!text || isMediaMessage(text)) return;
    if (text.length < 4 || text.length > 240) return;
    if (/^\p{Extended_Pictographic}+$/u.test(text)) return;
    const contentTokens = tokenize(text).filter(t => !isNoiseToken(t) && !authorNameTokens.has(t));
    if (!contentTokens.length) return;
    candidates.push({
      id: m.id ?? index + 1,
      timestamp: m.timestamp,
      message: text,
      length: text.length,
      score: evidenceQualityScore(text)
    });
  });

  if (candidates.length <= maxQuotes) {
    return candidates.map(({ id, timestamp, message }) => ({ id, timestamp, message }));
  }

  const selected = [];
  const seenTexts = new Set();
  const bucketSize = candidates.length / maxQuotes;
  for (let i = 0; i < maxQuotes; i++) {
    const start = Math.floor(i * bucketSize);
    const end = Math.max(start + 1, Math.floor((i + 1) * bucketSize));
    const bucket = candidates.slice(start, end)
      .sort((a, b) => b.score - a.score || b.length - a.length);
    const picked = bucket.find(candidate => {
      const key = normalizeText(candidate.message).replace(/\s+/g, ' ').slice(0, 80);
      if (!key || seenTexts.has(key)) return false;
      seenTexts.add(key);
      return true;
    }) || bucket[0];
    if (picked) selected.push({ id: picked.id, timestamp: picked.timestamp, message: picked.message });
  }
  // Remettre l'échantillon dans l'ordre chronologique pour que le LLM voie l'évolution.
  return selected;
}

/**
 * Sélectionne, pour chaque segment chronologique, un échantillon stratifié + les
 * messages à forte signalétique (expressions fréquentes, rires, pavés, silences…).
 * (Conservé pour compatibilité ; le pipeline actuel lit 100 % des messages.)
 */
function selectSegmentEvidence(messages, analytics, maxMessages = 70, globalOffset = 0) {
  const n = messages.length;
  if (n <= maxMessages) return messages.map((_, i) => i);

  const chosen = new Set();
  const stratifiedCount = Math.min(Math.floor(maxMessages * 0.6), n);
  for (let k = 0; k < stratifiedCount; k++) {
    chosen.add(Math.round(k * (n - 1) / Math.max(1, stratifiedCount - 1)));
  }

  const highSignal = [
    ...analytics.longestMessages,
    ...analytics.laughPeaks,
    ...analytics.fastestReplies,
    ...analytics.silences.map(s => ({ index: -1, timestamp: s.date }))
  ];
  for (const item of highSignal) {
    if (chosen.size >= maxMessages) break;
    if (typeof item.index === 'number' && item.index >= globalOffset && item.index < globalOffset + n) {
      chosen.add(item.index - globalOffset);
    } else if (item.timestamp) {
      const target = parseTimestamp(item.timestamp);
      if (target) {
        let bestIdx = -1;
        let bestDiff = Infinity;
        for (let i = 0; i < n; i++) {
          const d = parseTimestamp(messages[i].timestamp);
          if (!d) continue;
          const diff = Math.abs(d.getTime() - target.getTime());
          if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
        }
        if (bestIdx >= 0 && bestDiff <= 3_600_000) chosen.add(bestIdx);
      }
    }
  }

  const recurring = [...analytics.globalTopExpressions, ...Object.values(analytics.participants).flatMap(p => p.topExpressions)]
    .map(e => e.expr)
    .filter(Boolean);
  for (let i = 0; i < n && chosen.size < maxMessages; i++) {
    if (chosen.has(i)) continue;
    const low = normalizeText(messages[i].message);
    if (recurring.some(expr => low.includes(expr))) chosen.add(i);
  }

  return [...chosen].sort((a, b) => a - b).slice(0, maxMessages);
}

/**
 * Digest détaillé (≈2000-3000 tokens) injecté dans les prompts de synthèse.
 * Chaque chiffre est calculé sur 100 % des messages.
 */
function buildAnalyticsDigest(analytics) {
  const lines = [];
  lines.push(`VOLUME : ${analytics.totalMessages} messages (${analytics.textMessages} textes, ${analytics.mediaMessages} médias/stickers/vocaux) | ${analytics.dateRange?.start || '?'} → ${analytics.dateRange?.end || '?'} (${analytics.durationDays} jours, ${analytics.durationMonths} mois, ${analytics.activeDays} jours actifs, ${analytics.sessionCount} sessions, ${analytics.blockCount} blocs de conversation, ${analytics.avgMessagesPerActiveDay} msg/jour actif)`);
  lines.push('');
  lines.push('PAR PARTICIPANT (calculé sur TOUS les messages) :');
  for (const p of Object.values(analytics.participants)) {
    lines.push(`• ${p.author} : ${p.messages} msg (${p.sharePct}%), ${p.avgWords} mots/moy (médiane ${p.medianWords}), ${p.initiated} reprises de bloc (${p.initiatedPct}% des blocs), ${p.sessionStarts} relances après ≥6h de silence, répond en médiane ${p.medianResponseMin ?? '?'} min, ${p.fastReplies} réponses <5min, questions ${p.questionPct}%, « ! » ${p.exclamationPct}%, MAJ ${p.uppercasePct}%, rires ${p.laughs}, médias ${p.media} (${p.mediaPct}%), messages consécutifs (double-texte) ${p.doubleTexts} (${p.doubleTextPct}%), rafales max ${p.maxBurst}, derniers mots ${p.lastWords}, messages nocturnes ${p.nightMessages} (${p.nightPct}%), pic d'activité ${p.peakHour}`);
    if (p.emojis.length) lines.push(`  Emojis favoris : ${p.emojis.map(e => `${e.emoji}×${e.count}`).join(' ')}`);
    if (p.topExpressions.length) lines.push(`  Expressions récurrentes : ${p.topExpressions.slice(0, 7).map(e => `« ${e.expr} »×${e.count}`).join(', ')}`);
    if (p.signatureExpressions.length) lines.push(`  Signatures linguistiques : ${p.signatureExpressions.slice(0, 5).map(e => `« ${e.expr} »×${e.count} (${Math.round(e.dominance * 100)}% à lui/elle)`).join(', ')}`);
    const lx = p.lexicons;
    lines.push(`  Lexiques : excuses ${lx.apologies}, affection ${lx.affection}, conflit ${lx.conflict}, aide ${lx.help}, plans ${lx.plans}, remerciements ${lx.gratitude}`);
  }
  lines.push('');
  lines.push('ÉVOLUTION CHRONOLOGIQUE (par mois) :');
  for (const t of analytics.timeline) {
    const parts = Object.entries(t.byParticipant).map(([k, v]) => `${k}:${v}`).join(' / ');
    const top = t.topExpressions.length ? ` | top: ${t.topExpressions.slice(0, 2).map(e => `${e.expr}×${e.count}`).join(', ')}` : '';
    lines.push(`• ${t.period} : ${t.total} msg (${parts}) | médias:${t.media} rires:${t.laughs} questions:${t.questions}${top}`);
  }
  lines.push('');
  if (analytics.globalTopExpressions.length) {
    lines.push(`EXPRESSIONS LES PLUS FRÉQUENTES (tout le chat) : ${analytics.globalTopExpressions.slice(0, 12).map(e => `« ${e.expr} »×${e.count}`).join(', ')}`);
  }
  if (analytics.adoptedExpressions.length) {
    lines.push(`EXPRESSIONS ADOPTÉES (initiateur → repris par l'autre) : ${analytics.adoptedExpressions.slice(0, 5).map(a => `« ${a.expression} » lancée par ${a.initiateur} (${a.premiereUtilisation}), reprise par ${a.adoptants.map(x => `${x.auteur}×${x.occurrences}`).join(', ')}`).join(' | ')}`);
  }
  const pairEntries = Object.values(analytics.responseMatrix || {});
  if (pairEntries.length) {
    lines.push(`MATRICE DE RÉPONSE (qui répond à qui) : ${pairEntries.map(m => `${m.from}→${m.to}: ${m.count} fois, moy ${m.avgMin}min (méd ${m.medianMin}min)`).join(' | ')}`);
  }
  if (analytics.silences.length) {
    lines.push(`SILENCES MARQUANTS : ${analytics.silences.slice(0, 4).map(s => `${s.gapHours}h entre ${s.after} et ${s.before} (${s.date})`).join(' | ')}`);
  }
  if (analytics.busiestDays.length) {
    lines.push(`JOURS LES PLUS ACTIFS : ${analytics.busiestDays.slice(0, 4).map(d => `${d.date} (${d.total} msg)`).join(', ')}`);
  }
  if (analytics.emojiTop.length) {
    lines.push(`EMOJIS GLOBAUX : ${analytics.emojiTop.slice(0, 8).map(e => `${e.emoji}×${e.count}`).join(' ')}`);
  }
  return lines.join('\n');
}

/**
 * Version très compacte (~350-500 tokens) pour donner le contexte global aux
 * prompts de la phase MAP sans exploser le budget de tokens.
 */
function buildCompactAnalyticsBrief(analytics) {
  const parts = [];
  const pList = Object.values(analytics.participants)
    .map(p => `${p.author}: ${p.messages} msg (${p.sharePct}%), ${p.avgWords} mots/moy, rires ${p.laughs}, médias ${p.media}, réponses <5min ${p.fastReplies}, tics: ${p.topExpressions.slice(0, 3).map(e => `«${e.expr}»×${e.count}`).join(', ') || '—'}`)
    .join(' | ');
  parts.push(`CONTEXTE GLOBAL (100% des messages) : ${analytics.totalMessages} messages du ${analytics.dateRange?.start || '?'} au ${analytics.dateRange?.end || '?'} (${analytics.durationMonths} mois, ${analytics.sessionCount} sessions).`);
  parts.push(`Participants : ${pList}`);
  if (analytics.globalTopExpressions.length) {
    parts.push(`Top expressions globales : ${analytics.globalTopExpressions.slice(0, 6).map(e => `«${e.expr}»×${e.count}`).join(', ')}`);
  }
  if (analytics.adoptedExpressions.length) {
    parts.push(`Reprises croisées : ${analytics.adoptedExpressions.slice(0, 3).map(a => `«${a.expression}» (${a.initiateur}→${a.adoptants.map(x => x.auteur).join('/')})`).join(', ')}`);
  }
  return parts.join('\n');
}

module.exports = {
  parseTimestamp,
  normalizeText,
  tokenize,
  isNoiseToken,
  computeConversationAnalytics,
  selectSegmentEvidence,
  buildAnalyticsDigest,
  buildCompactAnalyticsBrief,
  buildParticipantEvidence,
  isMediaMessage
};
