/**
 * Parse un fichier .txt d'export WhatsApp
 * Formats supportés:
 * - JJ/MM/AAAA, HH:MM - Nom: message
 * - [JJ/MM/AAAA, HH:MM:SS] Nom: message
 * - [JJ/MM/AAAA HH:MM:SS] Nom: message
 * - M/D/YY, H:MM AM/PM - Name: message (format US)
 *
 * Les médias omis (images, stickers, vocaux...) sont conservés sous la forme
 * "[média]" afin de ne pas fausser les volumes et de permettre leur analyse
 * (fréquence des stickers, réponses en médias, etc.).
 */

const MEDIA_PLACEHOLDERS = [
  '<médias omis>',
  '<media omitted>',
  'media omitted',
  'image omitted',
  'video omitted',
  'audio omitted',
  'sticker omitted',
  'gif omitted',
  'document omitted',
  'contact card omitted',
  '<média omis>',
  '<media omis>',
  'média omis',
  'media omis',
  'image omise',
  'vidéo omise',
  'audio omis'
];

const SYSTEM_PATTERNS = [
  /chiffrés de bout en bout/i,
  /messages and calls are end-to-end encrypted/i,
  /a modifié (ce groupe|le sujet|ce message)/i,
  /changed (the subject|this group)/i,
  /a ajouté/i,
  /added/i,
  /a quitté/i,
  /left/i,
  /a été retiré/i,
  /was removed/i,
  /a créé le groupe/i,
  /created group/i,
  /vous avez/i,
  /you changed/i,
  /modifié ce message/i,
  /this message was edited/i,
  /supprimé ce message/i,
  /deleted this message/i,
  /épinglé/i,
  /pinned/i
];

function isMediaPlaceholder(text) {
  const low = text.trim().toLowerCase();
  return MEDIA_PLACEHOLDERS.some(p => low === p || low.includes(p));
}

function parseLineStart(line) {
  // [JJ/MM/AAAA, HH:MM(:SS)?] Nom: message
  let m = line.match(/^\[(\d{1,2}\/\d{1,2}\/\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\]\s*(.*)$/i);
  if (m) {
    return { timestamp: `${m[1]}, ${m[2]}`.trim(), rest: m[3].trim() };
  }

  // JJ/MM/AAAA, HH:MM(:SS)?( AM/PM)? - reste
  m = line.match(/^(\d{1,2}\/\d{1,2}\/\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\s*[-–]\s*(.*)$/i);
  if (m) {
    return { timestamp: `${m[1]}, ${m[2]}`.trim(), rest: m[3].trim() };
  }

  // Format US avec date/heure supplémentaires : M/D/YY, H:MM AM/PM - ...
  m = line.match(/^(\d{1,2}\/\d{1,2}\/\d{2,4},\s*\d{1,2}:\d{2}(?:\s*[AP]M)?)\s*[-–]\s*(.*)$/i);
  if (m) {
    return { timestamp: m[1].trim(), rest: m[2].trim() };
  }

  return null;
}

function parseWhatsAppExport(content) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const messages = [];

  console.log(`🔍 Parsing ${lines.length} lignes...`);

  let currentMessage = null;
  let matchCount = 0;

  for (let rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const start = parseLineStart(line);

    if (start) {
      // Nouvelle ligne horodatée : déterminer si c'est un message ou une ligne système
      const colonIdx = start.rest.indexOf(':');
      const authorPart = colonIdx > 0 ? start.rest.slice(0, colonIdx).trim() : '';
      const messagePart = colonIdx > 0 ? start.rest.slice(colonIdx + 1).trim() : '';

      const looksLikeSystem =
        colonIdx <= 0 ||
        !authorPart ||
        authorPart.length > 60 ||
        SYSTEM_PATTERNS.some(re => re.test(authorPart)) ||
        /^messages? et les appels/i.test(authorPart) ||
        /end-to-end encrypted/i.test(authorPart);

      if (looksLikeSystem) {
        if (currentMessage) {
          messages.push(currentMessage);
          currentMessage = null;
        }
        continue;
      }

      matchCount++;
      if (currentMessage) messages.push(currentMessage);

      let messageText = messagePart;
      if (isMediaPlaceholder(messageText)) messageText = '[média]';
      // Nettoyer la mention d'édition ajoutée par WhatsApp
      messageText = messageText.replace(/\s*<Ce message a été modifié>\s*$/i, '').trim();

      currentMessage = {
        timestamp: start.timestamp.trim(),
        author: authorPart,
        message: messageText
      };
    } else if (currentMessage) {
      // Continuation d'un message multiligne
      const cleaned = line.replace(/\s*<Ce message a été modifié>\s*$/i, '').trim();
      if (cleaned) currentMessage.message += (currentMessage.message ? ' ' : '') + cleaned;
    }
  }

  if (currentMessage) messages.push(currentMessage);

  console.log(`✅ ${matchCount} messages matchés, ${messages.length} messages parsés`);

  return messages.map((message, index) => ({
    ...message,
    id: index + 1,
    sourceType: classifyMessage(message.message)
  }));
}

function classifyMessage(text) {
  const value = String(text || '');
  const low = value.toLowerCase();
  const promotional = /https?:\/\/|www\.|dropship|gagner de l'argent en ligne|rejoignez moi|créé le site web|avec l'aide de websites/i.test(low);
  const automated = /vous a envoyé un défi|vrai ou faux|quiz|cliquez maintenant|a rejoint le groupe|a quitté le groupe|messages.*chiffrés/i.test(low);
  return promotional || automated ? 'non_personal' : 'conversation';
}

/**
 * Extrait les statistiques de base de la conversation
 */
function extractStats(messages) {
  if (messages.length === 0) {
    return {
      totalMessages: 0,
      participantCount: 0,
      participants: [],
      participantStats: {},
      dateRange: null,
      durationMonths: 0
    };
  }

  const participants = {};
  const dates = [];

  messages.forEach(msg => {
    if (!participants[msg.author]) {
      participants[msg.author] = {
        totalMessages: 0,
        totalWords: 0
      };
    }

    participants[msg.author].totalMessages++;
    participants[msg.author].totalWords += msg.message.split(/\s+/).filter(Boolean).length;

    // Extraire les dates pour calculer la durée
    try {
      const dateMatch = msg.timestamp.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
      if (dateMatch) {
        const [, day, month, yearRaw] = dateMatch;
        let year = Number(yearRaw);
        if (year < 100) year += year > 30 ? 1900 : 2000;
        dates.push(new Date(year, Number(month) - 1, Number(day)));
      }
    } catch (e) {
      // Ignorer les erreurs de parsing de date
    }
  });

  // Calculer la période de la conversation
  let dateRange = null;
  let durationMonths = 0;

  if (dates.length > 0) {
    dates.sort((a, b) => a - b);
    const firstDate = dates[0];
    const lastDate = dates[dates.length - 1];

    dateRange = {
      start: firstDate.toLocaleDateString('fr-FR'),
      end: lastDate.toLocaleDateString('fr-FR')
    };

    const diffTime = Math.abs(lastDate - firstDate);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    durationMonths = Math.round(diffDays / 30);
  }

  return {
    totalMessages: messages.length,
    participantCount: Object.keys(participants).length,
    participants: Object.keys(participants),
    participantStats: participants,
    dateRange,
    durationMonths
  };
}

module.exports = {
  parseWhatsAppExport,
  extractStats,
  classifyMessage
};
