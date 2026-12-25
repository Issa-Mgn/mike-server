const REPORT_SCHEMA = require('../../shared/report-schema.json');

function isType(value, type) {
  if (Array.isArray(type)) return type.some(candidate => isType(value, candidate));
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

function resolveDefinition(schema, ref) {
  const name = ref?.split('/').pop();
  return schema.$defs?.[name] || null;
}

function validateNode(value, schemaNode, root, path, errors) {
  if (schemaNode.$ref) {
    const definition = resolveDefinition(root, schemaNode.$ref);
    if (definition) validateNode(value, definition, root, path, errors);
    return;
  }
  if (!isType(value, schemaNode.type)) {
    errors.push(`${path}: type ${schemaNode.type} attendu`);
    return;
  }
  if (schemaNode.minimum !== undefined && value !== null && value < schemaNode.minimum) errors.push(`${path}: minimum ${schemaNode.minimum}`);
  if (schemaNode.maximum !== undefined && value !== null && value > schemaNode.maximum) errors.push(`${path}: maximum ${schemaNode.maximum}`);
  if (schemaNode.enum && !schemaNode.enum.includes(value)) errors.push(`${path}: valeur non autorisée`);
  for (const key of schemaNode.required || []) {
    if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: champ requis absent`);
  }
  for (const [key, childSchema] of Object.entries(schemaNode.properties || {})) {
    if (Object.hasOwn(value, key)) validateNode(value[key], childSchema, root, `${path}.${key}`, errors);
  }
  if (schemaNode.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schemaNode.properties || {}, key)) errors.push(`${path}.${key}: champ non prévu`);
    }
  }
  if (schemaNode.items && Array.isArray(value)) {
    value.forEach((item, index) => validateNode(item, schemaNode.items, root, `${path}[${index}]`, errors));
  }
}

function validateReport(report) {
  const errors = [];
  validateNode(report, REPORT_SCHEMA, REPORT_SCHEMA, 'report', errors);
  return { valid: errors.length === 0, errors };
}

function reportShapeForPrompt(section = 'report') {
  if (section === 'participant') {
    return JSON.stringify({
      $schema: REPORT_SCHEMA.title,
      type: 'object',
      required: REPORT_SCHEMA.$defs.participant.required,
      properties: REPORT_SCHEMA.$defs.participant.properties,
      $defs: { citation: REPORT_SCHEMA.$defs.citation }
    });
  }
  if (section === 'awards') {
    return JSON.stringify({
      $schema: REPORT_SCHEMA.title,
      type: 'object',
      required: ['awards'],
      properties: { awards: REPORT_SCHEMA.properties.awards },
      $defs: { award: REPORT_SCHEMA.$defs.award }
    });
  }
  if (section === 'narrative') {
    return JSON.stringify({
      $schema: REPORT_SCHEMA.title,
      type: 'object',
      required: ['verdict_global', 'dynamiques_cachees', 'verdict_final'],
      properties: {
        verdict_global: REPORT_SCHEMA.properties.verdict_global,
        dynamiques_cachees: REPORT_SCHEMA.properties.dynamiques_cachees,
        verdict_final: REPORT_SCHEMA.properties.verdict_final
      }
    });
  }
  if (section === 'global') {
    const keys = ['arc_chronologique', 'themes_majeurs', 'patterns_transversaux', 'dynamique_relationnelle', 'sous_entendus', 'contradictions', 'running_gags', 'evolution', 'faits_marquants', 'questions_ouvertes', 'preuves_clefs'];
    return JSON.stringify({
      $schema: REPORT_SCHEMA.title,
      type: 'object',
      properties: Object.fromEntries(keys.map(key => [key, REPORT_SCHEMA.properties[key]])),
      $defs: REPORT_SCHEMA.$defs
    });
  }
  return JSON.stringify({
    $schema: REPORT_SCHEMA.title,
    required: REPORT_SCHEMA.required,
    properties: REPORT_SCHEMA.properties,
    $defs: REPORT_SCHEMA.$defs
  });
}

module.exports = { REPORT_SCHEMA, validateReport, reportShapeForPrompt };
