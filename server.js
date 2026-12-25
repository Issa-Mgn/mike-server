require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const AdmZip = require('adm-zip');
const fs = require('fs');
const path = require('path');

const { parseWhatsAppExport, extractStats } = require('./utils/whatsappParser');
const LLMClient = require('./services/llmClient');
const { runAnalysisPipeline } = require('./services/analysisPipeline');
const { applyParticipantAliases } = require('./utils/participantAliases');

// Client IA partagé entre toutes les requêtes : conserve la mémoire des clés
// désactivées (402/401), des modèles indisponibles et des cooldowns de quota
// au lieu de tout redécouvrir à chaque analyse.
let sharedLLMClient = null;
function getSharedLLMClient() {
  if (!sharedLLMClient) sharedLLMClient = new LLMClient();
  return sharedLLMClient;
}

const app = express();
const PORT = process.env.PORT || 3001;
const uploadsDir = path.join(__dirname, 'uploads');

// Render (et la plupart des hébergeurs) place l'app derrière un reverse proxy.
// trust proxy = 1 permet d'utiliser req.ip de façon fiable (X-Forwarded-For
// non falsifiable par le client pour le dernier hop).
app.set('trust proxy', 1);

fs.mkdirSync(uploadsDir, { recursive: true });

// Configuration pour gérer de multiples requêtes concurrentes
app.use(cors({
  origin: true,
  credentials: true,
  maxAge: 86400
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Augmenter les limites de connexions simultanées
require('http').globalAgent.maxSockets = 100;
require('https').globalAgent.maxSockets = 100;

// Configuration upload avec mémoire tampon pour éviter les crashes
const upload = multer({
  dest: uploadsDir,
  limits: {
    fileSize: 50 * 1024 * 1024, // 50 MB max
    files: 1 // Un seul fichier à la fois
  },
  fileFilter: (req, file, cb) => {
    console.log('🔍 Vérification fichier:', {
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size
    });

    const lowerName = String(file.originalname || '').toLowerCase();
    if (file.mimetype === 'application/zip' ||
        file.mimetype === 'application/x-zip-compressed' ||
        file.mimetype === 'text/plain' ||
        lowerName.endsWith('.zip') ||
        lowerName.endsWith('.txt')) {
      cb(null, true);
    } else {
      cb(new Error('Seuls les fichiers .zip ou .txt sont acceptés'));
    }
  }
});

/**
 * Extrait le contenu texte d'un export WhatsApp.
 * Accepte un .zip contenant un .txt ou directement un fichier .txt.
 */
function extractConversationText(filePath, originalname = '') {
  const lowerName = String(originalname || '').toLowerCase();

  if (lowerName.endsWith('.txt')) {
    return fs.readFileSync(filePath, 'utf8');
  }

  const zip = new AdmZip(filePath);
  const zipEntries = zip.getEntries();
  const txtEntry = zipEntries.find(entry =>
    entry.entryName.toLowerCase().endsWith('.txt') && !entry.isDirectory
  );

  if (!txtEntry) {
    const err = new Error('Aucun fichier .txt trouvé dans le .zip.');
    err.code = 'NO_TXT';
    throw err;
  }

  return txtEntry.getData().toString('utf8');
}

// Queue pour gérer les requêtes concurrentes
const analysisQueue = [];
let activeAnalysis = 0;
const MAX_CONCURRENT_ANALYSIS = Number(process.env.MAX_CONCURRENT_ANALYSIS) || 6;

// Stockage temporaire des résultats d'analyse (en mémoire)
// Format: { analysisId: { status: 'pending'|'processing'|'completed'|'error', result: data, progress, timestamp: Date } }
// Les résultats terminés sont conservés assez longtemps pour qu'un utilisateur
// ayant fermé son navigateur pendant l'analyse puisse récupérer son rapport.
const analysisResults = new Map();
const ANALYSIS_RESULT_TTL_HOURS = Math.max(1, Number(process.env.ANALYSIS_RESULT_TTL_HOURS) || 24);
const ANALYSIS_RESULT_TTL_MS = ANALYSIS_RESULT_TTL_HOURS * 60 * 60 * 1000;
const ANALYSIS_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

// Tracking des IPs pour limite quotidienne (2 analyses / 24h / IP par défaut)
// Format: { ip: { analyses: [{timestamp, resetAt, analysisId}], count: number } }
const ipTracking = new Map();

const MAX_ANALYSES_PER_DAY = Math.max(
  1,
  Math.floor(Number(process.env.MAX_ANALYSES_PER_DAY) || 2)
);
const IP_QUOTA_FILE = process.env.QUOTA_STORAGE_FILE
  || path.join(__dirname, 'data', 'ip-quota.json');

// Persistance du quota sur disque : survit aux redémarrages du processus
// (sur un hébergement à disque éphémère comme Render free, un redéploiement
// réinitialise le fichier, mais pas un simple restart/crash).
function loadIpTracking() {
  try {
    if (!fs.existsSync(IP_QUOTA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(IP_QUOTA_FILE, 'utf8'));
    const now = Date.now();
    for (const [ip, data] of Object.entries(raw || {})) {
      const analyses = Array.isArray(data?.analyses)
        ? data.analyses.filter((a) => a && typeof a.resetAt === 'number' && now < a.resetAt)
        : [];
      if (analyses.length > 0) {
        ipTracking.set(ip, { analyses, count: analyses.length });
      }
    }
    console.log(`💾 Quota IA chargé depuis le disque : ${ipTracking.size} IP(s)`);
  } catch (err) {
    console.warn('⚠️ Impossible de charger le quota IA:', err.message);
  }
}

function saveIpTracking() {
  try {
    fs.mkdirSync(path.dirname(IP_QUOTA_FILE), { recursive: true });
    const tmpFile = `${IP_QUOTA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(Object.fromEntries(ipTracking)), 'utf8');
    fs.renameSync(tmpFile, IP_QUOTA_FILE);
  } catch (err) {
    console.warn('⚠️ Impossible de sauvegarder le quota IA:', err.message);
  }
}

console.log(`📊 Limite quotidienne configurée : ${MAX_ANALYSES_PER_DAY} analyse(s) / 24h / IP`);
loadIpTracking();

// Nettoyer les anciens résultats régulièrement (jamais ceux encore en cours)
setInterval(() => {
  const now = Date.now();
  for (const [id, data] of analysisResults.entries()) {
    if (data.status === 'pending' || data.status === 'processing') continue;
    const lastActivity = data.timestamp || data.createdAt || 0;
    if (now - lastActivity > ANALYSIS_RESULT_TTL_MS) {
      analysisResults.delete(id);
      console.log(`🧹 Nettoyage résultat expiré: ${id}`);
    }
  }
}, ANALYSIS_CLEANUP_INTERVAL_MS);

// Nettoyer les IPs expirées toutes les heures
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [ip, data] of ipTracking.entries()) {
    const before = data.analyses.length;
    data.analyses = data.analyses.filter(analysis => now < analysis.resetAt);
    data.count = data.analyses.length;

    if (data.analyses.length !== before) changed = true;

    if (data.analyses.length === 0) {
      ipTracking.delete(ip);
      changed = true;
      console.log(`🧹 Reset limite IP: ${ip}`);
    }
  }
  if (changed) saveIpTracking();
}, 60 * 60 * 1000);

/**
 * Obtenir l'IP du client (fiable derrière le proxy Render)
 */
function getClientIp(req) {
  const raw = req.ip ||
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

/**
 * Vérifier si l'IP peut faire une analyse
 */
function canAnalyze(ip) {
  const now = Date.now();
  const tracking = ipTracking.get(ip);

  if (!tracking) {
    return {
      allowed: true,
      remainingTime: 0,
      remainingAnalyses: MAX_ANALYSES_PER_DAY,
      usedAnalyses: 0
    };
  }

  const activeAnalyses = tracking.analyses.filter(analysis => now < analysis.resetAt);
  tracking.analyses = activeAnalyses;
  tracking.count = activeAnalyses.length;

  if (activeAnalyses.length >= MAX_ANALYSES_PER_DAY) {
    const oldestAnalysis = [...activeAnalyses].sort((a, b) => a.timestamp - b.timestamp)[0];
    const remainingTime = oldestAnalysis.resetAt - now;
    return {
      allowed: false,
      remainingTime,
      remainingAnalyses: 0,
      usedAnalyses: activeAnalyses.length,
      nextResetAt: oldestAnalysis.resetAt
    };
  }

  return {
    allowed: true,
    remainingTime: 0,
    remainingAnalyses: MAX_ANALYSES_PER_DAY - activeAnalyses.length,
    usedAnalyses: activeAnalyses.length
  };
}

/**
 * Enregistrer une analyse pour une IP
 */
function recordAnalysis(ip, analysisId = null) {
  const now = Date.now();
  const resetAt = now + (24 * 60 * 60 * 1000);
  const tracking = ipTracking.get(ip) || { analyses: [], count: 0 };

  tracking.analyses.push({ timestamp: now, resetAt, analysisId });
  tracking.count = tracking.analyses.length;
  ipTracking.set(ip, tracking);
  saveIpTracking();

  console.log(`📊 Analyse ${tracking.count}/${MAX_ANALYSES_PER_DAY} enregistrée pour IP: ${ip}, expire à ${new Date(resetAt).toISOString()}`);
}

function refundAnalysisQuota(ip, analysisId) {
  const tracking = ipTracking.get(ip);
  if (!tracking) return;
  tracking.analyses = tracking.analyses.filter(a => a.analysisId !== analysisId);
  tracking.count = tracking.analyses.length;
  if (tracking.analyses.length === 0) ipTracking.delete(ip);
  saveIpTracking();
}

async function processAnalysisQueue() {
  while (analysisQueue.length > 0 && activeAnalysis < MAX_CONCURRENT_ANALYSIS) {
    const task = analysisQueue.shift();
    activeAnalysis++;

    task.process()
      .finally(() => {
        activeAnalysis--;
        processAnalysisQueue();
      });
  }
}

/**
 * Health check - Route légère pour UptimeRobot
 */
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    provider: process.env.LLM_PROVIDER || 'groq',
    pool: LLMClient.describeEnvPool ? LLMClient.describeEnvPool() : undefined,
    activeAnalysis: activeAnalysis,
    queueLength: analysisQueue.length
  });
});

app.get('/ping', (req, res) => {
  res.send('pong');
});

/**
 * Vérifier si l'utilisateur peut faire une analyse (limite quotidienne)
 */
app.get('/api/can-analyze', (req, res) => {
  const ip = getClientIp(req);
  const { allowed, remainingTime, remainingAnalyses, usedAnalyses, nextResetAt } = canAnalyze(ip);

  res.json({
    allowed,
    remainingTime,
    remainingAnalyses,
    usedAnalyses,
    maxAnalysesPerDay: MAX_ANALYSES_PER_DAY,
    nextResetAt,
    ip: process.env.NODE_ENV === 'development' ? ip : undefined
  });
});

/**
 * Endpoint pour parser le fichier et obtenir les stats SANS analyser
 */
app.post('/api/parse', upload.single('conversation'), async (req, res) => {
  let tempFilePath = null;

  try {
    console.log('📥 Parse request received');

    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier uploadé' });
    }

    tempFilePath = req.file.path;
    const originalName = req.file.originalname || '';

    // 1. Extraire le .txt (depuis un .zip ou directement un .txt)
    let txtContent;
    try {
      txtContent = extractConversationText(tempFilePath, originalName);
    } catch (extractError) {
      if (extractError.code === 'NO_TXT') {
        return res.status(400).json({
          error: 'Aucun fichier .txt trouvé dans le .zip.',
          message: 'Aucun fichier .txt trouvé dans le .zip.'
        });
      }
      throw extractError;
    }

    // 2. Parser le contenu WhatsApp
    const messages = parseWhatsAppExport(txtContent);

    if (messages.length === 0) {
      return res.status(400).json({
        error: 'Aucun message valide détecté.',
        message: 'Aucun message valide détecté. Vérifie que le fichier est bien un export WhatsApp.'
      });
    }

    // 3. Extraire les stats
    const stats = extractStats(messages);
    console.log(`📊 Stats extraites : ${stats.totalMessages} messages, ${stats.participantCount} participants`);

    // 4. Retourner uniquement les stats
    res.json({
      success: true,
      stats: {
        totalMessages: stats.totalMessages,
        participantCount: stats.participantCount,
        participants: stats.participants,
        participantStats: stats.participantStats,
        dateRange: stats.dateRange,
        durationMonths: stats.durationMonths
      }
    });

  } catch (error) {
    console.error('❌ Erreur parse:', error.message);
    res.status(500).json({
      error: 'Erreur lors du parsing',
      message: /zip|archive/i.test(error.message)
        ? 'Impossible de lire le fichier. Vérifie qu\'il s\'agit bien d\'un export WhatsApp (.zip ou .txt).'
        : error.message
    });

  } finally {
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try {
        fs.unlinkSync(tempFilePath);
      } catch (cleanupError) {
        console.warn('⚠️ Erreur nettoyage fichier:', cleanupError.message);
      }
    }
  }
});

/**
 * Vérifier le statut d'une analyse (avec progression détaillée)
 */
app.get('/api/analysis/:analysisId/status', (req, res) => {
  const { analysisId } = req.params;
  const analysis = analysisResults.get(analysisId);

  if (!analysis) {
    return res.status(404).json({
      status: 'not_found',
      message: 'Analyse introuvable ou expirée'
    });
  }

  res.json({
    status: analysis.status,
    hasResult: analysis.status === 'completed',
    progress: analysis.progress || null,
    error: analysis.status === 'error'
      ? (analysis.result?.message || analysis.result?.error || 'Impossible de traiter la conversation')
      : undefined
  });
});

/**
 * Récupérer les résultats d'une analyse terminée
 */
app.get('/api/analysis/:analysisId/result', (req, res) => {
  const { analysisId } = req.params;
  const analysis = analysisResults.get(analysisId);

  if (!analysis) {
    return res.status(404).json({ error: 'Analyse introuvable ou expirée' });
  }

  if (analysis.status !== 'completed') {
    return res.status(400).json({
      error: 'Analyse non terminée',
      status: analysis.status
    });
  }

  // Retourner le résultat et le supprimer
  const result = analysis.result;
  analysisResults.delete(analysisId);
  res.json(result);
});

/**
 * Endpoint principal : analyse d'une conversation WhatsApp
 * Retourne immédiatement un analysisId pour permettre le polling.
 */
app.post('/api/analyze', upload.single('conversation'), async (req, res) => {
  const ip = getClientIp(req);
  const { allowed, remainingTime, nextResetAt } = canAnalyze(ip);

  if (!allowed) {
    console.log(`🚫 Limite atteinte pour IP: ${ip}, reste ${Math.floor(remainingTime / 1000 / 60)} minutes`);
    return res.status(429).json({
      error: 'Limite quotidienne atteinte',
      message: `Vous avez atteint la limite de ${MAX_ANALYSES_PER_DAY} analyses par jour. Revenez demain !`,
      remainingTime,
      remainingAnalyses: 0,
      maxAnalysesPerDay: MAX_ANALYSES_PER_DAY,
      nextResetAt,
      resetAt: nextResetAt
    });
  }

  const analysisId = require('crypto').randomUUID();

  console.log(`📥 Nouvelle analyse créée: ${analysisId} (IP: ${ip})`);
  console.log('   Fichier:', req.file ? req.file.originalname : 'aucun');

  if (!req.file) {
    console.log('❌ Aucun fichier uploadé');
    return res.status(400).json({ error: 'Aucun fichier uploadé' });
  }

  const ALLOWED_CONTEXTS = ['partner', 'friends-group', 'close-friend', 'family', 'work', 'other'];
  const chatContext = ALLOWED_CONTEXTS.includes(req.body?.context) ? req.body.context : null;

  // Nom de conversation choisi par l'utilisateur (optionnel)
  const chatTitle = typeof req.body?.chatTitle === 'string'
    ? req.body.chatTitle.replace(/\s+/g, ' ').trim().slice(0, 80)
    : '';
  const viewerParticipant = typeof req.body?.viewerParticipant === 'string'
    ? req.body.viewerParticipant.replace(/\s+/g, ' ').trim().slice(0, 40)
    : '';
  const participantGenders = {};
  if (req.body?.participantGenders) {
    try {
      const parsedGenders = typeof req.body.participantGenders === 'string'
        ? JSON.parse(req.body.participantGenders)
        : req.body.participantGenders;
      const allowed = new Set(['unspecified', 'feminine', 'masculine', 'neutral']);
      if (parsedGenders && typeof parsedGenders === 'object' && !Array.isArray(parsedGenders)) {
        for (const [name, gender] of Object.entries(parsedGenders).slice(0, 200)) {
          const cleanName = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
          if (cleanName && allowed.has(gender)) participantGenders[cleanName] = gender;
        }
      }
    } catch {
      console.warn('⚠️ Champ participantGenders ignoré (JSON invalide)');
    }
  }

  // Correspondance anciens noms / pseudos → prénoms nettoyés (fusion de profils)
  const aliases = {};
  if (req.body?.aliases) {
    try {
      const parsedAliases = typeof req.body.aliases === 'string'
        ? JSON.parse(req.body.aliases)
        : req.body.aliases;
      if (parsedAliases && typeof parsedAliases === 'object' && !Array.isArray(parsedAliases)) {
        for (const [from, to] of Object.entries(parsedAliases).slice(0, 200)) {
          const source = String(from || '').trim().slice(0, 120);
          const target = String(to || '').replace(/\s+/g, ' ').trim().slice(0, 40);
          if (source && target) aliases[source] = target;
        }
      }
    } catch (aliasError) {
      console.warn('⚠️ Champ aliases ignoré (JSON invalide):', aliasError.message);
    }
  }

  console.log('   Contexte:', chatContext || 'non précisé');
  console.log('   Titre conversation:', chatTitle || 'non précisé');
  console.log('   Profils renommés/fusionnés:', Object.keys(aliases).length || 0);

  // Enregistrer l'analyse pour cette IP (remboursée en cas d'échec)
  recordAnalysis(ip, analysisId);

  // Initialiser le statut de l'analyse
  const now = Date.now();
  analysisResults.set(analysisId, {
    status: 'pending',
    result: null,
    progress: { stage: 'queued', percent: 0, message: 'Analyse en file d’attente…' },
    createdAt: now,
    timestamp: now
  });

  // Capturer immédiatement tout ce dont la tâche a besoin : le traitement
  // continue indépendamment de la requête HTTP même si le navigateur se
  // ferme ou si la connexion est coupée juste après la réponse.
  const uploadedFilePath = req.file.path;
  const uploadedFileName = req.file.originalname || '';
  const requestIp = ip;
  const requestContext = chatContext;
  const requestChatTitle = chatTitle;
  const requestViewerParticipant = viewerParticipant;
  const requestAliases = { ...aliases };
  const requestParticipantGenders = { ...participantGenders };

  // Retourner immédiatement l'ID au client
  res.json({
    success: true,
    analysisId: analysisId,
    message: 'Analyse démarrée'
  });

  const task = {
    process: async () => {
      let tempFilePath = uploadedFilePath;

      try {
        console.log(`🔄 Traitement analyse ${analysisId} (Active: ${activeAnalysis} / Queue: ${analysisQueue.length})`);

        const analysisData = analysisResults.get(analysisId);
        if (analysisData) {
          analysisData.status = 'processing';
          analysisData.timestamp = Date.now();
        }

        // ── 1. Extraire le .txt (depuis un .zip ou directement un .txt) ──────
        let txtContent;
        try {
          txtContent = extractConversationText(tempFilePath, uploadedFileName);
        } catch (extractError) {
          if (extractError.code === 'NO_TXT') {
            const ae = analysisResults.get(analysisId);
            if (ae) {
              ae.status = 'error';
              ae.result = { error: 'Aucun fichier .txt trouvé dans le .zip. Assurez-vous d\'avoir exporté correctement votre conversation WhatsApp.' };
              ae.timestamp = Date.now();
            }
            refundAnalysisQuota(requestIp, analysisId);
            return null;
          }
          throw extractError;
        }

        // ── 2. Parser ────────────────────────────────────────────────────────
        const messages = parseWhatsAppExport(txtContent);

        if (messages.length === 0) {
          const ae = analysisResults.get(analysisId);
          if (ae) {
            ae.status = 'error';
            ae.result = { error: 'Aucun message valide détecté. Vérifiez que le fichier est bien un export WhatsApp.' };
            ae.timestamp = Date.now();
          }
          refundAnalysisQuota(requestIp, analysisId);
          return null;
        }

        // Appliquer les prénoms nettoyés / fusions de profils choisis par l'utilisateur
        const aliasResult = applyParticipantAliases(messages, requestAliases);
        const renamedMessages = aliasResult.renamed;
        if (renamedMessages) console.log(`🏷️ Profils fusionnés : ${renamedMessages}/${messages.length} messages rattachés au nom conservé`);
        const mergedMessages = aliasResult.messages;

        const stats = extractStats(mergedMessages);
        console.log(`📊 Conversation parsée : ${stats.totalMessages} messages, ${stats.participantCount} participants`);

        // ── 3. Pipeline d'analyse complet (100 % des messages) ───────────────
        const llmClient = getSharedLLMClient();
        const { analysis, analytics } = await runAnalysisPipeline({
          messages: mergedMessages,
          stats,
          llmClient,
          context: requestContext,
          chatTitle: requestChatTitle,
          viewerParticipant: requestViewerParticipant,
          participantGenders: requestParticipantGenders,
          onProgress: (progress) => {
            const entry = analysisResults.get(analysisId);
            if (entry) {
              entry.progress = progress;
              entry.timestamp = Date.now();
            }
          }
        });

        console.log(`✅ Analyse ${analysisId} terminée : ${analysis.participants.length} participants, ${analysis.awards.length} awards`);

        // Enrichissement avec les stats de conversation (compatibilité front)
        analysis.conversationStats = {
          totalMessages: stats.totalMessages,
          participantCount: stats.participantCount,
          participants: stats.participants,
          dateRange: analytics.dateRange || stats.dateRange,
          durationMonths: stats.durationMonths
        };

        const resultData = {
          success: true,
          stats: {
            totalMessages: stats.totalMessages,
            participantCount: stats.participantCount,
            participants: stats.participants,
            dateRange: analytics.dateRange || stats.dateRange,
            durationMonths: stats.durationMonths
          },
          analysis
        };

        const analysisEntry = analysisResults.get(analysisId);
        if (analysisEntry) {
          analysisEntry.status = 'completed';
          analysisEntry.result = resultData;
          analysisEntry.timestamp = Date.now();
        }

        console.log(`💾 Résultat ${analysisId} sauvegardé et prêt`);
        return resultData;

      } catch (error) {
        console.error(`❌ Erreur analyse ${analysisId}:`, error.message);
        console.error('   Stack:', error.stack);

        // Rembourser le quota quotidien si l'analyse échoue
        refundAnalysisQuota(requestIp, analysisId);

        const analysisEntry = analysisResults.get(analysisId);
        if (analysisEntry) {
          analysisEntry.status = 'error';
          const retryDelay = error.retryAfterMs
            ? ` Réessayez dans environ ${Math.ceil(error.retryAfterMs / 1000)} secondes.`
            : '';
          const userMessage = error.fatal
            ? 'Aucun fournisseur IA disponible : toutes les clés API sont refusées ou désactivées. Vérifiez la configuration.'
            : error.statusCode === 429
              ? `Le quota du fournisseur IA est atteint.${retryDelay}`
              : error.statusCode === 413
                ? 'La requête est trop volumineuse pour le fournisseur IA.'
                : /Aucun fournisseur IA|Quota ou saturation/i.test(error.message)
                  ? 'Le fournisseur IA est momentanément indisponible ou saturé. Réessayez dans quelques secondes.'
                  : error.message.includes('Erreur API') || error.message.includes('clé')
                    ? 'Erreur de configuration du fournisseur IA.'
                    : 'Impossible de traiter la conversation';
          analysisEntry.result = {
            error: 'Erreur lors de l\'analyse',
            message: userMessage,
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
          };
          analysisEntry.timestamp = Date.now();
        }

        return null;

      } finally {
        if (tempFilePath && fs.existsSync(tempFilePath)) {
          try {
            fs.unlinkSync(tempFilePath);
          } catch (cleanupError) {
            console.warn('⚠️ Erreur nettoyage fichier:', cleanupError.message);
          }
        }
      }
    }
  };

  analysisQueue.push(task);
  processAnalysisQueue();
});

/**
 * Chat endpoint for AI assistant
 */
app.post('/api/chat', async (req, res) => {
  try {
    const { message } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Message vide' });
    }

    const llmClient = getSharedLLMClient();

    const systemPrompt = `Tu es l'assistant virtuel de Mike, un site web qui analyse les conversations WhatsApp de manière humoristique.

🎯 TON RÔLE :
- Répondre aux questions des utilisateurs sur le fonctionnement de Mike
- Être amical, accessible et utile
- Expliquer comment utiliser le site
- Donner des informations sur l'analyse des conversations

📱 FONCTIONNALITÉS DE MIKE :
1. Upload d'un fichier .zip (export WhatsApp)
2. Analyse EXHAUSTIVE de toute la conversation (100 % des messages lus par l'IA, pas un extrait)
3. Rapport détaillé avec :
   - Vue d'ensemble et arc chronologique complet
   - Profil approfondi de chaque participant (personnalité, tics, évolution, sous-texte)
   - Dynamiques relationnelles, patterns transversaux, sous-entendus
   - Awards humoristiques (MVP, Most Dramatic, etc.)
   - Verdict final style "dossier d'investigation"

💡 COMMENT UTILISER MIKE :
1. Sur WhatsApp : Ouvrir une conversation > Menu (⋮) > Plus > Exporter la conversation
2. Choisir "Sans médias" (recommandé)
3. Télécharger le fichier .zip
4. Aller sur Mike et uploader le .zip
5. Attendre l'analyse (quelques secondes à quelques minutes selon la taille)
6. Consulter le rapport détaillé !

🔒 CONFIDENTIALITÉ :
- Aucune donnée n'est stockée après l'analyse
- Traitement 100% éphémère
- Fichiers supprimés automatiquement

⚠️ LIMITES :
- Fichier .zip uniquement (export WhatsApp)
- Taille max : 50 MB
- Conversations en français recommandées

👨‍💻 CRÉATEUR :
- Ce site a été créé par Issa.dev (développeur professionnel)
- Si on te demande qui a créé Mike, mentionne Issa.dev

Réponds de manière concise et naturelle. Sois drôle quand approprié. Utilise des emojis pour rendre ça plus vivant !`;

    const response = await llmClient.chat(
      systemPrompt,
      message,
      {
        temperature: 0.9,
        maxTokens: 500,
        jsonMode: false
      }
    );

    res.json({
      success: true,
      response
    });

  } catch (error) {
    console.error('❌ Erreur chat:', error.message);
    res.status(500).json({
      error: 'Erreur lors du chat',
      message: 'Impossible de générer une réponse. Réessaie dans un instant.'
    });
  }
});

// Middleware de gestion d'erreur Multer (DOIT être après les routes)
app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    console.error('❌ Erreur Multer:', error.message);
    return res.status(400).json({
      error: 'Erreur lors de l\'upload',
      message: error.code === 'LIMIT_FILE_SIZE'
        ? 'Fichier trop volumineux (max 50 MB)'
        : error.message
    });
  } else if (error) {
    console.error('❌ Erreur upload:', error.message);
    return res.status(400).json({ error: error.message });
  }
  next();
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Serveur Mike démarré sur le port ${PORT}`);
  console.log(`📡 Accessible sur le réseau à http://0.0.0.0:${PORT}`);
  console.log(`📡 Provider LLM configuré: ${process.env.LLM_PROVIDER || 'groq'}`);
  if (LLMClient.describeEnvPool) {
    const pool = LLMClient.describeEnvPool();
    console.log(`🧠 Clés API détectées: ${pool.totalKeys} (${Object.entries(pool.providers).map(([k, v]) => `${k}:${v.keys}`).join(', ') || 'aucune'})`);
  }
});
