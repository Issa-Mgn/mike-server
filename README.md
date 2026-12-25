# Mike — Analyseur de conversations WhatsApp

Application web qui lit **100 %** d'un export de conversation WhatsApp et génère un rapport IA approfondi, cohérent et humoristique (style dossier d'enquête) sur les participants et leurs dynamiques.

## Stack Technique

### Frontend (`mike/`)
- **React** (Vite), CSS pur, design "dossier d'investigation"
- Affichage de la progression de l'analyse et des sections enrichies (arc chronologique, patterns, preuves, etc.)

### Backend (`mike-server/`)
- **Node.js + Express**
- **Pool LLM multi-fournisseurs / multi-clés** : Groq, Mistral, Hugging Face + optionnels (Cerebras, Gemini, OpenRouter, DeepSeek)
- Parsing WhatsApp, analytics déterministes, chunking exhaustif, vérification des citations
- Aucune donnée stockée après traitement

## Installation

### 1. Backend

```bash
cd mike-server
npm install
cp .env.example .env
# éditer .env avec vos clés API
node check-config.js
npm run dev
```

### 2. Frontend

```bash
cd mike
npm install
npm run dev
```

L'app sera disponible sur `http://localhost:5173`.

## Configuration des clés API (9+ clés)

Le client charge jusqu'à **20 clés par fournisseur**, avec trois formats possibles :

```env
# 1) Clé unique
GROQ_API_KEY=...
# 2) Clés numérotées
GROQ_API_KEY_1=...
GROQ_API_KEY_2=...
# ... jusqu'à GROQ_API_KEY_9
# 3) Liste séparée par des virgules
GROQ_API_KEYS=cle1,cle2,cle3
```

Les mêmes conventions s'appliquent à `MISTRAL_*`, `HUGGINGFACE_*` / `HF_*`, `NVIDIA_*`, `CEREBRAS_*`, `GEMINI_*` / `GOOGLE_*`, `OPENROUTER_*`, `DEEPSEEK_*`. Hugging Face accepte notamment `HF_TOKEN`; crée un token avec la permission `Make calls to Inference Providers`. NVIDIA utilise l'endpoint NIM compatible OpenAI et demande `stream=false` pour le traitement JSON non streaming.

- Rotation **par clé** (round-robin + prise en compte des en-têtes `x-ratelimit-*`).
- En cas de quota atteint (HTTP 429), la clé passe en refroidissement et l'appel bascule immédiatement sur la clé/fournisseur suivant, sans bloquer.
- Clés invalides (401/402/403) désactivées automatiquement pour la session, modèles introuvables remplacés par un modèle de secours.
- Timeout par requête et mode JSON assoupli si un fournisseur refuse `response_format`.

Variables utiles : `LLM_PROVIDER` (fournisseur préféré), `LLM_PROVIDER_ORDER`, `GROQ_MODEL`, `MISTRAL_MODEL`, `HUGGINGFACE_MODEL`, `OPENROUTER_MODEL`, `NVIDIA_MODEL`, `MAP_CHUNK_TOKENS` (défaut 3400), `MAP_CONCURRENCY`, `LLM_TIMEOUT_MS`, `LLM_MAX_WAIT_MS` (attente totale par appel : 60 s par défaut). Si une clé Hugging Face est configurée sans ordre explicite, Hugging Face est essayé en premier. `LLM_PROVIDER` et `LLM_PROVIDER_ORDER` remplacent cet ordre ; vérifier ces variables sur l’hébergeur si Hugging Face n’est pas utilisé.

## Pipeline d'analyse

