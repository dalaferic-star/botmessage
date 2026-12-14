const { loadBaileys } = require('./src/baileys-loader');
const express = require('express');
const cors = require('cors');
const pino = require('pino');
const crypto = require('crypto');
const QRCode = require('qrcode');

const { loadConfig } = require('./src/config');
const { formatPhoneNumber, extractPhoneFromJid, toWhatsAppJid } = require('./src/phone');
const {
    createSecretMiddleware,
    TtlCache,
    SlidingWindowRateLimiter,
    createExpressRateLimitMiddleware,
    escapeHtml
} = require('./src/security');
const {
    parseIncomingMessage,
    buildOutgoingPayloads,
    toBaileysMessageContent
} = require('./src/media');
const {
    initDatabase,
    useHybridAuthState,
    OptOutStore,
    OutboxQueue
} = require('./src/storage');
const {
    HumanPacingController,
    GlobalHumanSendGate,
    isInteractiveJob,
    simulateHumanIncomingRead,
    simulateHumanTyping
} = require('./src/human-behavior');
const {
    createInstanceId,
    classifyDisconnectAction,
    isWebSocketClosed,
    resolveWhatsAppVersion,
    SessionLeaseManager
} = require('./src/session-resilience');

const config = loadConfig();
const globalSendGate = new GlobalHumanSendGate({
    enabled: config.humanBehaviorEnabled,
    minDifferentRecipientGapMs: config.humanMinRecipientGapMs,
    minSameRecipientGapMs: 2000,
    jitterMaxMs: 3000
});
const humanPacing = new HumanPacingController({
    enabled: config.humanBehaviorEnabled,
    minInterMessageMs: config.humanMinDelayMs,
    maxInterMessageMs: config.humanMaxDelayMs,
    perMinuteLimit: config.perMinuteOutboundLimit,
    batchRestEvery: config.humanBatchRestEvery,
    batchRestMinMs: config.humanBatchRestMinMs,
    batchRestMaxMs: config.humanBatchRestMaxMs,
    hourlyLimit: config.hourlyOutboundLimit,
    dailyLimit: config.dailyOutboundLimit,
    quietHoursEnabled: config.quietHoursEnabled,
    activeHourStart: config.activeHourStart,
    activeHourEnd: config.activeHourEnd,
    utcOffsetHours: config.timezoneUtcOffset
});
const app = express();
app.set('trust proxy', 1);

// ── Sécurité HTTP : CORS restreint & limites JSON ──────────────────────────
const corsOptions = {
    origin(origin, callback) {
        // Autoriser les appels serveur-à-serveur (sans en-tête Origin)
        if (!origin) return callback(null, true);
        if (config.allowedOrigins.includes('*') || config.allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        return callback(new Error(`Origine CORS non autorisée : ${origin}`));
    },
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-bot-secret']
};

app.use(cors(corsOptions));
app.use(express.json({ limit: config.jsonBodyLimit }));

// Middlewares d'authentification stricts (fail-closed)
const checkApiSecret = createSecretMiddleware(() => config.botSecret, { allowQuery: false });
const checkAdminSecret = createSecretMiddleware(() => config.adminSecret, { allowQuery: true });

// Limiteurs de débit (API Express & par apprenant)
const apiRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: config.apiRateLimitPerMin,
    windowMs: 60 * 1000
});
const userRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: config.userRateLimitPerMin,
    windowMs: 60 * 1000
});
const apiRateLimitMiddleware = createExpressRateLimitMiddleware(apiRateLimiter);

// Caches bornés avec TTL (anti-boucle / déduplication & résolution JID)
const incomingDedupeCache = new TtlCache({ maxSize: 2500, ttlMs: config.dedupeTtlMs });
const onWhatsAppCache = new TtlCache({ maxSize: 1000, ttlMs: 60 * 60 * 1000 });

class BoundedCache {
    constructor(maxSize = 200) {
        this.maxSize = maxSize;
        this.cache = new Map();
    }
    get(key) {
        return this.cache.get(key);
    }
    set(key, value) {
        if (this.cache.size >= this.maxSize) {
            const firstKey = this.cache.keys().next().value;
            this.cache.delete(firstKey);
        }
        this.cache.set(key, value);
    }
    del(key) {
        this.cache.delete(key);
    }
    flushAll() {
        this.cache.clear();
    }
}
const msgRetryCounterCache = new BoundedCache(200);
// Cache borné des messages sortants pour répondre aux requêtes de ré-encryption Signal
// (corrige l'affichage « En attente de ce message » sur le téléphone principal WhatsApp).
const sentMessageStore = new BoundedCache(500);

function rememberSentMessage(sent) {
    const id = sent?.key?.id;
    if (id && sent?.message) {
        sentMessageStore.set(id, sent.message);
    }
}

// ── État global ────────────────────────────────────────────────────────────
const instanceId = createInstanceId();
let sock = null;
let botReady = false;
let currentQrCode = null;
let isShuttingDown = false;
let isConnecting = false;
let authStateInstance = null;
let reconnectAttempts = 0;
let consecutive401Count = 0;
let lastDisconnectCode = null;
let lastDisconnectReason = null;
let lastConnectedAt = null;
let reconnectTimer = null;
let watchdogTimer = null;
let stableConnectionTimer = null;
const STABLE_CONNECTION_RESET_MS = 60_000;

let dbContext = { pool: null, active: false, status: 'Initialisation...' };
let sessionLease = null;
let optOutStore = null;
let outboxQueue = null;

// ── Webhook signé HMAC-SHA256 avec timeout strict ──────────────────────────
async function sendWebhook(payload) {
    if (!config.webhookUrl) return;

    try {
        const body = JSON.stringify({
            app: config.appName,
            sessionId: config.sessionId,
            ...payload
        });

        const headers = { 'Content-Type': 'application/json' };
        if (config.botSecret) {
            headers['X-Signature'] = crypto
                .createHmac('sha256', config.botSecret)
                .update(body)
                .digest('hex');
        }

        const response = await fetch(config.webhookUrl, {
            method: 'POST',
            headers,
            body,
            signal: AbortSignal.timeout(config.webhookTimeoutMs)
        });

        if (!response.ok) {
            console.warn(`⚠️ Webhook HTTP ${response.status} pour event=${payload.event || 'status'}`);
        }
    } catch (err) {
        console.error('❌ Erreur webhook :', err.message);
    }
}

