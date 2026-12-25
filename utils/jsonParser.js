/**
 * Extraction tolérante d'un objet JSON depuis une réponse LLM
 * (texte autour, balises markdown, JSON tronqué…).
 */

function repairTruncatedJson(str) {
  let s = String(str || '').trim();
  const stack = [];
  let inString = false;
  let escape = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (escape) { escape = false; continue; }
    if (c === '\\' && inString) { escape = true; continue; }
    if (c === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (c === '{') stack.push('}');
    else if (c === '[') stack.push(']');
    else if (c === '}' || c === ']') stack.pop();
  }
  if (escape) s = s.slice(0, -1); // backslash final orphelin dans une chaîne coupée
  if (inString) s += '"';

  // Nettoie les fins de propriété/virgule suspendues après la coupure.
  for (let guard = 0; guard < 5; guard++) {
    const before = s;
    s = s.replace(/\s+$/, '').replace(/,\s*$/, '');
    s = s.replace(/,\s*"(?:\\.|[^"\\])*"\s*:\s*$/, '');
    s = s.replace(/\{\s*"(?:\\.|[^"\\])*"\s*:\s*$/, '{');
    if (s === before) break;
  }

  while (stack.length > 0) s += stack.pop();
  // Dernier nettoyage : un objet/tableau vide laissé par la coupure reste valide.
  s = s.replace(/,\s*([}\]])/g, '$1');
  return s;
}

function parseJsonLoose(raw) {
  let cleaned = String(raw || '')
    .replace(/^\uFEFF/, '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  // Tentative 1 : JSON valide tel quel
  try { return JSON.parse(cleaned); } catch {}

  // Certains modèles préfixent par un texte : on isole le premier objet/tableau
  const firstBrace = cleaned.indexOf('{');
  const firstBracket = cleaned.indexOf('[');
  let start = -1;
  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) start = firstBrace;
  else if (firstBracket !== -1) start = firstBracket;

  if (start === -1) throw new Error('Aucun objet JSON trouvé dans la réponse');
  cleaned = cleaned.slice(start);

  // Tentative 2 : extraire entre la première { et la dernière }
  const end = cleaned.lastIndexOf('}');
  if (end > 0) {
    try { return JSON.parse(cleaned.slice(0, end + 1)); } catch {}
  }

  // Tentative 3 : JSON tronqué — refermer les structures ouvertes
  try {
    return JSON.parse(repairTruncatedJson(cleaned));
  } catch (e) {
    throw new Error('Aucun objet JSON trouvé dans la réponse');
  }
}

module.exports = {
  parseJsonLoose,
  repairTruncatedJson
};