1. **Parsing** de l'export WhatsApp (les médias/stickers/vocaux sont conservés comme marqueurs `[média]`).
2. **Analytics déterministes sur 100 % des messages** : volumes, sessions/blocs, temps de réponse, double-texting, rafales, relances après silence, lexiques, emojis, expressions signatures, adoption entre participants, chronologie mensuelle, silences, échantillons de citations réparties sur toute la durée.
3. **Chunking exhaustif piloté par budget de tokens** : chaque message est inclus dans une tranche chronologique (coupe préférentielle aux frontières de sessions), avec identifiants globaux `#id`.
4. **MAP** : lecture intégrale de chaque tranche par l'IA — moments, dynamique, sous-entendus, tics, faits, non-dits, citations exactes.
5. **MERGE hiérarchique** : fusion des analyses de tranches par lots jusqu'à obtenir un dossier par grande période.
6. **Synthèse globale** : arc chronologique, thèmes majeurs, patterns transversaux, dynamique relationnelle, contradictions, running gags, rôles, évolution, faits marquants, preuves clés.
7. **Portraits approfondis** par participant : style, signature linguistique, tics, évolution, sous-texte, forces, angles morts, relations, preuves réparties dans le temps.
8. **Awards + narration finale** (« dynamiques cachées », verdicts), en parallèle.
9. **Vérification déterministe des citations** (correspondance littérale, tolérante aux accents/ponctuation) et normalisation du schéma.

Le rapport conserve les champs compatibles avec l'interface (`verdict_global`, `participants[]`, `awards[]`, `dynamiques_cachees`, `verdict_final`) et ajoute des champs enrichis (`arc_chronologique`, `themes_majeurs`, `patterns_transversaux`, `dynamique_relationnelle`, `sous_entendus`, `contradictions`, `running_gags`, `evolution`, `faits_marquants`, `preuves_clefs`, `questions_ouvertes`, `meta`).

La progression est exposée en temps réel par `GET /api/analysis/:id/status` (`progress.stage`, `progress.percent`, `progress.message`, `progress.done/total`).

## Utilisation

1. Exporter une conversation WhatsApp :
   - Ouvrir la discussion → ⋮ → Plus → Exporter la discussion → **Sans média** (recommandé)
   - Récupérer le fichier `.zip`
2. Uploader le `.zip` sur Mike
3. Attendre l'analyse (de quelques secondes pour un petit groupe à plusieurs minutes pour des milliers de messages ; plus vous avez de clés, plus le pipeline est rapide)
4. Consulter le rapport : vue d'ensemble, participants, awards & verdict

### Endpoints principaux

- `POST /api/parse` — stats sans analyse
- `POST /api/analyze` — démarre une analyse (retourne `analysisId`)
- `GET /api/analysis/:id/status` — statut + progression
- `GET /api/analysis/:id/result` — résultat final
- `GET /api/can-analyze` — quota quotidien par IP
- `POST /api/chat` — assistant Mike
- `GET /api/health` — état du serveur et du pool de clés (sans exposer les clés)

## Architecture

```
├── mike/                       # Frontend React (Vite)
│   └── src/
│       ├── hooks/useAnalyzeConversation.js
│       ├── pages/{UploadPage,ReportPage}.jsx
│       └── components/{upload,report}/...
│
└── mike-server/                # Backend Node.js
    ├── services/
    │   ├── llmClient.js        # Pool multi-fournisseurs / multi-clés
    │   └── analysisPipeline.js # Orchestration MAP → MERGE → GLOBAL → portraits → rapport
    ├── prompts/
    │   ├── analysisPrompts.js  # Prompts d'analyse profonde
    │   └── mikePrompt.js       # Prompt de secours
    ├── utils/
    │   ├── whatsappParser.js
    │   ├── conversationAnalytics.js
    │   ├── chunking.js
    │   ├── quoteVerifier.js
    │   ├── jsonParser.js
    │   └── tokenCounter.js
    ├── check-config.js
    ├── .env.example
    └── server.js
```

## Sécurité & Confidentialité

- Aucune donnée conservée après l'analyse (résultats en mémoire, supprimés à la récupération/expiration)
- Fichiers temporaires supprimés immédiatement
- Pas de logs du contenu des conversations ni des clés API
- Clés uniquement dans `.env` (ignoré par git)

## Limitations

- Format WhatsApp `.zip` uniquement
- Taille max : 50 Mo, 3 analyses par jour et par IP
- Les médias ne sont pas analysés (seul leur marqueur est compté)
- Une conversation très volumineuse consomme beaucoup de tokens : prévoyez plusieurs clés API et un modèle avec une fenêtre suffisante

## License

Projet personnel - Tous droits réservés