// ── Résolution JID (support Bénin 10 chiffres + fallback 8 chiffres) ───────
async function lookupOnWhatsApp(number) {
    if (!sock || !botReady || !number) return null;

    const cached = onWhatsAppCache.get(number);
    if (cached !== undefined) return cached;

    try {
        const [result] = await sock.onWhatsApp(number);
        if (result?.exists && result?.jid) {
            onWhatsAppCache.set(number, result.jid);
            return result.jid;
        }
        onWhatsAppCache.set(number, null);
    } catch (err) {
        console.warn(`⚠️ Vérification onWhatsApp ignorée pour ${number} : ${err.message}`);
    }
    return null;
}

async function resolveTargetJid(phone, legacyFallback = null) {
    const primaryJid = await lookupOnWhatsApp(phone);
    if (primaryJid) return primaryJid;

    if (legacyFallback && legacyFallback !== phone) {
        const legacyJid = await lookupOnWhatsApp(legacyFallback);
        if (legacyJid) return legacyJid;
    }

    return toWhatsAppJid(phone);
}

// ── Envoi physique d'un job de l'outbox ────────────────────────────────────
async function deliverOutboxJob(job) {
    if (!sock || !botReady || !sock.user) {
        const err = new Error('Bot WhatsApp non connecté');
        err.code = 'BOT_NOT_CONNECTED';
        throw err;
    }

    const placeholderJid = toWhatsAppJid(job.phone);
    let resolvedJid = null;
    const messageIds = [];
    const fastMode = isInteractiveJob(job);

    for (const item of job.items) {
        const content = toBaileysMessageContent(item);
        // Verrou global sérialisé : inclut la résolution JID (évite les rafales onWhatsApp),
        // garantit zéro envoi à la même seconde et >= 8s (+ jitter) entre deux destinataires différents.
        const sent = await globalSendGate.runExclusive(resolvedJid || placeholderJid, async () => {
            if (!resolvedJid) {
                resolvedJid = await resolveTargetJid(job.phone, job.legacyFallback);
            }
            await simulateHumanTyping(sock, resolvedJid, item, {
                enabled: config.humanBehaviorEnabled,
                fastMode,
                thinkingMinMs: config.humanThinkingMinMs,
                thinkingMaxMs: config.humanThinkingMaxMs,
                minTypingMs: config.humanTypingMinMs,
                maxTypingMs: config.humanTypingMaxMs
            });
            console.log(`📤 [${config.appName}] Envoi (${item.kind}) vers ${resolvedJid}`);
            try {
                return await sock.sendMessage(resolvedJid, content);
            } catch (sendErr) {
                const status = sendErr?.output?.statusCode ?? sendErr?.data ?? 'n/a';
                const frame = String(sendErr?.stack || '').split('\n')[1]?.trim() || '';
                console.error(
                    `❌ [${config.appName}] Échec sock.sendMessage vers ${resolvedJid} (${sendErr?.message || sendErr}, code=${status}) ${frame}`
                );
                throw sendErr;
            }
        });
        rememberSentMessage(sent);
        if (sent?.key?.id) {
            messageIds.push(sent.key.id);
        }
    }

    return {
        jid: resolvedJid || placeholderJid,
        phone: job.phone,
        messageIds
    };
}

