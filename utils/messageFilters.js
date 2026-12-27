const BOT_AUTHOR_PATTERNS = [
  /^(?:meta\s*ai|whatsapp|chatgpt|openai|copilot|gemini|claude|perplexity|character\.ai)$/i,
  /(?:^|\s)(?:bot|assistant|automated)(?:$|\s)/i
];

const SYSTEM_AUTHOR_PATTERNS = [/^(?:system|système|notification système)$/i];

const SYSTEM_MESSAGE_PATTERNS = [
  /^(?:this message was deleted|ce message a été supprimé|message supprimé)[.!]?$/i,
  /^(?:you deleted this message|vous avez supprimé ce message)[.!]?$/i,
  /^(?:.+) (?:a rejoint|a quitté|a été ajouté|a été retiré|a changé le sujet du groupe|a modifié le sujet du groupe)(?:.+)?$/i,
  /^(?:.+) (?:joined|left|was added|was removed|changed the group subject)(?:.+)?$/i,
  /^(?:messages and calls are end-to-end encrypted|les messages et les appels sont chiffrés de bout en bout)/i
];

const FORWARDED_PREFIX = /^(?:transféré|transferee|forwarded|fwd)\s*:?\s*/i;
const BIBLE_BOOKS = '(?:genèse|exode|lévitique|nombres|deutéronome|josué|juges|ruth|(?:1|2|3)\s*rois|psaumes?|proverbes|ecclésiaste|cantique des cantiques|ésaïe|jérémie|ézéchiel|daniel|matthieu|marc|luc|jean|actes|romains|corinthiens|galates|éphésiens|philippiens|colossiens|thessaloniciens|timothée|hébreux|jacques|pierre|apocalypse)';
const BIBLE_REFERENCE = new RegExp(`\\b${BIBLE_BOOKS}\\s+\\d{1,3}\\s*[:.]\\s*\\d{1,3}\\b`, 'i');

function isBotAuthor(author) {
  const value = String(author || '').trim();
  return BOT_AUTHOR_PATTERNS.some(pattern => pattern.test(value));
}

function isSystemAuthor(author) {
  return SYSTEM_AUTHOR_PATTERNS.some(pattern => pattern.test(String(author || '').trim()));
}

function isSystemMessage(message) {
  const value = String(message || '').trim();
  return SYSTEM_MESSAGE_PATTERNS.some(pattern => pattern.test(value));
}

function classifyPastedText(message) {
  const value = String(message || '').trim();
  if (!value) return null;
  if (FORWARDED_PREFIX.test(value)) return 'forwarded';

  const referenceCount = value.match(new RegExp(BIBLE_REFERENCE.source, 'gi'))?.length || 0;
  // A long excerpt indexed by verse numbers is shared/pasted text even when
  // it contains only one canonical reference (e.g. a whole chapter of John).
  const verseMarkerCount = (value.match(/\[\d{1,3}\]/g) || []).length;
  if (value.length >= 280 && referenceCount >= 1 && (referenceCount >= 2 || verseMarkerCount >= 2)) {
    return 'pasted';
  }
  // Scripts / AI summaries pasted as long formatted blocks are shared text,
  // not the sender's everyday writing style.
  if (value.length >= 800 && (value.match(/\*\*[^*\n]+\*\*/g) || []).length >= 4) return 'pasted';
  if (value.length >= 1500 &&
    /\b(?:script(?:\s+de\s+production)?|voix\s+off|clip\s+\d+|storyboard|sc[ée]nario)\b/i.test(value)) {
    return 'pasted';
  }
  return null;
}

function classifyMessage(message, author = '') {
  if (isBotAuthor(author)) return 'bot';
  if (isSystemAuthor(author) || isSystemMessage(message)) return 'system';
  const pastedType = classifyPastedText(message);
  if (pastedType) return pastedType;

  const value = String(message || '');
  const low = value.toLowerCase();
  const promotional = /https?:\/\/|www\.|dropship|gagner de l'argent en ligne|rejoignez moi|créé le site web|avec l'aide de websites/i.test(low);
  const automated = /vous a envoyé un défi|vrai ou faux|quiz|cliquez maintenant|a rejoint le groupe|a quitté le groupe|messages.*chiffrés/i.test(low);
  return promotional || automated ? 'non_personal' : 'conversation';
}

function isExcludedFromParticipants(message) {
  return isBotAuthor(message?.author) || isSystemAuthor(message?.author) ||
    message?.sourceType === 'bot' || message?.sourceType === 'system';
}

function isPersonalStyleMessage(message) {
  return !isExcludedFromParticipants(message) &&
    !['non_personal', 'forwarded', 'pasted'].includes(message?.sourceType);
}

module.exports = {
  classifyMessage,
  classifyPastedText,
  isBotAuthor,
  isSystemAuthor,
  isSystemMessage,
  isExcludedFromParticipants,
  isPersonalStyleMessage
};
