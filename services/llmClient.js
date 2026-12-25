/**
 * Client LLM multi-fournisseurs / multi-clés.
 *
 * - Charge autant de clés que nécessaire par fournisseur (1..20 par préfixe,
 *   ou listes séparées par des virgules), ex:
 *   GROQ_API_KEY, GROQ_API_KEY_1..9, GROQ_API_KEYS=k1,k2,...
 * - Rotation au niveau de CHAQUE clé (round-robin + prise en compte des
 *   en-têtes x-ratelimit-* de Groq, des 429, des clés mortes 401/403, etc.).
 * - Bascule automatique vers une autre clé puis un autre fournisseur si une
 *   clé est épuisée ou invalide, sans attendre bêtement.
 * - Compatible OpenAI Chat Completions pour Groq, Mistral, Hugging Face,
 *   et fournisseurs optionnels (Cerebras, Gemini, OpenRouter, DeepSeek).
 */

const https = require('https');
const dns = require('dns');
const { countTokens } = require('../utils/tokenCounter');

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, timeout: 120_000 });

if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}

const TRANSIENT_NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'
]);

const PROVIDER_DEFS = {
  groq: {
    label: 'Groq',
    host: 'api.groq.com',
    path: () => '/openai/v1/chat/completions',
    prefixes: ['GROQ'],
    modelEnv: ['GROQ_MODEL', 'LLM_GROQ_MODEL'],
    defaultModel: 'openai/gpt-oss-120b',
    fallbackModels: ['openai/gpt-oss-20b'],
    supportsJsonMode: true
  },
  mistral: {
    label: 'Mistral',
    host: 'api.mistral.ai',
    path: () => '/v1/chat/completions',
    prefixes: ['MISTRAL'],
    modelEnv: ['MISTRAL_MODEL', 'LLM_MISTRAL_MODEL'],
    defaultModel: 'mistral-small-latest',
    fallbackModels: ['mistral-medium-latest', 'mistral-small-latest'],
    supportsJsonMode: true
  },
  huggingface: {
    label: 'HuggingFace',
    host: 'router.huggingface.co',
    path: () => '/v1/chat/completions',
    prefixes: ['HUGGINGFACE', 'HF'],
    modelEnv: ['HUGGINGFACE_MODEL', 'HF_MODEL', 'LLM_HUGGINGFACE_MODEL'],
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    fallbackModels: [],
    supportsJsonMode: false
  },
  cerebras: {
    label: 'Cerebras',
    host: 'api.cerebras.ai',
    path: () => '/v1/chat/completions',
    prefixes: ['CEREBRAS'],
    modelEnv: ['CEREBRAS_MODEL', 'LLM_CEREBRAS_MODEL'],
    defaultModel: 'llama-3.3-70b',
    fallbackModels: ['llama3.1-8b'],
    supportsJsonMode: true
  },
  gemini: {
    label: 'Gemini',
    host: 'generativelanguage.googleapis.com',
    path: () => '/v1beta/openai/chat/completions',
    prefixes: ['GEMINI', 'GOOGLE'],
    modelEnv: ['GEMINI_MODEL', 'LLM_GEMINI_MODEL'],
    defaultModel: 'gemini-2.5-flash',
    fallbackModels: ['gemini-2.5-flash-lite'],
    supportsJsonMode: true
  },
  openrouter: {
    label: 'OpenRouter',
    host: 'openrouter.ai',
    path: () => '/api/v1/chat/completions',
    prefixes: ['OPENROUTER'],
    modelEnv: ['OPENROUTER_MODEL', 'LLM_OPENROUTER_MODEL'],
    defaultModel: 'openrouter/free',
    fallbackModels: [],
    supportsJsonMode: true
  },
  nvidia: {
    label: 'NVIDIA NIM',
    host: 'integrate.api.nvidia.com',
    path: () => '/v1/chat/completions',
    prefixes: ['NVIDIA'],
    modelEnv: ['NVIDIA_MODEL', 'LLM_NVIDIA_MODEL'],
    defaultModel: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    fallbackModels: [],
    supportsJsonMode: false,
    forceNonStreaming: true
  },
  deepseek: {
    label: 'DeepSeek',
    host: 'api.deepseek.com',
    path: () => '/v1/chat/completions',
    prefixes: ['DEEPSEEK'],
    modelEnv: ['DEEPSEEK_MODEL', 'LLM_DEEPSEEK_MODEL'],
    defaultModel: 'deepseek-chat',
    fallbackModels: [],
    supportsJsonMode: true
  }
};

