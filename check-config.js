/**
 * Script de vérification de la configuration
 * Lance-le avant de démarrer le serveur : node check-config.js
 */

require('dotenv').config({ quiet: true });

const fs = require('fs');
const LLMClient = require('./services/llmClient');

console.log('\n🔍 Vérification de la configuration Mike...\n');

const errors = [];
const warnings = [];

const pool = LLMClient.describeEnvPool();
const preferred = (process.env.LLM_PROVIDER || 'groq').trim().toLowerCase();
console.log(`✓ Provider préféré (LLM_PROVIDER): ${preferred}`);
if (!pool.providers[preferred]) {
  warnings.push(`LLM_PROVIDER="${preferred}" n'a aucune clé configurée ; le pool utilisera les autres fournisseurs disponibles.`);
}

if (pool.totalKeys === 0) {
  errors.push(
    'Aucune clé API valide détectée. Configurez au moins une clé parmi : ' +
    'GROQ_API_KEY, MISTRAL_API_KEY, HF_TOKEN/HUGGINGFACE_API_KEY, OPENROUTER_API_KEY, NVIDIA_API_KEY, CEREBRAS_API_KEY, GEMINI_API_KEY, DEEPSEEK_API_KEY.'
  );
} else {
  console.log(`✓ Pool IA : ${pool.totalKeys} clé(s) sur ${pool.providerCount} fournisseur(s)`);
  for (const [name, info] of Object.entries(pool.providers)) {
    console.log(`   • ${name}: ${info.keys} clé(s) — modèle ${info.model}`);
  }
  if (pool.totalKeys < 9) {
    warnings.push(
      `${pool.totalKeys} clé(s) détectée(s). Pour une conversation longue, configurez au moins 9 clés ` +
      '(ex: GROQ_API_KEY_1..GROQ_API_KEY_9 ou GROQ_API_KEYS=clé1,clé2,...) afin de répartir la charge et d\'éviter les limites de débit.'
    );
  }
}

const port = process.env.PORT || 3001;
console.log(`✓ Port serveur : ${port}`);
console.log(`✓ Taille des tranches : ${Number(process.env.MAP_CHUNK_TOKENS) || 3400} tokens`);
console.log(`✓ Concurrence MAP : ${process.env.MAP_CONCURRENCY || '2 (défaut prudent)'}`);

if (!fs.existsSync('uploads')) {
  warnings.push('Dossier "uploads" absent (sera créé automatiquement au premier upload)');
}

console.log('\n' + '='.repeat(50) + '\n');

if (warnings.length > 0) {
  console.log('⚠️  AVERTISSEMENTS:\n');
  warnings.forEach(warning => console.log(`  • ${warning}`));
  console.log('\n');
}

if (errors.length > 0) {
  console.log('❌ ERREURS:\n');
  errors.forEach(error => console.log(`  • ${error}`));
  console.log('\n');
  process.exit(1);
}

console.log('✅ Configuration valide ! Vous pouvez lancer le serveur avec "npm run dev"\n');
process.exit(0);
