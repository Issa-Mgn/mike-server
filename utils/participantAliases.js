function applyParticipantAliases(messages, aliases = {}) {
  let renamed = 0;
  const rewritten = messages.map(message => {
    const target = aliases[message.author];
    if (!target || target === message.author) return message;
    renamed++;
    return { ...message, author: target };
  });
  return { messages: rewritten, renamed };
}

module.exports = { applyParticipantAliases };