// Hugging Face est essayé en premier lorsqu'une clé HF/HUGGINGFACE est
// configurée. LLM_PROVIDER ou LLM_PROVIDER_ORDER permettent de remplacer cet ordre.
const DEFAULT_PROVIDER_ORDER = ['huggingface', 'groq', 'mistral', 'nvidia', 'openrouter', 'cerebras', 'gemini', 'deepseek'];
const PLACEHOLDER_KEY_REGEX = /your_|placeholder|change_me|ta_cle|example|xxx+|123456/i;

function parseDurationMs(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const str = String(value).trim();
  if (!str) return null;
  // Certains fournisseurs renvoient des millisecondes en nombre
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const n = Number(str);
    // retry-after en secondes s'il est petit, sinon millisecondes
    return n < 1000 ? Math.ceil(n * 1000) : Math.ceil(n);
  }
  let total = 0;
  const matches = str.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi);
  for (const [, num, unit] of matches) {
    const n = Number(num);
    const u = unit.toLowerCase();
    if (u === 'ms') total += n;
    else if (u === 's') total += n * 1000;
    else if (u === 'm') total += n * 60_000;
    else if (u === 'h') total += n * 3_600_000;
  }
  return total > 0 ? Math.ceil(total) : null;
}

function parseRetryAfter(value) {
  if (value === undefined || value === null) return null;
  const str = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(str)) return Math.ceil(Number(str) * 1000);
  return parseDurationMs(str);
}