// ── Commandes système intégrées (STOP / START / AIDE) ──────────────────────
const STOP_COMMANDS = new Set([
    'stop', 'stop!', 'stop.', 'arret', 'arrêt', 'arreter', 'arretez', 'arrêtez',
    'desinscrire', 'désinscrire', 'desabonner', 'désabonner', 'unsubscribe', 'optout', 'opt-out'
]);
const NATURAL_STOP_PATTERNS = [
    { label: 'STOP', regex: /^(?:(?:ok|d'accord|bon|non|merci)\b[\s,]*){0,3}stop(?:\s+(?:svp|s'il vous plait|stp|merci|pub|messages?|notifications?))?[\s!.,?]*$/i },
    { label: 'NE_PLUS_ENVOYER', regex: /\b(?:ne\s+(?:m'|me\s+)?envoy(?:ez|er)\s+plus|n'envoy(?:ez|er)\s+plus|ne\s+plus\s+(?:m'|me\s+)?(?:envoyer|ecrire|contacter|relancer|deranger))\b/i },
    { label: 'NE_PLUS_RECEVOIR', regex: /\b(?:je\s+)?ne\s+(?:veux|souhaite|desire)\s+plus\s+recevoir\b|\bplus\s+de\s+(?:messages?|pub(?:licites?)?|notifications?|relances?)\b/i },
    { label: 'DESINSCRIPTION', regex: /\b(?:desinscri(?:re|vez|ption)|desabonn(?:er|ez|ement)|retir(?:er|ez)[\s-]*moi|supprim(?:er|ez)\s+mon\s+numero|enlev(?:er|ez)\s+mon\s+numero)\b/i },
    { label: 'ARRETER_MESSAGES', regex: /\b(?:arret(?:er|ez)|cesse(?:r|z))\s+(?:de\s+m'?(?:envoyer|ecrire|deranger)|vos\s+messages?|les\s+messages?|la\s+pub)\b/i },
];
const START_COMMANDS = new Set(['start', 'reprendre', 'inscrire', 'réinscrire', 'reinscrire', 'activer', 'réactiver', 'reactiver', 'subscribe']);
const HELP_COMMANDS = new Set(['aide', 'help', '?']);

function detectStopCommand(rawText) {
    const norm = String(rawText || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[’'`]/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
    if (!norm || norm.length > 220) return null;
    const stripped = norm.replace(/[!.,?;:]+$/g, '').trim();
    if (STOP_COMMANDS.has(norm) || STOP_COMMANDS.has(stripped)) {
        return stripped.toUpperCase() || 'STOP';
    }
    for (const p of NATURAL_STOP_PATTERNS) {
        if (p.regex.test(norm)) return p.label;
    }
    return null;
}

async function sendDirectSystemReply(jid, text) {
    if (!sock || !botReady) return;
    try {
        const sent = await globalSendGate.runExclusive(jid, async () => {
            await simulateHumanTyping(sock, jid, text, {
                enabled: config.humanBehaviorEnabled,
                fastMode: true
            });
            return sock.sendMessage(jid, { text });
        });
        rememberSentMessage(sent);
    } catch (err) {
        console.warn(`⚠️ Réponse système non envoyée à ${jid} :`, err.message);
    }
}

async function handleSystemCommand(normalizedText, remoteJid, senderPhone, rawText = '', pushName = '') {
    const stopKeyword = detectStopCommand(rawText || normalizedText);
    if (stopKeyword) {
        await optOutStore.optOut(senderPhone, `user_stop:${stopKeyword}`, { openFeedbackWindow: true });
        if (outboxQueue && typeof outboxQueue.cancelPendingForPhone === 'function') {
            const cancelled = await outboxQueue.cancelPendingForPhone(senderPhone, 'Destinataire désinscrit (STOP)');
            if (cancelled.cancelledCount > 0) {
                console.log(`🛑 [STOP] ${cancelled.cancelledCount} message(s) en attente annulé(s) immédiatement pour ${senderPhone}.`);
            }
        }
        const firstName = String(pushName || '').trim().split(/\s+/)[0] || '';
        const salutation = firstName && firstName.length >= 2 ? `cher collègue ${firstName}` : 'cher collègue';
        await sendDirectSystemReply(
            remoteJid,
            [
                `✅ C'est bien noté, ${salutation}. Vous ne recevrez plus nos messages promotionnels ni nos relances automatiques de *${config.appName}*.`,
                ``,
                `Si vous avez 30 secondes *(totalement facultatif)*, pourriez-vous nous dire en une phrase :`,
                `• Qu'est-ce que vous n'avez pas aimé sur *PrepareCours.com* ?`,
                `• Ou comment pourrions-nous mieux vous aider à vous y retrouver ?`,
                ``,
                `Votre avis est précieux pour améliorer nos services pour les enseignants du Bénin 🙏.`,
                `_(Envoyez *START* à tout moment si vous souhaitez réactiver nos conseils.)_`
            ].join('\n')
        );
        sendWebhook({
            event: 'opt_out',
            from: remoteJid,
            phone: senderPhone,
            pushName: pushName || '',
            text: rawText || normalizedText,
            triggerKeyword: stopKeyword,
            promptSentByBot: true,
            timestamp: Math.floor(Date.now() / 1000)
        }).catch(() => { });
        return true;
    }

    const cleanStart = normalizedText.replace(/[!.,?;:]+$/g, '').trim();
    if (START_COMMANDS.has(cleanStart)) {
        await optOutStore.optIn(senderPhone);
        await sendDirectSystemReply(
            remoteJid,
            `🎓 Bienvenue à nouveau sur *${config.appName}* !\n\nVos notifications sont réactivées. Envoyez *STOP* à tout moment si vous souhaitez les suspendre.`
        );
        sendWebhook({
            event: 'opt_in',
            from: remoteJid,
            phone: senderPhone,
            pushName: pushName || '',
            timestamp: Math.floor(Date.now() / 1000)
        }).catch(() => { });
        return true;
    }

    if (HELP_COMMANDS.has(normalizedText)) {
        await sendDirectSystemReply(
            remoteJid,
            `📚 *Aide — ${config.appName}*\n\nVous pouvez interagir avec votre tuteur IA de plusieurs façons :\n1. *Texte* : posez directement votre question de cours.\n2. *Note vocale* : envoyez un message vocal pour une explication.\n3. *Photo d'exercice* : envoyez une image claire de votre cahier ou devoir.\n4. *Document PDF* : envoyez une fiche ou un sujet d'examen.\n\nCommandes utiles :\n• *AIDE* : afficher ce menu\n• *STOP* : suspendre les messages\n• *START* : réactiver le service`
        );
        return true;
    }

    return false;
}

// ── Reconnexion résiliente avec backoff exponentiel & garde-fou bail ───────
function scheduleReconnect({ resetBackoff = false, explicitDelayMs = null, reason = '' } = {}) {
    if (isShuttingDown) return;
    if (sessionLease && !sessionLease.ownsLease) {
        console.log('ℹ️ Reconnexion ignorée : une nouvelle instance Render détient désormais le bail.');
        return;
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);

    if (resetBackoff) {
        reconnectAttempts = 0;
    } else {
        reconnectAttempts++;
    }

    const delay =
        typeof explicitDelayMs === 'number' && explicitDelayMs >= 0
            ? explicitDelayMs
            : Math.min(3000 * Math.pow(2, Math.max(0, reconnectAttempts - 1)), 60000);

    console.log(
        `🔄 Reconnexion automatique dans ${Math.round(delay / 1000)}s (tentative #${Math.max(1, reconnectAttempts)}${reason ? `, motif: ${reason}` : ''})...`
    );
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp().catch((e) => {
            console.error('⚠️ Échec tentative reconnexion WhatsApp :', e.message);
            scheduleReconnect({ reason: 'connect_error' });
        });
    }, delay);
}

// ── Arrêt silencieux du socket lorsqu'une nouvelle instance prend le relais ─
async function stepDownAsSupersededInstance() {
    botReady = false;
    currentQrCode = null;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (outboxQueue) outboxQueue.pause();
    if (sock) {
        try {
            sock.ev.removeAllListeners();
            if (typeof sock.destroy === 'function') {
                await sock.destroy();
            } else {
                sock.end(undefined);
            }
        } catch (e) { }
        sock = null;
    }
}

// ── Connexion socket WhatsApp ──────────────────────────────────────────────
async function connectToWhatsApp() {
    if (isShuttingDown || isConnecting) return;
    if (sessionLease && !sessionLease.ownsLease) {
        console.log('ℹ️ Connexion ignorée : bail cédé à une instance plus récente.');
        return;
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    isConnecting = true;
    try {
        const {
            makeWASocket,
            DisconnectReason,
            fetchLatestBaileysVersion,
            fetchLatestWaWebVersion,
            Browsers
        } = await loadBaileys();

        if (sock) {
            try {
                sock.ev.removeAllListeners();
                if (typeof sock.destroy === 'function') {
                    await sock.destroy();
                } else {
                    sock.end(undefined);
                }
            } catch (e) { }
            sock = null;
        }

        authStateInstance = await useHybridAuthState({
            sessionId: config.sessionId,
            authDir: config.authDir,
            dbContext,
            canWriteDb: () => !sessionLease || sessionLease.ownsLease
        });

        const { state, saveCreds, clearState } = authStateInstance;

        if (state.creds) {
            const hasIdentity = Boolean(state.creds.me?.id || state.creds.me);
            console.log(`🔍 Session "${config.sessionId}" : ${hasIdentity ? 'identité active (reconnexion sans QR)' : 'session vierge (QR requis)'}`);
        }

        const { version, source: versionSource } = await resolveWhatsAppVersion({
            fetchWaWebVersion: fetchLatestWaWebVersion,
            fetchBaileysVersion: fetchLatestBaileysVersion,
            timeoutMs: 6000
        });

        console.log(`🔌 Initialisation socket ${config.appName} (v${version.join('.')} via ${versionSource}, instance=${instanceId})...`);

        sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: Browsers.macOS('Desktop'),
            connectTimeoutMs: 30_000,
            defaultQueryTimeoutMs: 30_000,
            retryRequestDelayMs: 2500,
            markOnlineOnConnect: false,
            keepAliveIntervalMs: 25_000,
            syncFullHistory: false,
            shouldIgnoreJid: (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@broadcast'),
            msgRetryCounterCache,
            getMessage: async (key) => (key?.id ? sentMessageStore.get(key.id) : undefined)
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            if (isShuttingDown) return;

            if (qr) {
                currentQrCode = qr;
                console.log(`📱 Nouveau QR Code prêt pour ${config.appName} — scannez depuis l'espace SuperAdmin ou /qr.`);
            }

            if (connection === 'open') {
                botReady = true;
                currentQrCode = null;
                if (stableConnectionTimer) clearTimeout(stableConnectionTimer);
                stableConnectionTimer = setTimeout(() => {
                    stableConnectionTimer = null;
                    if (botReady) reconnectAttempts = 0;
                }, STABLE_CONNECTION_RESET_MS);
                if (typeof stableConnectionTimer.unref === 'function') stableConnectionTimer.unref();
                consecutive401Count = 0;
                lastConnectedAt = new Date().toISOString();
                console.log(`✅ ${config.appName} WhatsApp connecté et opérationnel (instance=${instanceId}).`);
                outboxQueue.resume();
                // Sauvegarder immédiatement les creds à l'ouverture si nous détenons le bail
                if (!sessionLease || sessionLease.ownsLease) {
                    saveCreds().catch(() => { });
                }
            }

            if (connection === 'close') {
                botReady = false;
                currentQrCode = null;
                if (stableConnectionTimer) {
                    clearTimeout(stableConnectionTimer);
                    stableConnectionTimer = null;
                }
                outboxQueue.pause();

                if (isShuttingDown) {
                    console.log('🛑 Connexion fermée suite à l\'arrêt propre.');
                    return;
                }

                const code = lastDisconnect?.error?.output?.statusCode;
                const msg = lastDisconnect?.error?.message || '';
                lastDisconnectCode = code ?? null;
                lastDisconnectReason = msg || null;
                console.log(`❌ Connexion fermée (code: ${code}, msg: ${msg})`);

                // Vérifier le bail distribué en base avant toute décision (crucial lors d'un déploiement Render)
                const ownsLease = sessionLease ? await sessionLease.verifyOwnership() : true;
                if (code === DisconnectReason.loggedOut || code === 401) {
                    consecutive401Count += 1;
                } else {
                    consecutive401Count = 0;
                }

                const decision = classifyDisconnectAction({
                    statusCode: code,
                    errorMessage: msg,
                    consecutive401Count,
                    ownsLease
                });

                if (decision.action === 'step_down') {
                    console.log('🤝 Déconnexion 440 : une nouvelle instance Render a pris le relais — session préservée.');
                    await stepDownAsSupersededInstance();
                    return;
                }

                if (decision.action === 'reset_and_qr' && decision.clearSession) {
                    console.log(`⚠️ Session révoquée par WhatsApp (${decision.reason}). Réinitialisation pour nouveau QR Code...`);
                    consecutive401Count = 0;
                    if (clearState) {
                        await clearState();
                    }
                    msgRetryCounterCache.flushAll();
                    sendWebhook({
                        event: 'session_logged_out',
                        code,
                        reason: decision.reason,
                        timestamp: Math.floor(Date.now() / 1000)
                    }).catch(() => { });
                    scheduleReconnect({
                        resetBackoff: true,
                        explicitDelayMs: decision.delayMs,
                        reason: decision.reason
                    });
                    return;
                }

                if (decision.action === 'verify_then_reset') {
                    console.log('🛡️ Premier code 401 détecté : nouvelle tentative sans effacer la session PostgreSQL (protection anti-faux-positif déploiement)...');
                    scheduleReconnect({
                        resetBackoff: false,
                        explicitDelayMs: decision.delayMs,
                        reason: decision.reason
                    });
                    return;
                }

                // Reconnexion automatique en conservant INTÉGRALEMENT la session PostgreSQL
                scheduleReconnect({
                    resetBackoff: decision.action === 'reconnect_fast',
                    explicitDelayMs: decision.delayMs,
                    reason: decision.reason
                });
            }
        });

        // ── Messages entrants multimodaux avec déduplication, opt-out et rate-limit ──
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;

            for (const msg of messages) {
                const remoteJid = msg?.key?.remoteJid;
                const messageId = msg?.key?.id;

                if (!remoteJid || msg.key.fromMe || remoteJid.endsWith('@broadcast') || remoteJid === 'status@broadcast') {
                    continue;
                }

                // 1. Déduplication anti-boucle par messageId
                if (messageId) {
                    if (incomingDedupeCache.has(messageId)) {
                        continue;
                    }
                    incomingDedupeCache.set(messageId, true);
                }

                const senderPhone = extractPhoneFromJid(remoteJid);

                // 2. Parsing multimodal (texte, note vocale/audio, image, PDF/document, réponse interactive)
                const parsed = await parseIncomingMessage(msg, sock, {
                    enableMediaDownload: config.enableMediaDownload,
                    maxMediaBytes: config.maxMediaBytes
                });

                if (parsed.messageType === 'unknown' && !parsed.text && !parsed.media) {
                    continue;
                }

                const normalizedCmd = (parsed.text || '').trim().toLowerCase();

                // 3. Commandes système (STOP / START / AIDE)
                if (normalizedCmd && await handleSystemCommand(normalizedCmd, remoteJid, senderPhone, parsed.text || '', msg.pushName || '')) {
                    continue;
                }

                // 4. Utilisateur désinscrit (STOP) :
                //    - s'il répond à notre demande d'avis dans la fenêtre de 48h -> transmettre UNE FOIS au backend EDU-IA
                //    - sinon -> silence complet tant qu'il n'a pas renvoyé START
                if (optOutStore.isOptedOut(senderPhone)) {
                    if (optOutStore.isAwaitingFeedback(senderPhone) && parsed.text && parsed.text.trim().length >= 2) {
                        optOutStore.consumeFeedbackWindow(senderPhone);
                        console.log(`💬 [${config.appName}] Avis post-STOP reçu de ${senderPhone}, transmission au backend EDU-IA.`);
                        if (config.webhookUrl) {
                            sendWebhook({
                                event: 'message_received',
                                isOptedOutFeedback: true,
                                messageId: messageId || null,
                                from: remoteJid,
                                phone: senderPhone,
                                pushName: msg.pushName || '',
                                messageType: parsed.messageType,
                                text: parsed.text,
                                timestamp: msg.messageTimestamp
                            }).catch(() => { });
                        }
                    }
                    continue;
                }

                // 5. Limitation de débit par apprenant (qualité de service & anti-boucle)
                const rateResult = userRateLimiter.check(senderPhone || remoteJid);
                if (!rateResult.allowed) {
                    console.warn(`⏱️ Quota par minute atteint pour ${senderPhone} (retry dans ${rateResult.retryAfterSec}s).`);
                    if (rateResult.shouldNotify) {
                        await sendDirectSystemReply(
                            remoteJid,
                            `⏳ Vous avez envoyé plusieurs messages rapidement. Merci de patienter ${rateResult.retryAfterSec} seconde(s) avant votre prochaine question à *${config.appName}*.`
                        );
                    }
                    continue;
                }

                console.log(`📩 [${config.appName}] Message entrant (${parsed.messageType}) de ${senderPhone}`);

                // Accusé de lecture naturel (délai humain 0,8s–2,2s avant les coches bleues)
                simulateHumanIncomingRead(sock, msg, {
                    enabled: config.humanBehaviorEnabled,
                    minReadDelayMs: config.humanReadDelayMinMs,
                    maxReadDelayMs: config.humanReadDelayMaxMs
                }).catch(() => { });

                // 6. Transmission au backend IA EDU-IA BENIN
                if (config.webhookUrl) {
                    sendWebhook({
                        event: 'message_received',
                        messageId: messageId || null,
                        from: remoteJid,
                        phone: senderPhone,
                        pushName: msg.pushName || '',
                        messageType: parsed.messageType,
                        text: parsed.text,
                        interactive: parsed.interactive,
                        media: parsed.media,
                        timestamp: msg.messageTimestamp
                    }).catch(() => { });
                }
            }
        });

        sock.ev.on('creds.update', async () => {
            if (sessionLease && !sessionLease.ownsLease) return;
            try {
                await saveCreds();
            } catch (err) {
                console.error('⚠️ Erreur sauvegarde creds :', err.message);
            }
        });

        sock.ev.on('error', (error) => {
            console.error('❌ Erreur socket WhatsApp (non fatale) :', error?.message || error);
        });
    } finally {
        isConnecting = false;
    }
}

// ── Chien de garde (auto-reconnexion si socket gelé ou silencieusement fermé) ─
function startConnectionWatchdog() {
    if (watchdogTimer) clearInterval(watchdogTimer);
    watchdogTimer = setInterval(() => {
        if (isShuttingDown || isConnecting) return;
        if (sessionLease && !sessionLease.ownsLease) return;

        // Cas 1 : socket marqué prêt mais WebSocket silencieusement fermé (Baileys WebSocketClient)
        if (botReady && isWebSocketClosed(sock)) {
            console.warn('🩺 [Watchdog] WebSocket fermé silencieusement — reconnexion automatique.');
            botReady = false;
            if (outboxQueue) outboxQueue.pause();
            scheduleReconnect({ resetBackoff: true, explicitDelayMs: 2000, reason: 'watchdog_stale_ws' });
            return;
        }

        // Cas 2 : ni connecté, ni en attente de QR, ni timer de reconnexion armé → relancer automatiquement
        if (!botReady && !currentQrCode && !reconnectTimer) {
            console.warn('🩺 [Watchdog] Bot inactif sans reconnexion planifiée — relance automatique...');
            scheduleReconnect({ resetBackoff: false, explicitDelayMs: 3000, reason: 'watchdog_idle_recovery' });
        }
    }, config.watchdogIntervalMs);

    if (typeof watchdogTimer.unref === 'function') {
        watchdogTimer.unref();
    }
}

// ── Arrêt propre ───────────────────────────────────────────────────────────
function handleShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`🛑 ${signal} reçu — arrêt propre de ${config.appName}...`);

    const forceExitTimer = setTimeout(() => {
        console.log('⚠️ Arrêt forcé après timeout de 8s.');
        process.exit(0);
    }, 8000);
    forceExitTimer.unref();

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
    }

    if (outboxQueue) {
        outboxQueue.pause();
    }

    const shutdownAsync = async () => {
        // Ne flusher les creds vers PostgreSQL QUE si cette instance détient encore le bail
        // (empêche un ancien conteneur Render en cours d'arrêt d'écraser les nouvelles clés du nouveau conteneur).
        const stillOwner = sessionLease ? await sessionLease.verifyOwnership().catch(() => false) : true;
        if (stillOwner && authStateInstance?.saveCreds) {
            try {
                await authStateInstance.saveCreds();
            } catch (e) { }
        }

        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.end(undefined);
            } catch (e) { }
            sock = null;
        }

        if (authStateInstance?.flushPendingWrites) {
            try {
                await authStateInstance.flushPendingWrites();
            } catch (e) { }
        }

        if (sessionLease) {
            try {
                await sessionLease.release();
            } catch (e) { }
        }

        if (dbContext?.pool) {
            try {
                await dbContext.pool.end();
            } catch (e) { }
        }

        console.log('🏁 Arrêt propre terminé.');
        process.exit(0);
    };

    shutdownAsync().catch((err) => {
        console.error('❌ Erreur lors de l\'arrêt :', err.message);
        process.exit(0);
    });
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