function splitKeyList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[\s,;]+/)
    .map(k => k.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function loadKeysForProvider(def) {
  const collected = [];
  for (const prefix of def.prefixes) {
    for (const suffix of ['_API_KEY', '_API_KEYS', '_API_KEY_1', '_API_KEY_2', '_API_KEY_3', '_API_KEY_4',
      '_API_KEY_5', '_API_KEY_6', '_API_KEY_7', '_API_KEY_8', '_API_KEY_9', '_API_KEY_10', '_API_KEY_0']) {
      const val = process.env[`${prefix}${suffix}`];
      if (val) collected.push(...splitKeyList(val));
    }
    for (let i = 1; i <= 20; i++) {
      for (const suffix of [`_API_KEY_${i}`, `_KEY_${i}`, `_TOKEN_${i}`]) {
        const val = process.env[`${prefix}${suffix}`];
        if (val) collected.push(...splitKeyList(val));
      }
    }
    for (const suffix of ['_API_KEY', '_API_KEYS', '_KEYS', '_KEY', '_TOKEN']) {
      const val = process.env[`${prefix}${suffix}`];
      if (val) collected.push(...splitKeyList(val));
    }
  }
  const unique = [...new Set(collected)].filter(k => k.length >= 8 && !PLACEHOLDER_KEY_REGEX.test(k));
  return unique;
}

function resolveModels(def) {
  let primary = def.defaultModel;
  for (const envName of def.modelEnv) {
    const val = process.env[envName];
    if (val && val.trim()) { primary = val.trim(); break; }
  }
  const models = [primary, ...(def.fallbackModels || [])];
  return [...new Set(models)];
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class LLMClient {
  constructor() {
    this.providers = {};
    this.keyCursor = {};
    this.providerCursor = 0;
    this.states = new Map(); // provider:model:keyIndex -> état quota
    this.keyInFlight = new Map(); // provider:keyIndex -> nombre d'appels en cours (1 max par clé)
    this.disabledKeys = new Set(); // provider:keyIndex (401/402/403)
    this.disabledModels = new Set(); // provider:model (404/400 modèle cassé)

    let totalKeys = 0;
    const summaryParts = [];

    for (const [name, def] of Object.entries(PROVIDER_DEFS)) {
      const keys = loadKeysForProvider(def);
      if (!keys.length) continue;
      const models = resolveModels(def);
      this.providers[name] = { ...def, name, keys, models, model: models[0] };
      this.keyCursor[name] = 0;
      totalKeys += keys.length;
      summaryParts.push(`${def.label}:${keys.length} clé${keys.length > 1 ? 's' : ''} (${models[0]})`);
    }

    if (totalKeys === 0) {
      throw new Error('Aucune clé API configurée');
    }

    // Ordre de priorité : LLM_PROVIDER d'abord, puis LLM_PROVIDER_ORDER, puis le reste
    const preferred = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
    const orderEnv = splitKeyList(process.env.LLM_PROVIDER_ORDER || '').map(s => s.toLowerCase());
    const order = [];
    if (preferred && this.providers[preferred]) order.push(preferred);
    for (const name of orderEnv) {
      if (this.providers[name] && !order.includes(name)) order.push(name);
    }
    for (const name of DEFAULT_PROVIDER_ORDER) {
      if (this.providers[name] && !order.includes(name)) order.push(name);
    }
    this.providerOrder = order;

    console.log(`🧠 Pool IA : ${totalKeys} clés actives sur ${Object.keys(this.providers).length} fournisseur(s) — ${summaryParts.join(' | ')}`);
    if (totalKeys < 9) {
      console.log(`   ℹ️  ${totalKeys} clé(s) détectée(s). Ajoutez d'autres clés (GROQ_API_KEY_1..N, MISTRAL_API_KEY_1..N, etc.) pour une marge confortable.`);
    }
  }

  getPoolSummary() {
    const providers = {};
    let totalKeys = 0;
    for (const name of this.providerOrder) {
      const p = this.providers[name];
      const disabledCount = p.keys.filter((_, idx) => this.disabledKeys.has(`${name}:${idx}`)).length;
      let successes = 0;
      let failures = 0;
      for (const [stateKey, state] of this.states) {
        if (!stateKey.startsWith(`${name}:`)) continue;
        successes += state.successes;
        failures += state.failures;
      }
      providers[name] = {
        model: p.model,
        models: p.models.slice(),
        keys: p.keys.length,
        activeKeys: p.keys.length - disabledCount,
        successes,
        failures
      };
      totalKeys += p.keys.length;
    }
    return { totalKeys, providerCount: Object.keys(providers).length, order: [...this.providerOrder], providers };
  }

  _stateKey(providerName, model, keyIndex) {
    return `${providerName}:${model}:${keyIndex}`;
  }

  _getState(providerName, model, keyIndex) {
    const key = this._stateKey(providerName, model, keyIndex);
    if (!this.states.has(key)) {
      this.states.set(key, {
        inFlight: 0,
        cooldownUntil: 0,
        remainingTokens: null,
        remainingRequests: null,
        resetAt: 0,
        failures: 0,
        successes: 0,
        lastUsed: 0
      });
    }
    return this.states.get(key);
  }

  _baseProviderNames(options = {}) {
    if (Array.isArray(options.providers) && options.providers.length) {
      const filtered = options.providers.filter(name => this.providers[name]);
      if (filtered.length) return filtered;
    }
    return this.providerOrder;
  }

  _providerNamesForRequest(options = {}) {
    const names = this._baseProviderNames(options);
    if (names.length <= 1 || process.env.LLM_LOAD_BALANCE === 'false') return names;
    const start = this.providerCursor % names.length;
    return [...names.slice(start), ...names.slice(0, start)];
  }

  _advanceProviderCursor(providerName, options = {}) {
    const names = this._baseProviderNames(options);
    if (!names.length) return;
    const idx = names.indexOf(providerName);
    this.providerCursor = idx === -1 ? (this.providerCursor + 1) % names.length : (idx + 1) % names.length;
  }

  _orderedCandidates(options = {}) {
    const providerNames = this._providerNamesForRequest(options);
    const candidates = [];
    for (const providerName of providerNames) {
      const provider = this.providers[providerName];
      if (!provider) continue;
      const keyCount = provider.keys.length;
      const start = this.keyCursor[providerName] || 0;
      // Modèle principal d'abord (toutes les clés en rotation), puis modèles de secours
      for (const model of provider.models) {
        for (let k = 0; k < keyCount; k++) {
          const keyIndex = (start + k) % keyCount;
          candidates.push({
            providerName,
            provider,
            model,
            keyIndex,
            apiKey: provider.keys[keyIndex]
          });
        }
      }
    }
    return candidates;
  }

  _hasActiveCandidate(options = {}, excludedProviders = null) {
    for (const c of this._orderedCandidates(options)) {
      if (excludedProviders && excludedProviders.has(c.providerName)) continue;
      if (this.disabledKeys.has(`${c.providerName}:${c.keyIndex}`)) continue;
      if (this.disabledModels.has(`${c.providerName}:${c.model}`)) continue;
      return true;
    }
    return false;
  }

  _tryAcquire(candidate, estimatedTokens) {
    const { providerName, model, keyIndex } = candidate;
    if (this.disabledKeys.has(`${providerName}:${keyIndex}`)) return null;
    if (this.disabledModels.has(`${providerName}:${model}`)) return null;

    const state = this._getState(providerName, model, keyIndex);
    const now = Date.now();

    // Reset des fenêtres expirées
    if (state.resetAt && now >= state.resetAt) {
      state.remainingTokens = null;
      state.remainingRequests = null;
      state.resetAt = 0;
    }
    if (state.cooldownUntil && now >= state.cooldownUntil) {
      state.cooldownUntil = 0;
    }
    // Une seule requête en cours par clé API, tous modèles confondus
    const keyId = `${providerName}:${keyIndex}`;
    if ((this.keyInFlight.get(keyId) || 0) >= 1) return null;
    if (state.cooldownUntil > now) return null;
    if (state.remainingTokens !== null && state.resetAt > now && state.remainingTokens < estimatedTokens + 100) {
      return null;
    }
    if (state.remainingRequests !== null && state.resetAt > now && state.remainingRequests <= 0) {
      return null;
    }

    state.inFlight++;
    this.keyInFlight.set(keyId, (this.keyInFlight.get(keyId) || 0) + 1);
    state.lastUsed = now;
    return state;
  }

  _releaseCandidate(candidate, state, { headers = null, error = null } = {}) {
    if (candidate) {
      const keyId = `${candidate.providerName}:${candidate.keyIndex}`;
      const current = this.keyInFlight.get(keyId) || 0;
      if (current <= 1) this.keyInFlight.delete(keyId);
      else this.keyInFlight.set(keyId, current - 1);
    }
    if (state) {
      state.inFlight = Math.max(0, state.inFlight - 1);
      if (headers) this._updateQuota(state, headers);
      if (error) {
        state.failures++;
        if (error.statusCode === 429 || error.quotaExhausted) {
          const retryMs = error.retryAfterMs || parseDurationMs(error.headers?.['x-ratelimit-reset-tokens']) ||
            parseDurationMs(error.headers?.['x-ratelimit-reset-requests']) || 10_000;
          const waitMs = Math.min(Math.max(retryMs, 1500), 120_000);
          state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + waitMs);
          state.remainingTokens = 0;
          state.resetAt = Math.max(state.resetAt, Date.now() + waitMs);
        } else if (error.code === 'ETIMEDOUT' || /Timeout fournisseur/i.test(error.message || '')) {
          // Ne pas retenter une clé qui vient de time out : on la met au repos
          // et les autres fournisseurs prennent le relais immédiatement.
          state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 45_000);
        } else if (TRANSIENT_NETWORK_CODES.has(error.code)) {
          state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 15_000);
        }
      } else {
        state.successes++;
      }
    }
    if (candidate) {
      this.keyCursor[candidate.providerName] = (candidate.keyIndex + 1) % candidate.provider.keys.length;
    }
  }

  _updateQuota(state, headers) {
    const remTokens = headers['x-ratelimit-remaining-tokens'];
    const remReq = headers['x-ratelimit-remaining-requests'];
    const resetTokens = parseDurationMs(headers['x-ratelimit-reset-tokens']);
    const resetReq = parseDurationMs(headers['x-ratelimit-reset-requests']);
    const nTokens = remTokens !== undefined ? Number(remTokens) : NaN;
    const nReq = remReq !== undefined ? Number(remReq) : NaN;

    if (Number.isFinite(nTokens)) state.remainingTokens = nTokens;
    if (Number.isFinite(nReq)) state.remainingRequests = nReq;
    const resets = [resetTokens, resetReq].filter(v => Number.isFinite(v) && v > 0);
    if (resets.length) {
      state.resetAt = Date.now() + Math.min(...resets);
    }
  }

  _earliestAvailabilityMs(options = {}) {
    const now = Date.now();
    let earliest = Infinity;
    for (const c of this._orderedCandidates(options)) {
      if (this.disabledKeys.has(`${c.providerName}:${c.keyIndex}`)) continue;
      if (this.disabledModels.has(`${c.providerName}:${c.model}`)) continue;
      if ((this.keyInFlight.get(`${c.providerName}:${c.keyIndex}`) || 0) > 0) {
        earliest = Math.min(earliest, 250);
        continue;
      }
      const st = this._getState(c.providerName, c.model, c.keyIndex);
      const deadlines = [st.cooldownUntil, st.resetAt].filter(t => t > now);
      if (deadlines.length) earliest = Math.min(earliest, ...deadlines.map(t => t - now));
      else earliest = 0;
    }
    if (!Number.isFinite(earliest)) return 1000;
    return Math.min(Math.max(earliest, 200), 15_000);
  }

  /**
   * Appel unifié avec rotation multi-clés / multi-fournisseurs.
   */
  async chat(systemPrompt, userMessage, options = {}) {
    const baseMessages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage }
    ];
    const maxTokens = options.maxTokens || 1600;
    const estimatedTokens = countTokens(systemPrompt) + countTokens(userMessage) + maxTokens + 120;

    // Éviter qu'une analyse reste bloquée plusieurs minutes sur chaque appel
    // quand les quotas du fournisseur sont épuisés. Une autre clé/fournisseur
    // est essayé pendant cette fenêtre, puis le pipeline peut continuer.
    const maxRounds = options.maxRounds || 40;
    const maxTotalWaitMs = options.maxWaitMs || Number(process.env.LLM_MAX_WAIT_MS) || 60_000;
    const startedAt = Date.now();
    let lastError = null;
    let round = 0;
    let firstAttemptedProvider = null;
    const permanentlyBlockedProviders = new Set();

    while (round < maxRounds && Date.now() - startedAt < maxTotalWaitMs) {
      if (!this._hasActiveCandidate(options, permanentlyBlockedProviders)) break;
      const candidates = this._orderedCandidates(options);
      let attemptedThisRound = 0;
      const blockedThisRound = new Set();
      const quotaKeysThisRound = new Set();

      for (const candidate of candidates) {
        if (Date.now() - startedAt >= maxTotalWaitMs) break;
        const candidateKeyId = `${candidate.providerName}:${candidate.keyIndex}`;
        if (permanentlyBlockedProviders.has(candidate.providerName) || blockedThisRound.has(candidate.providerName) || quotaKeysThisRound.has(candidateKeyId)) continue;

        let result = null;
        let candidateError = null;

        // 3 tentatives locales pour erreurs réseau / 5xx transitoires
        for (let attempt = 0; attempt < 3; attempt++) {
          const state = this._tryAcquire(candidate, estimatedTokens);
          if (!state) {
            result = { noSlot: true };
            break;
          }
          attemptedThisRound++;
          if (!firstAttemptedProvider) firstAttemptedProvider = candidate.providerName;
          try {
            const content = await this._requestOnce(candidate, baseMessages, options);
            this._releaseCandidate(candidate, state, { headers: content.headers });
            this._advanceProviderCursor(candidate.providerName, options);
            if (firstAttemptedProvider && candidate.providerName !== firstAttemptedProvider) {
              console.info(`   🔁 Repli utilisé : ${candidate.provider.label} (${candidate.model})`);
            }
            return content.text;
          } catch (error) {
            this._releaseCandidate(candidate, state, { headers: error.headers, error });
            candidateError = error;

            const isTimeout = error.code === 'ETIMEDOUT' || /Timeout fournisseur/i.test(error.message || '');
            const transientNetwork = TRANSIENT_NETWORK_CODES.has(error.code) && !isTimeout;
            const transientServer = error.statusCode >= 500 && error.statusCode < 600;

            if ((transientNetwork || transientServer) && attempt < 2) {
              await sleep(500 * (attempt + 1));
              continue;
            }
            break;
          }
        }

        if (result && result.noSlot) {
          continue;
        }

        if (candidateError) {
          const error = candidateError;
          lastError = error;

          // JSON strict refusé → retry sans response_format
          const jsonValidationFailed = error.type === 'json_validate_failed' ||
            error.code === 'json_validate_failed' ||
            /json_validate_failed|Failed to validate JSON|response_format/i.test(error.message || '');
          if (options.jsonMode && !options._jsonFallback && jsonValidationFailed) {
            console.warn(`   ↪️  JSON strict refusé (${candidate.providerName}), retry en mode JSON assoupli...`);
            return await this.chat(systemPrompt, userMessage, { ...options, jsonMode: false, _jsonFallback: true });
          }

          const code = String(error.code || '').toLowerCase();
          const msg = String(error.message || '');

          const tierOrModelRestriction = error.statusCode === 403 &&
            /tier_not_allowed|model.*(not available|not allowed)|not allowed in your subscription|model_not_found/i.test(`${msg} ${code} ${error.type || ''}`);

          if (tierOrModelRestriction) {
            this.disabledModels.add(`${candidate.providerName}:${candidate.model}`);
            console.warn(`   🚫 ${candidate.provider.label} modèle ${candidate.model}: indisponible pour ce compte (HTTP 403) → modèle suivant`);
          } else if (error.statusCode === 401 || error.statusCode === 402 || error.statusCode === 403) {
            this.disabledKeys.add(`${candidate.providerName}:${candidate.keyIndex}`);
            console.warn(`   🚫 ${candidate.provider.label} clé ${candidate.keyIndex + 1}: non autorisée/épuisée (HTTP ${error.statusCode}) → clé désactivée`);
          } else if (error.statusCode === 429 || error.quotaExhausted) {
            quotaKeysThisRound.add(candidateKeyId);
            console.warn(`   ⏳ ${candidate.provider.label} clé ${candidate.keyIndex + 1}/${candidate.provider.keys.length} épuisée (HTTP 429) → clé suivante`);
          } else if (error.statusCode === 404 || /model.*(not found|decommissioned|does not exist)|invalid model/i.test(msg + ' ' + code)) {
            this.disabledModels.add(`${candidate.providerName}:${candidate.model}`);
            console.warn(`   🚫 ${candidate.provider.label} modèle ${candidate.model} introuvable → modèle désactivé`);
          } else if (error.statusCode === 413 || (error.statusCode === 400 && /context_length|context length|too large|maximum context|tokens.*exceed/i.test(msg + ' ' + code))) {
            // Requête trop volumineuse pour ce modèle : inutile d'insister sur les autres clés
            this.disabledModels.add(`${candidate.providerName}:${candidate.model}`);
            console.warn(`   ⚠️  ${candidate.provider.label} ${candidate.model}: requête trop volumineuse (HTTP ${error.statusCode}) → modèle suivant`);
          } else if (error.statusCode === 400) {
            // Erreur de payload propre au fournisseur pour cette requête : ne pas
            // désactiver définitivement le modèle, mais ne pas brûler toutes les clés.
            if (/reasoning_effort/i.test(msg)) {
              candidate.provider.supportsReasoningEffort = false;
              blockedThisRound.add(candidate.providerName);
              console.warn(`   ⚠️  ${candidate.provider.label}: reasoning_effort refusé → retry sans ce paramètre`);
            } else {
              permanentlyBlockedProviders.add(candidate.providerName);
              console.warn(`   ⚠️  ${candidate.provider.label} ${candidate.model}: requête refusée (HTTP 400) → bascule fournisseur`);
            }
          } else if (TRANSIENT_NETWORK_CODES.has(error.code)) {
            console.warn(`   ⚠️  ${candidate.provider.label} clé ${candidate.keyIndex + 1}: réseau ${error.code} → clé suivante`);
          } else {
            console.warn(`   ⚠️  ${candidate.provider.label} clé ${candidate.keyIndex + 1}: ${msg.slice(0, 140)} → clé suivante`);
          }
        }
      }

      // Toutes les clés sont occupées/en refroidissement/épuisées : attendre
      // qu'une clé redevienne disponible (ou que le quota se réinitialise).
      const waitMs = this._earliestAvailabilityMs(options);
      if (round < maxRounds - 1) {
        const wait = attemptedThisRound > 0
          ? Math.min(Math.max(waitMs, 400), 5000)
          : Math.min(Math.max(waitMs, 300), 15_000);
        if (wait > 0) await sleep(wait);
      }
      round++;
    }

    const hasActive = this._hasActiveCandidate(options);
    const detail = lastError
      ? (lastError.statusCode ? `HTTP ${lastError.statusCode}` : (lastError.code || 'réseau'))
      : 'clés occupées ou quota temporairement épuisé';
    const wrapped = hasActive
      ? new Error(`Quota ou saturation temporaire des fournisseurs IA (${detail}).`)
      : new Error(`Toutes les clés ou modèles IA sont indisponibles (${detail}). Vérifiez vos clés API et vos modèles.`);
    wrapped.statusCode = lastError?.statusCode;
    wrapped.retryAfterMs = lastError?.retryAfterMs;
    wrapped.fatal = !hasActive;
    throw wrapped;
  }

  async _requestOnce(candidate, messages, options = {}) {
    const { provider, providerName, model, apiKey } = candidate;
    const timeoutMs = options.timeoutMs || Number(process.env.LLM_TIMEOUT_MS) || 45_000;
    const useJsonMode = Boolean(options.jsonMode) && provider.supportsJsonMode && !options._jsonFallback;

    const payload = {
      model,
      messages,
      temperature: options.temperature ?? 0.5,
      max_tokens: options.maxTokens || 1600
    };
    if (provider.forceNonStreaming) payload.stream = false;

    if (useJsonMode) {
      payload.response_format = { type: 'json_object' };
      const hasJsonWord = messages.some(m => /\bjson\b/i.test(m.content || ''));
      if (!hasJsonWord) {
        payload.messages = [
          ...messages,
          { role: 'system', content: 'Réponds uniquement avec un objet JSON valide.' }
        ];
      }
    }

    // GPT-OSS : limiter le raisonnement pour préserver le budget de tokens de sortie
    if (providerName === 'groq' && /gpt-oss/i.test(model) && provider.supportsReasoningEffort !== false) {
      payload.reasoning_effort = process.env.GROQ_REASONING_EFFORT || 'low';
    }

    const body = JSON.stringify(payload);
    const path = provider.path(model);

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const succeed = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const req = https.request({
        hostname: provider.host,
        path,
        method: 'POST',
        family: 4,
        agent: httpsAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Authorization': `Bearer ${apiKey}`
        }
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(data);
              const text = parsed.choices?.[0]?.message?.content ?? '';
              succeed({ text, headers: res.headers });
            } catch {
              fail(new Error('Réponse JSON invalide du fournisseur'));
            }
          } else {
            const error = new Error(`Erreur API ${res.statusCode}: ${data.slice(0, 600)}`);
            error.statusCode = res.statusCode;
            error.headers = res.headers;
            const retryAfter = res.headers['retry-after'];
            if (retryAfter !== undefined) {
              const retryMs = parseRetryAfter(retryAfter);
              if (retryMs) error.retryAfterMs = retryMs;
            }
            if (!error.retryAfterMs) {
              const resetTokens = parseDurationMs(res.headers['x-ratelimit-reset-tokens']);
              const resetReq = parseDurationMs(res.headers['x-ratelimit-reset-requests']);
              const resets = [resetTokens, resetReq].filter(Boolean);
              if (resets.length) error.retryAfterMs = Math.min(...resets);
            }
            if (res.statusCode === 429) error.quotaExhausted = true;
            try {
              const details = JSON.parse(data);
              const apiError = details.error || details;
              if (apiError.code) error.code = apiError.code;
              if (apiError.type) error.type = apiError.type;
              if (apiError.message) error.apiMessage = apiError.message;
            } catch {
              // corps non JSON : conserver tel quel
            }
            fail(error);
          }
        });
        res.on('error', fail);
      });

      req.setTimeout(timeoutMs, () => {
        const err = new Error(`Timeout fournisseur après ${Math.round(timeoutMs / 1000)}s`);
        err.code = 'ETIMEDOUT';
        req.destroy(err);
      });
      req.on('error', fail);
      req.write(body);
      req.end();
    });
  }
}

/**
 * Résumé du pool de clés configuré (sans instancier de client ni logger).
 */
LLMClient.describeEnvPool = function describeEnvPool() {
  const providers = {};
  let totalKeys = 0;
  for (const [name, def] of Object.entries(PROVIDER_DEFS)) {
    const keys = loadKeysForProvider(def);
    if (!keys.length) continue;
    const models = resolveModels(def);
    providers[name] = { keys: keys.length, model: models[0], models };
    totalKeys += keys.length;
  }
  return { totalKeys, providerCount: Object.keys(providers).length, providers };
};

// Utilitaires exposés pour les tests/scripts
LLMClient.parseDurationMs = parseDurationMs;
LLMClient.PROVIDER_DEFS = PROVIDER_DEFS;

module.exports = LLMClient;