// ── Routes Express ─────────────────────────────────────────────────────────
app.get('/', (req, res) => {
    res.json({
        service: config.appName,
        status: 'online',
        endpoints: {
            health: '/health',
            qr: '/qr (protégé)',
            sendMessage: 'POST /api/send-message (protégé)'
        }
    });
});

app.get('/health', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
        status: 'ok',
        app: config.appName,
        sessionId: config.sessionId,
        whatsapp: (botReady && sock && sock.user) ? 'connecté' : (currentQrCode ? 'en_attente_QR' : 'deconnecté'),
        storage: dbContext.status,
        uptime: `${Math.floor(process.uptime())}s`,
        memory: {
            rss: `${Math.round(mem.rss / 1024 / 1024)} MB`,
            heapUsed: `${Math.round(mem.heapUsed / 1024 / 1024)} MB`,
            heapTotal: `${Math.round(mem.heapTotal / 1024 / 1024)} MB`
        },
        queueLength: outboxQueue ? outboxQueue.length : 0,
        outboxPaused: Boolean(outboxQueue?.paused),
        outboxManuallyPaused: Boolean(outboxQueue?.manuallyPaused),
        optOutCount: optOutStore ? optOutStore.size : 0,
        capabilities: {
            multimodal: ['text', 'voice_note', 'audio', 'image', 'document', 'interactive'],
            benin10Digits: true,
            asyncOutbox: true,
            messageDeduplication: true,
            humanBehavior: config.humanBehaviorEnabled,
            userRateLimitPerMin: config.userRateLimitPerMin
        },
        antiBan: {
            ...humanPacing.getStats(),
            alwaysSimulateTyping: config.humanBehaviorEnabled,
            globalSendGate: globalSendGate.getStats()
        },
        sessionResilience: {
            instanceId,
            ownsLease: sessionLease ? sessionLease.ownsLease : true,
            lastConnectedAt,
            lastDisconnectCode,
            lastDisconnectReason,
            reconnectAttempts,
            watchdogIntervalSec: Math.round(config.watchdogIntervalMs / 1000)
        }
    });
});

// Route QR Code protégée avec génération locale (sans service externe)
app.get('/qr', checkAdminSecret, async (req, res) => {
    const safeAppName = escapeHtml(config.appName);
    const safeStorage = escapeHtml(dbContext.status);
    const querySecret = typeof req.query?.secret === 'string' ? encodeURIComponent(req.query.secret) : '';
    const resetAction = querySecret ? `/reset-session?secret=${querySecret}` : '/reset-session';

    if (botReady && sock && sock.user) {
        return res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${safeAppName} — Statut WhatsApp</title>
    <style>
        body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 40px 20px; background: #f8fafc; color: #0f172a; }
        .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 32px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; }
        .badge { display: inline-block; padding: 6px 14px; border-radius: 9999px; background: #dcfce7; color: #15803d; font-weight: 700; font-size: 14px; margin-bottom: 15px; }
        .btn-danger { margin-top: 20px; padding: 12px 24px; background: #dc2626; color: #ffffff; border: none; border-radius: 10px; font-weight: 700; font-size: 14px; cursor: pointer; }
    </style>
</head>
<body>
    <div class="card">
        <span class="badge">● Canal ${safeAppName} Opérationnel</span>
        <div style="font-size: 48px; margin-bottom: 16px;">✅</div>
        <h2 style="color: #059669; margin: 0 0 10px 0;">WhatsApp Connecté</h2>
        <p style="color: #475569; font-size: 15px; line-height: 1.5;">Le canal multimodal (texte, notes vocales, images, PDF) est actif.</p>
        <p style="color: #64748b; font-size: 13px;">Stockage : <b>${safeStorage}</b></p>
        <form method="POST" action="${resetAction}" onsubmit="return confirm('Voulez-vous vraiment réinitialiser la session WhatsApp ?');">
            <button type="submit" class="btn-danger">🔄 Réinitialiser la session</button>
        </form>
    </div>
</body>
</html>`);
    }

    if (!currentQrCode) {
        return res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="refresh" content="4">
    <title>${safeAppName} — Initialisation</title>
    <style>
        body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 40px 20px; background: #f8fafc; color: #0f172a; }
        .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 32px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; }
        .btn-danger { margin-top: 20px; padding: 12px 24px; background: #dc2626; color: #ffffff; border: none; border-radius: 10px; font-weight: 700; font-size: 14px; cursor: pointer; }
    </style>
</head>
<body>
    <div class="card">
        <div style="font-size: 48px; margin-bottom: 16px;">⏳</div>
        <h2 style="color: #2563eb; margin: 0 0 10px 0;">Génération du QR Code...</h2>
        <p style="color: #475569; font-size: 15px;">Initialisation de la session <b>${safeAppName}</b>. Actualisation automatique...</p>
        <form method="POST" action="${resetAction}">
            <button type="submit" class="btn-danger">🔄 Forcer la réinitialisation</button>
        </form>
    </div>
</body>
</html>`);
    }

    const qrDataUrl = await QRCode.toDataURL(currentQrCode, { width: 320, margin: 2 });
    return res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${safeAppName} — Scanner le QR Code</title>
    <style>
        body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 30px 16px; background: #f8fafc; color: #0f172a; }
        .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 24px; border-radius: 20px; box-shadow: 0 10px 25px rgba(0,0,0,0.08); border: 1px solid #e2e8f0; }
        .qr-box { margin: 20px auto; padding: 16px; background: #ffffff; border: 2px dashed #2563eb; border-radius: 16px; display: inline-block; }
    </style>
</head>
<body>
    <div class="card">
        <h1 style="font-size: 22px; font-weight: 800; margin: 0 0 8px 0;">📱 ${safeAppName} — Connexion WhatsApp</h1>
        <p style="color: #475569; font-size: 14px; margin-bottom: 16px; line-height: 1.4;">
            1. Ouvrez <b>WhatsApp</b> sur votre téléphone<br>
            2. Allez dans <b>Appareils connectés</b> &gt; <b>Connecter un appareil</b><br>
            3. Scannez ce QR Code généré localement :
        </p>
        <div class="qr-box">
            <img src="${qrDataUrl}" alt="QR Code WhatsApp" width="320" height="320" style="display:block;" />
        </div>
        <script>
            setInterval(async () => {
                try {
                    const r = await fetch('/health');
                    const d = await r.json();
                    if (d.whatsapp === 'connecté') location.reload();
                } catch (e) {}
            }, 3000);
        </script>
    </div>
</body>
</html>`);
});

// Réinitialisation de session strictement en POST et authentifiée
app.post('/reset-session', checkAdminSecret, async (req, res) => {
    console.log(`🔄 Réinitialisation de session demandée pour ${config.sessionId}...`);
    botReady = false;
    currentQrCode = null;
    consecutive401Count = 0;
    reconnectAttempts = 0;
    if (outboxQueue) outboxQueue.pause();

    if (sessionLease && !sessionLease.ownsLease) {
        await sessionLease.claimOwnership().catch(() => { });
    }

    if (sock) {
        try {
            sock.ev.removeAllListeners();
            if (typeof sock.destroy === 'function') {
                await sock.destroy();
            } else {
                sock.end(undefined);
            }
        } catch (e) { }
        sock = null;
    }

    if (authStateInstance?.clearState) {
        try {
            await authStateInstance.clearState();
        } catch (e) { }
    }

    setTimeout(connectToWhatsApp, 1500);

    if (req.accepts('html') && !req.is('application/json')) {
        const querySecret = typeof req.query?.secret === 'string' ? `?secret=${encodeURIComponent(req.query.secret)}` : '';
        return res.redirect(`/qr${querySecret}`);
    }

    return res.json({ success: true, message: 'Session réinitialisée. Un nouveau QR Code est en cours de génération.' });
});

app.get('/favicon.ico', (req, res) => res.status(204).end());

// ── API d'envoi asynchrone & multimodale ───────────────────────────────────
app.post('/api/send-message', apiRateLimitMiddleware, checkApiSecret, async (req, res) => {
    try {
        const { provider_ref: providerRef, phone, sync, initiationType, allowOptedOutReply } = req.body || {};

        if (!phone) {
            return res.status(400).json({ error: 'phone requis' });
        }

        const formatted = formatPhoneNumber(phone);
        if (!formatted.isValid) {
            return res.status(400).json({
                error: 'Format de numéro invalide',
                details: formatted.error
            });
        }

        const isExemptFromOptOut =
            allowOptedOutReply === true ||
            initiationType === 'REPLY_INBOUND' ||
            initiationType === 'USER_REQUESTED_OTP';

        if (!isExemptFromOptOut && optOutStore && optOutStore.isOptedOut(formatted.full)) {
            return res.status(403).json({
                error: 'Destinataire désinscrit (STOP)',
                phone: formatted.full
            });
        }

        const items = buildOutgoingPayloads(req.body || {});
        if (items.length === 0) {
            return res.status(400).json({
                error: 'Contenu requis (message, text, interactive, pdfBase64+pdfName ou media)'
            });
        }

        const wantSync = sync === true || req.query?.sync === 'true';
        if (wantSync && (!sock || !botReady || !sock.user)) {
            return res.status(503).json({ error: 'Bot WhatsApp non connecté' });
        }

        const { duplicate, job } = await outboxQueue.enqueue({
            providerRef: providerRef ? String(providerRef) : null,
            phone: formatted.full,
            legacyFallback: formatted.legacyFallback,
            items,
            isSync: wantSync,
            allowOptedOutReply: isExemptFromOptOut
        });

        if (duplicate) {
            return res.status(200).json({
                success: true,
                duplicate: true,
                jobId: job.id,
                status: job.status,
                phone: formatted.full,
                message: 'Requête déjà traitée ou en file d\'attente (idempotence provider_ref)'
            });
        }

        if (wantSync) {
            const delivery = await outboxQueue.waitForJob(job.id);
            return res.status(200).json({
                success: true,
                jobId: job.id,
                status: 'sent',
                phone: formatted.full,
                normalizedFromLegacy: formatted.normalizedFromLegacy,
                jid: delivery.jid,
                messageIds: delivery.messageIds,
                message: 'Message transmis à WhatsApp avec succès'
            });
        }

        return res.status(202).json({
            success: true,
            jobId: job.id,
            status: 'queued',
            phone: formatted.full,
            normalizedFromLegacy: formatted.normalizedFromLegacy,
            itemsCount: items.length,
            queueLength: outboxQueue.length,
            message: 'Message mis en file d\'attente pour livraison asynchrone'
        });
    } catch (err) {
        console.error('❌ Erreur /api/send-message :', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// Gestion explicite des préférences opt-out / opt-in côté backend EDU-IA BENIN
app.post('/api/opt-out', apiRateLimitMiddleware, checkApiSecret, async (req, res) => {
    const formatted = formatPhoneNumber(req.body?.phone);
    if (!formatted.isValid) {
        return res.status(400).json({ error: 'Format de numéro invalide', details: formatted.error });
    }
    await optOutStore.optOut(formatted.full, req.body?.reason || 'api_opt_out', { openFeedbackWindow: false });
    const cancelled = outboxQueue && typeof outboxQueue.cancelPendingForPhone === 'function'
        ? await outboxQueue.cancelPendingForPhone(formatted.full, 'Destinataire désinscrit (STOP)')
        : { cancelledCount: 0 };
    return res.json({ success: true, phone: formatted.full, optedOut: true, cancelledPendingCount: cancelled.cancelledCount });
});

app.post('/api/opt-in', apiRateLimitMiddleware, checkApiSecret, async (req, res) => {
    const formatted = formatPhoneNumber(req.body?.phone);
    if (!formatted.isValid) {
        return res.status(400).json({ error: 'Format de numéro invalide', details: formatted.error });
    }
    await optOutStore.optIn(formatted.full);
    return res.json({ success: true, phone: formatted.full, optedOut: false });
});

// Contrôles d'urgence anti-ban (pause / reprise / purge immédiate de la file d'attente)
app.post('/api/outbox/pause', apiRateLimitMiddleware, checkApiSecret, (req, res) => {
    if (outboxQueue) outboxQueue.pause(true);
    const reason = String(req.body?.reason || 'manual_admin_pause').slice(0, 120);
    humanPacing.triggerEmergencyCooldown(24 * 60 * 60 * 1000, reason);
    console.warn(`🛑 [Anti-Ban] File sortante mise en PAUSE D'URGENCE (${reason}).`);
    return res.json({
        success: true,
        paused: true,
        queueLength: outboxQueue ? outboxQueue.length : 0,
        reason
    });
});

app.post('/api/outbox/resume', apiRateLimitMiddleware, checkApiSecret, (req, res) => {
    humanPacing.clearEmergencyCooldown();
    if (outboxQueue && botReady) {
        outboxQueue.resume(true);
    } else if (outboxQueue) {
        outboxQueue.manuallyPaused = false;
    }
    console.log('▶️ [Anti-Ban] Pause manuelle levée — reprise prudente de la file sortante.');
    return res.json({
        success: true,
        paused: Boolean(outboxQueue?.paused),
        queueLength: outboxQueue ? outboxQueue.length : 0
    });
});

app.post('/api/outbox/clear', apiRateLimitMiddleware, checkApiSecret, async (req, res) => {
    const reason = String(req.body?.reason || 'admin_emergency_clear').slice(0, 120);
    const result = outboxQueue ? await outboxQueue.clearPending(reason) : { clearedCount: 0 };
    console.warn(`🧹 [Anti-Ban] ${result.clearedCount} message(s) en attente annulé(s) (${reason}).`);
    return res.json({
        success: true,
        clearedCount: result.clearedCount,
        queueLength: outboxQueue ? outboxQueue.length : 0
    });
});

app.post('/api/outbox/retry-failed', apiRateLimitMiddleware, checkApiSecret, async (req, res) => {
    try {
        if (!outboxQueue) {
            return res.status(503).json({ success: false, error: 'File sortante non initialisée' });
        }
        const dryRun = req.body?.dryRun !== false;
        const includeManuallyCleared = req.body?.includeManuallyCleared === true;
        const limit = req.body?.limit;
        const maxAgeHours = req.body?.maxAgeHours;

        const result = await outboxQueue.retryFailed({
            dryRun,
            includeManuallyCleared,
            limit,
            maxAgeHours,
            optOutStore
        });

        if (!dryRun && result.requeuedCount > 0) {
            console.log(
                `🔁 [Outbox] ${result.requeuedCount} message(s) en échec remis en file (pending) — rythme anti-ban actif (vagues de ${humanPacing.batchRestEvery}, >= ${Math.round(globalSendGate.minDifferentRecipientGapMs / 1000)}s, pause ${Math.round(humanPacing.batchRestMinMs / 60000)}–${Math.round(humanPacing.batchRestMaxMs / 60000)} min).`
            );
        }

        return res.json({
            success: true,
            ...result,
            pacing: {
                batchRestEvery: humanPacing.batchRestEvery,
                minRecipientGapSec: Math.round(globalSendGate.minDifferentRecipientGapMs / 1000),
                interMessageDelaySec: `${Math.round(humanPacing.minInterMessageMs / 1000)}-${Math.round(humanPacing.maxInterMessageMs / 1000)}`,
                batchRestMinutes: `${Math.round(humanPacing.batchRestMinMs / 60000)}-${Math.round(humanPacing.batchRestMaxMs / 60000)}`,
                hourlyLimit: humanPacing.hourlyLimit,
                dailyLimit: humanPacing.dailyLimit,
                activeWindowBenin: `${String(humanPacing.activeHourStart).padStart(2, '0')}h00–${String(humanPacing.activeHourEnd).padStart(2, '0')}h00 (UTC+${humanPacing.utcOffsetHours})`
            }
        });
    } catch (err) {
        console.error('❌ Erreur /api/outbox/retry-failed :', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
});

// Gestionnaire d'erreurs Express (dont erreurs CORS)
app.use((err, req, res, next) => {
    if (err?.message?.startsWith('Origine CORS non autorisée')) {
        return res.status(403).json({ error: err.message });
    }
    console.error('❌ Erreur Express :', err?.message || err);
    return res.status(500).json({ error: 'Erreur interne du serveur' });
});

// ── Séquence de démarrage ──────────────────────────────────────────────────
async function bootstrap() {
    if (!config.botSecret) {
        console.warn('⚠️ ATTENTION : WHATSAPP_BOT_SECRET n\'est pas défini. Les routes /api/* et /qr refuseront les requêtes (503) jusqu\'à sa configuration.');
    }

    dbContext = await initDatabase(config.pgConfig);
    console.log(`🗄️ Stockage : ${dbContext.status}`);

    sessionLease = new SessionLeaseManager({
        sessionId: config.sessionId,
        instanceId,
        dbContext,
        handoverWaitMs: config.deployHandoverWaitMs,
        heartbeatIntervalMs: config.leaseHeartbeatMs,
        onLeaseLost: stepDownAsSupersededInstance
    });

    optOutStore = new OptOutStore({ sessionId: config.sessionId, dbContext });
    await optOutStore.init();

    outboxQueue = new OutboxQueue({
        sessionId: config.sessionId,
        dbContext,
        sendIntervalMs: config.sendIntervalMs,
        maxRetries: config.maxQueueRetries,
        pacingController: humanPacing,
        sendGate: globalSendGate,
        optOutStore,
        sender: deliverOutboxJob,
        onJobStatus: async ({ job, status, result, error }) => {
            if (!job.providerRef) return;
            await sendWebhook({
                event: 'message_status',
                jobId: job.id,
                provider_ref: job.providerRef,
                status,
                phone: job.phone,
                jid: result?.jid || null,
                messageIds: result?.messageIds || [],
                error: error || null
            });
        }
    });
    outboxQueue.pause(); // Attendre connection === 'open' avant d'expédier
    await outboxQueue.init();

    app.listen(config.port, () => {
        console.log(`🚀 ${config.appName} WhatsApp Bot — port ${config.port} (session: ${config.sessionId}, instance: ${instanceId})`);

        if (config.renderExternalUrl && config.keepAliveEnabled) {
            const KEEP_ALIVE_INTERVAL = 9 * 60 * 1000;
            setInterval(() => {
                if (isShuttingDown) return;
                fetch(`${config.renderExternalUrl}/health`)
                    .then((r) => {
                        if (r.ok) console.log(`💓 Keep-alive ping OK (${new Date().toISOString()})`);
                    })
                    .catch(() => { });
            }, KEEP_ALIVE_INTERVAL);
            console.log(`💓 Keep-alive activé toutes les 9 min vers ${config.renderExternalUrl}/health`);
        }
    });

    // Passation propre avec l'éventuel ancien conteneur Render avant d'ouvrir la socket WhatsApp
    await sessionLease.claimOwnership();
    startConnectionWatchdog();

    await connectToWhatsApp().catch((e) => {
        console.error('⚠️ Avertissement démarrage WhatsApp :', e.message);
        scheduleReconnect({ reason: 'bootstrap_error' });
    });
}

if (require.main === module) {
    bootstrap().catch((err) => {
        console.error('❌ Échec critique au démarrage :', err);
        process.exit(1);
    });
}

module.exports = { app, bootstrap };
