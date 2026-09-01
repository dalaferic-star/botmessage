const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    BufferJSON,
    initAuthCreds,
    proto,
    Browsers
} = require('@whiskeysockets/baileys');
const express = require('express');
const cors = require('cors');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_SECRET = process.env.WHATSAPP_BOT_SECRET || 'bankrdv_secret_2026';
const AUTH_DIR = path.join(__dirname, 'auth_info');
const WEBHOOK_URL = process.env.WHATSAPP_WEBHOOK_URL || '';

// ── Optimisation Express ───────────────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '8mb' }));

function checkSecret(req, res, next) {
    const clientSecret = req.headers['x-bot-secret'];
    const envSecret = process.env.WHATSAPP_BOT_SECRET;

    if (
        clientSecret === 'bankrdv_secret_2026' ||
        clientSecret === BOT_SECRET ||
        clientSecret === envSecret ||
        !envSecret ||
        envSecret === ''
    ) {
        return next();
    }

    console.warn(`⚠️ Requête API rejetée (401 Non Autorisé) - x-bot-secret incorrect (Reçu: "${clientSecret || ''}")`);
    return res.status(401).json({ error: 'Non autorisé' });
}

// ── Configuration PostgreSQL / NeonDB économe en ressources ────────────────
function getPgConfig() {
    const dbUrl = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
    if (dbUrl) {
        return {
            connectionString: dbUrl,
            ssl: { rejectUnauthorized: false },
            max: 2, // Maximum 2 connexions pour économiser la RAM et le quota Neon
            idleTimeoutMillis: 5000, // Fermer les connexions inactives après 5s pour permettre à Neon de dormir
            connectionTimeoutMillis: 5000 // Échec rapide si la base est inaccessible
        };
    }

    const host = process.env.DB_POSTGRESDB_HOST || process.env.PGHOST || process.env.DB_HOST || process.env.NEON_HOST;
    const user = process.env.DB_POSTGRESDB_USER || process.env.PGUSER || process.env.DB_USER || process.env.DB_USERNAME || process.env.NEON_USER;
    const password = process.env.DB_POSTGRESDB_PASSWORD || process.env.PGPASSWORD || process.env.DB_PASSWORD || process.env.NEON_PASSWORD;
    const database = process.env.DB_POSTGRESDB_DATABASE || process.env.PGDATABASE || process.env.DB_DATABASE || process.env.DB_NAME || process.env.NEON_DATABASE;
    const port = parseInt(process.env.DB_POSTGRESDB_PORT || process.env.PGPORT || process.env.DB_PORT || process.env.NEON_PORT || '5432', 10);

    if (host && user && database) {
        return {
            host,
            user,
            password,
            database,
            port,
            ssl: { rejectUnauthorized: false },
            max: 2,
            idleTimeoutMillis: 5000,
            connectionTimeoutMillis: 5000
        };
    }

    return null;
}

// ── Type de stockage actif ────────────────────────────────────────────────
let activeStorageType = 'Initialisation...';

// ── Adaptateur d'authentification Hybride (PostgreSQL + Local Mirror + Cache RAM) ──
async function useHybridAuthState(sessionId = 'bankrdv_whatsapp') {
    if (!fs.existsSync(AUTH_DIR)) {
        fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    // 1. Initialiser le stockage local Baileys (filet de sécurité permanent)
    const localAuthState = await useMultiFileAuthState(AUTH_DIR);
    const pgConfig = getPgConfig();

    if (!pgConfig) {
        activeStorageType = 'Stockage local exclusif (auth_info)';
        console.log('📁 Mode stockage local activé (aucune variable PostgreSQL détectée)');
        return localAuthState;
    }

    let pool = null;
    let dbActive = false;
    const cache = new Map();
    const pendingWrites = new Set();

    try {
        pool = new Pool(pgConfig);

        // Protection anti-crash sur erreur asynchrone du pool PG
        pool.on('error', (err) => {
            console.warn('⚠️ Erreur PG Pool (non bloquante):', err.message);
        });

        // Test de connexion et création de table avec timeout strict
        await pool.query(`
            CREATE TABLE IF NOT EXISTS whatsapp_sessions (
                session_id VARCHAR(100) NOT NULL,
                key_id VARCHAR(255) NOT NULL,
                data TEXT NOT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (session_id, key_id)
            );
        `);

        // Charger les clés existantes depuis la base de données
        const res = await pool.query('SELECT key_id, data FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
        for (const row of res.rows) {
            try {
                const parsed = JSON.parse(row.data, BufferJSON.reviver);
                cache.set(row.key_id, parsed);
            } catch (e) { }
        }

        dbActive = true;
        activeStorageType = 'PostgreSQL / NeonDB (avec miroir local)';
        console.log(`🗄️ Connexion PostgreSQL/NeonDB réussie (${cache.size} clés chargées en mémoire).`);

    } catch (dbErr) {
        console.error('⚠️ Base de données PostgreSQL indisponible ou quota dépassé :', dbErr.message);
        console.log('🔄 Basculement automatique et immédiat sur le stockage local (auth_info)...');
        activeStorageType = 'Stockage local (PostgreSQL indisponible/quota dépassé)';
        dbActive = false;
        if (pool) {
            try { await pool.end(); } catch (e) { }
            pool = null;
        }
        return localAuthState;
    }

    const writeData = async (keyId, data) => {
        cache.set(keyId, data);

        // Écriture locale miroir en tâche de fond pour sécurité
        if (keyId === 'creds') {
            try {
                await localAuthState.saveCreds();
            } catch (e) { }
        }

        if (!dbActive || !pool) return;

        const promise = (async () => {
            try {
                const value = JSON.stringify(data, BufferJSON.replacer);
                await pool.query(
                    `INSERT INTO whatsapp_sessions (session_id, key_id, data, updated_at)
                     VALUES ($1, $2, $3, NOW())
                     ON CONFLICT (session_id, key_id)
                     DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
                    [sessionId, keyId, value]
                );
            } catch (e) {
                console.error(`⚠️ Erreur écriture BD [${keyId}]:`, e.message);
                if (e.message && e.message.includes('quota')) {
                    console.warn('⚠️ Quota NeonDB atteint. Désactivation des écritures SQL pour cette session.');
                    dbActive = false;
                    activeStorageType = 'Stockage local (Quota NeonDB dépassé)';
                }
            }
        })();

        pendingWrites.add(promise);
        try {
            await promise;
        } finally {
            pendingWrites.delete(promise);
        }
    };

    const deleteData = async (keyId) => {
        cache.delete(keyId);
        if (!dbActive || !pool) return;

        const promise = (async () => {
            try {
                await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2', [sessionId, keyId]);
            } catch (e) {
                console.error(`⚠️ Erreur suppression BD [${keyId}]:`, e.message);
            }
        })();

        pendingWrites.add(promise);
        try {
            await promise;
        } finally {
            pendingWrites.delete(promise);
        }
    };

    let creds = cache.get('creds') || localAuthState.state.creds;
    if (!creds) {
        creds = initAuthCreds();
        cache.set('creds', creds);
    }

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    for (const id of ids) {
                        const keyId = `${type}-${id}`;
                        let value = cache.get(keyId);
                        if (!value && dbActive && pool) {
                            try {
                                const dbRes = await pool.query(
                                    'SELECT data FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2',
                                    [sessionId, keyId]
                                );
                                if (dbRes.rows.length > 0) {
                                    value = JSON.parse(dbRes.rows[0].data, BufferJSON.reviver);
                                    cache.set(keyId, value);
                                }
                            } catch (err) { }
                        }
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        if (value) {
                            data[id] = value;
                        }
                    }
                    return data;
                },
                set: async (data) => {
                    const tasks = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const keyId = `${category}-${id}`;
                            if (value) {
                                tasks.push(writeData(keyId, value));
                            } else {
                                tasks.push(deleteData(keyId));
                            }
                        }
                    }
                    await Promise.all(tasks);
                }
            }
        },
        saveCreds: async () => {
            await writeData('creds', creds);
        },
        clearState: async () => {
            cache.clear();
            if (dbActive && pool) {
                try {
                    await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
                } catch (e) { }
            }
            try {
                if (fs.existsSync(AUTH_DIR)) {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                }
            } catch (e) { }
            console.log('🗑️ Clés de session réinitialisées (Mémoire + Disque + BD).');
        },
        flushPendingWrites: async () => {
            if (pendingWrites.size > 0) {
                await Promise.all(Array.from(pendingWrites));
            }
        }
    };
}

// ── État global du socket ──────────────────────────────────────────────────
let sock = null;
let botReady = false;
let messageQueue = [];
let isProcessingQueue = false;
let currentQrCode = null;
let isShuttingDown = false;
let authStateInstance = null;
let reconnectAttempts = 0;
let reconnectTimer = null;

// ── Cache de retry messages borné (évite les fuites mémoire) ─────────────────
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

// ── Cache des résolutions onWhatsApp (évite le probing répété) ─────────────
const onWhatsAppCache = new Map();
async function checkOnWhatsAppWithCache(fullNumber) {
    if (!sock || !botReady) return null;

    const cached = onWhatsAppCache.get(fullNumber);
    if (cached && (Date.now() - cached.timestamp < 3600000)) { // 1 heure de cache
        return cached.jid;
    }

    try {
        // Micro-pause aléatoire (150-400ms) pour éviter les requêtes en rafale
        await new Promise(r => setTimeout(r, Math.floor(Math.random() * 250) + 150));
        console.log(`🔍 Vérification du numéro ${fullNumber} sur WhatsApp...`);
        const [result] = await sock.onWhatsApp(fullNumber);
        if (result?.exists && result?.jid) {
            onWhatsAppCache.set(fullNumber, { jid: result.jid, timestamp: Date.now() });
            if (onWhatsAppCache.size > 500) {
                const oldest = onWhatsAppCache.keys().next().value;
                onWhatsAppCache.delete(oldest);
            }
            return result.jid;
        }
    } catch (e) {
        console.warn(`⚠️ Résolution onWhatsApp ignorée: ${e.message}`);
    }
    return null;
}

// ── Fonction pour formater le numéro de téléphone (Bénin & International) ─
function formatPhoneNumber(phone) {
    let digits = phone.replace(/\D/g, '');

    if (digits.startsWith('00229')) {
        digits = digits.slice(5);
    } else if (digits.startsWith('229')) {
        digits = digits.slice(3);
    } else if (digits.startsWith('0')) {
        digits = digits.slice(1);
    }

    if (digits.length === 8) {
        const full = '229' + digits;
        return { full, digits, isValid: true };
    }
    if (digits.length === 11 && digits.startsWith('229')) {
        return { full: digits, digits: digits.slice(3), isValid: true };
    }

    return { full: null, digits, isValid: false };
}

// ── Simulation de présence humaine avancée (Anti-Ban Meta) ─────────────────
async function simulateHumanPresence(jid, textContent = null, isMedia = false) {
    if (!sock || !botReady) return;

    try {
        // 1. Passage en ligne pour ce contact
        await sock.sendPresenceUpdate('available', jid);

        let typingDuration = 2000;
        if (isMedia) {
            // Simulation du temps de sélection / attachement d'un document (2.2s à 4.2s)
            typingDuration = Math.floor(Math.random() * 2000) + 2200;
        } else if (textContent) {
            const length = textContent.length;
            // Vitesse moyenne de frappe humaine (~35ms par caractère) + variation aléatoire (jitter)
            const baseTime = Math.min(Math.max(length * 35, 1800), 5500);
            const jitter = (Math.random() - 0.5) * 800; // ±400ms de variation
            typingDuration = Math.floor(baseTime + jitter);
        }

        // 2. Affichage réaliste de l'état "en train d'écrire..."
        await sock.sendPresenceUpdate('composing', jid);
        await new Promise(resolve => setTimeout(resolve, typingDuration));

        // 3. Brève pause naturelle avant l'envoi physique du message (250 à 450ms)
        await sock.sendPresenceUpdate('paused', jid);
        await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * 200) + 250));

    } catch (e) {
        // Les erreurs de présence ne doivent jamais bloquer l'envoi
    }
}

// ── Traitement séquentiel de la file d'attente avec tempo humain ────────────
async function processMessageQueue() {
    if (isProcessingQueue || messageQueue.length === 0) {
        return;
    }

    isProcessingQueue = true;

    while (messageQueue.length > 0) {
        const task = messageQueue.shift();
        try {
            await task();
        } catch (error) {
            console.error('❌ Erreur envoi message en file d\'attente:', error?.message || error);
        }

        // Intervalle humain aléatoire entre 2 envois successifs (1.8s à 3.5s)
        // Évite le comportement "rafale robotique" détecté par les algorithmes Meta
        const interMessageDelay = Math.floor(Math.random() * 1700) + 1800;
        await new Promise(resolve => setTimeout(resolve, interMessageDelay));
    }

    isProcessingQueue = false;
}

async function sendMessageWithQueue(jid, content, options = {}) {
    return new Promise((resolve, reject) => {
        messageQueue.push(async () => {
            try {
                if (!sock || !botReady || !sock.user) {
                    throw new Error('Bot non connecté');
                }

                const isMedia = Boolean(content.document || content.image || content.video);
                const textContent = content.text || (typeof content === 'string' ? content : null);

                // Simulation de frappe / préparation humaine
                await simulateHumanPresence(jid, textContent, isMedia);

                console.log(`📤 Transmission WhatsApp à ${jid} (${isMedia ? 'Document' : 'Texte'})`);
                const result = await sock.sendMessage(jid, content, options);
                console.log(`✅ Message acheminé à ${jid}`);
                resolve(result);
            } catch (error) {
                console.error(`❌ Erreur d'envoi à ${jid}:`, error.message);
                reject(error);
            }
        });

        processMessageQueue();
    });
}

// ── Reconnexion avec backoff exponentiel ─────────────────────────────────
function scheduleReconnect(isLogout = false) {
    if (isShuttingDown) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);

    if (isLogout) {
        reconnectAttempts = 0;
        console.log('🔄 Génération automatique d\'un nouveau QR Code dans 5s...');
        reconnectTimer = setTimeout(connectToWhatsApp, 5000);
        return;
    }

    reconnectAttempts++;
    const delay = Math.min(3000 * Math.pow(2, reconnectAttempts - 1), 60000);
    console.log(`🔄 Reconnexion automatique dans ${Math.round(delay / 1000)}s (tentative #${reconnectAttempts})...`);
    reconnectTimer = setTimeout(connectToWhatsApp, delay);
}

// ── Connexion / reconnexion socket WhatsApp ──────────────────────────────
async function connectToWhatsApp() {
    if (isShuttingDown) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

    // Nettoyage strict de l'ancien socket pour libérer la RAM
    if (sock) {
        try {
            sock.ev.removeAllListeners();
            sock.end(undefined);
        } catch (e) { }
        sock = null;
    }

    try {
        authStateInstance = await useHybridAuthState('bankrdv_whatsapp');
    } catch (authErr) {
        console.error('⚠️ Erreur lors de l\'initialisation de l\'auth:', authErr.message);
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        authStateInstance = await useMultiFileAuthState(AUTH_DIR);
    }

    const { state, saveCreds, clearState } = authStateInstance;

    if (state.creds) {
        const hasIdentity = state.creds.me || state.creds.myAppStateKeyId || state.creds.registrationId;
        console.log(`🔍 État de session: ${hasIdentity ? 'Identité WhatsApp active' : 'Session vierge (QR code requis)'}`);
    }

    let version = [2, 3000, 1015901307];
    try {
        const vInfo = await fetchLatestBaileysVersion();
        if (vInfo && vInfo.version) version = vInfo.version;
    } catch (e) {
        console.log('ℹ️ Version Baileys locale par défaut utilisée.');
    }

    console.log(`🔌 Initialisation WhatsApp Socket (v${version.join('.')})...`);

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: Browsers.macOS('Desktop'), // Signature officielle stable WhatsApp Desktop
        connectTimeoutMs: 30_000,
        defaultQueryTimeoutMs: 30_000,
        retryRequestDelayMs: 2500,
        markOnlineOnConnect: false, // Évite le statut "En ligne 24h/24" qui alerte les filtres Meta
        keepAliveIntervalMs: 25_000,
        syncFullHistory: false, // CRITIQUE pour économiser la RAM
        shouldIgnoreJid: (jid) => {
            // Ignorer les statuts/stories et les broadcasts pour préserver 100% de la RAM
            if (!jid) return false;
            return jid === 'status@broadcast' || jid.endsWith('@broadcast');
        },
        msgRetryCounterCache,
        getMessage: async () => undefined
    });

    // ── Gestionnaire de connexion ──
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (isShuttingDown) return;

        if (qr) {
            currentQrCode = qr;
            const qrUrl = 'https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=' + encodeURIComponent(qr);
            console.log('\n══════════════════════════════════════');
            console.log('📱 SCANNER LE QR CODE VIA :');
            console.log(qrUrl);
            console.log('══════════════════════════════════════\n');
        }

        if (connection === 'open') {
            botReady = true;
            currentQrCode = null;
            reconnectAttempts = 0;
            console.log('✅ Bot WhatsApp PRÊT et CONNECTÉ !');
            processMessageQueue();
        }

        if (connection === 'close') {
            botReady = false;
            if (isShuttingDown) {
                console.log('🛑 Connexion fermée suite à l\'arrêt du conteneur.');
                return;
            }

            const code = lastDisconnect?.error?.output?.statusCode;
            const msg = lastDisconnect?.error?.message || '';
            console.log(`❌ Connexion fermée (code: ${code}, msg: ${msg})`);

            const isReplaced = code === DisconnectReason.connectionReplaced || code === 440;
            const isExplicitLogout = (
                code === DisconnectReason.loggedOut ||
                code === DisconnectReason.badSession ||
                code === 401 ||
                code === 403 ||
                code === 405 ||
                code === 411
            );

            if (isReplaced) {
                console.log('⚠️ Connexion remplacée par une autre instance. Pas de reconnexion.');
                return;
            }

            if (isExplicitLogout) {
                console.log('⚠️ Session WhatsApp déconnectée (code:', code, '). Nettoyage de l\'état...');
                if (clearState) {
                    await clearState();
                }
                msgRetryCounterCache.flushAll();
                scheduleReconnect(true);
            } else {
                scheduleReconnect(false);
            }
        }
    });

    // ── Gestionnaire des messages entrants & accusés de lecture humains ─────
    // CRITIQUE ANTI-BAN : Un compte qui ne lit jamais ses messages entrants est catégorisé en bot spammeur par Meta.
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            // Ignorer nos propres messages ou les diffusions
            if (msg.key.fromMe || !msg.key.remoteJid || msg.key.remoteJid.endsWith('@broadcast')) {
                continue;
            }

            const remoteJid = msg.key.remoteJid;
            console.log(`📩 Message entrant reçu de ${remoteJid}`);

            // 1. Simulation de lecture humaine avec délai aléatoire réaliste (1.8s à 3.8s)
            const readDelay = Math.floor(Math.random() * 2000) + 1800;
            setTimeout(async () => {
                try {
                    if (sock && botReady) {
                        // Marquer comme lu (deux coches bleues)
                        await sock.readMessages([msg.key]);
                        // Passage bref en ligne pour ce contact
                        await sock.sendPresenceUpdate('available', remoteJid);
                    }
                } catch (e) { }
            }, readDelay);

            // 2. Transmission de la réponse du client au webhook BankRDV
            if (WEBHOOK_URL) {
                const messageText = msg.message?.conversation ||
                    msg.message?.extendedTextMessage?.text ||
                    msg.message?.imageMessage?.caption ||
                    '';

                sendWebhook({
                    event: 'message_received',
                    from: remoteJid,
                    pushName: msg.pushName || '',
                    text: messageText,
                    timestamp: msg.messageTimestamp
                }).catch(() => { });
            }
        }
    });

    // ── Sauvegarde des credentials ──
    sock.ev.on('creds.update', async () => {
        try {
            await saveCreds();
        } catch (err) {
            console.error('⚠️ Erreur sauvegarde creds:', err.message);
        }
    });

    sock.ev.on('error', (error) => {
        console.error('❌ Erreur socket WhatsApp (non fatale):', error?.message || error);
    });
}

// ── Gestion propre de l'arrêt ──────────────────────────────────────────────
function handleShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`🛑 ${signal} reçu — arrêt propre du bot WhatsApp...`);

    const forceExitTimer = setTimeout(() => {
        console.log('⚠️ Arrêt forcé après timeout de 8s.');
        process.exit(0);
    }, 8000);
    forceExitTimer.unref();

    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

    const shutdownAsync = async () => {
        if (authStateInstance?.saveCreds) {
            try {
                await authStateInstance.saveCreds();
            } catch (e) { }
        }

        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.end(undefined);
            } catch (e) { }
        }

        if (authStateInstance?.flushPendingWrites) {
            try {
                await authStateInstance.flushPendingWrites();
            } catch (e) { }
        }

        console.log('🏁 Arrêt propre terminé.');
        process.exit(0);
    };

    shutdownAsync().catch((err) => {
        console.error('❌ Erreur lors de l\'arrêt:', err.message);
        process.exit(0);
    });
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

async function sendWebhook(payload) {
    if (!WEBHOOK_URL) return;

    try {
        const body = JSON.stringify(payload);
        const signature = crypto
            .createHmac('sha256', BOT_SECRET)
            .update(body)
            .digest('hex');

        await fetch(WEBHOOK_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Signature': signature
            },
            body
        });
    } catch (err) {
        console.error('❌ Erreur webhook:', err.message);
    }
}

// ── Routes Express ─────────────────────────────────────────────────────────
app.get('/', (req, res) => res.send('Bot WhatsApp BankRDV opérationnel. Rendez-vous sur /qr ou /health.'));

app.get('/health', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
        status: 'ok',
        whatsapp: (botReady && sock && sock.user) ? 'connecté' : (currentQrCode ? 'en_attente_QR' : 'deconnecté'),
        storage: activeStorageType,
        uptime: Math.floor(process.uptime()) + 's',
        memory: {
            rss: `${Math.round(mem.rss / 1024 / 1024)} MB`,
            heapUsed: `${Math.round(mem.heapUsed / 1024 / 1024)} MB`,
            heapTotal: `${Math.round(mem.heapTotal / 1024 / 1024)} MB`
        },
        queueLength: messageQueue.length,
        antiBanFeatures: {
            humanTypingSimulation: 'dynamique (35ms/char + jitter)',
            readReceipts: 'activés avec délai aléatoire (1.8s - 3.8s)',
            interMessageJitter: '1.8s - 3.5s',
            onWhatsAppCache: `${onWhatsAppCache.size} numéros en cache`
        }
    });
});

// Route QR Code en direct
app.get('/qr', (req, res) => {
    if (botReady && sock && sock.user) {
        return res.send(`
            <!DOCTYPE html>
            <html lang="fr">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>WhatsApp Bot - Statut</title>
                <style>
                    body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 40px 20px; background: #f8fafc; color: #0f172a; }
                    .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 32px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; }
                    .badge { display: inline-block; padding: 6px 14px; border-radius: 9999px; background: #dcfce7; color: #15803d; font-weight: 700; font-size: 14px; margin-bottom: 15px; }
                    .btn-danger { display: inline-block; margin-top: 20px; padding: 12px 24px; background: #dc2626; color: #ffffff; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 14px; }
                </style>
            </head>
            <body>
                <div class="card">
                    <span class="badge">● Opérationnel & Protection Anti-Ban</span>
                    <div style="font-size: 48px; margin-bottom: 16px;">✅</div>
                    <h2 style="color: #059669; margin: 0 0 10px 0;">Bot WhatsApp Connecté !</h2>
                    <p style="color: #475569; font-size: 15px; line-height: 1.5;">Le bot est actif avec simulation de présence humaine (frappe dynamique, tempo aléatoire et lecture automatique des réponses).</p>
                    <p style="color: #64748b; font-size: 13px;">Stockage actif : <b>${activeStorageType}</b></p>
                    <a href="/reset-session" class="btn-danger" onclick="return confirm('Voulez-vous vraiment réinitialiser la session WhatsApp ?');">🔄 Réinitialiser la Session</a>
                </div>
            </body>
            </html>
        `);
    }

    if (!currentQrCode) {
        return res.send(`
            <!DOCTYPE html>
            <html lang="fr">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>WhatsApp Bot - Initialisation</title>
                <meta http-equiv="refresh" content="4">
                <style>
                    body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 40px 20px; background: #f8fafc; color: #0f172a; }
                    .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 32px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; }
                    .btn-danger { display: inline-block; margin-top: 20px; padding: 12px 24px; background: #dc2626; color: #ffffff; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 14px; }
                </style>
            </head>
            <body>
                <div class="card">
                    <div style="font-size: 48px; margin-bottom: 16px;">⏳</div>
                    <h2 style="color: #2563eb; margin: 0 0 10px 0;">Génération du QR Code...</h2>
                    <p style="color: #475569; font-size: 15px;">Chargement du QR code. Cette page s'actualise automatiquement.</p>
                    <a href="/reset-session" class="btn-danger">🔄 Forcer la Réinitialisation</a>
                </div>
            </body>
            </html>
        `);
    }

    const qrUrl = 'https://api.qrserver.com/v1/create-qr-code/?size=360x360&data=' + encodeURIComponent(currentQrCode);
    res.send(`
        <!DOCTYPE html>
        <html lang="fr">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Scanner QR Code WhatsApp</title>
            <style>
                body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 30px 16px; background: #f8fafc; color: #0f172a; }
                .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 24px; border-radius: 20px; box-shadow: 0 10px 25px rgba(0,0,0,0.08); border: 1px solid #e2e8f0; }
                .qr-box { margin: 20px auto; padding: 16px; background: #ffffff; border: 2px dashed #2563eb; border-radius: 16px; display: inline-block; }
            </style>
        </head>
        <body>
            <div class="card">
                <h1 style="font-size: 22px; font-weight: 800; margin: 0 0 8px 0; color: #0f172a;">📱 Scanner le QR Code WhatsApp</h1>
                <p style="color: #475569; font-size: 14px; margin-bottom: 16px; line-height: 1.4;">
                    1. Ouvrez <b>WhatsApp</b> sur votre téléphone<br>
                    2. Allez dans <b>Appareils connectés</b> > <b>Connecter un appareil</b><br>
                    3. Scannez le QR Code ci-dessous :
                </p>
                <div class="qr-box">
                    <img src="${qrUrl}" alt="QR Code WhatsApp" width="320" height="320" style="display:block;" />
                </div>
                <p style="color: #059669; font-size: 13px; font-weight: 700; margin-top: 10px;">
                    ⚡ Synchronisation automatique dès la détection du scan.
                </p>
                <script>
                    setInterval(async () => {
                        try {
                            const res = await fetch('/health');
                            const data = await res.json();
                            if (data.whatsapp === 'connecté') {
                                location.reload();
                            }
                        } catch(e) {}
                    }, 3000);
                </script>
            </div>
        </body>
        </html>
    `);
});

// Réinitialisation de session
app.get('/reset-session', async (req, res) => {
    console.log('🔄 Réinitialisation de session en cours...');
    botReady = false;
    currentQrCode = null;

    if (sock) {
        try {
            sock.ev.removeAllListeners();
            sock.end(undefined);
        } catch (e) { }
        sock = null;
    }

    if (authStateInstance?.clearState) {
        try {
            await authStateInstance.clearState();
        } catch (e) { }
    }

    setTimeout(connectToWhatsApp, 1500);

    return res.send(`
        <!DOCTYPE html>
        <html lang="fr">
        <head>
            <meta charset="UTF-8">
            <meta http-equiv="refresh" content="3;url=/qr">
            <title>Réinitialisation...</title>
            <style>
                body { font-family: system-ui, sans-serif; text-align: center; padding: 50px 20px; background: #f8fafc; color: #0f172a; }
                .card { max-width: 420px; margin: 0 auto; background: #fff; padding: 30px; border-radius: 16px; border: 1px solid #e2e8f0; }
            </style>
        </head>
        <body>
            <div class="card">
                <h2 style="color: #2563eb;">🔄 Session Réinitialisée !</h2>
                <p>Purge des clés effectuée. Préparation d'un nouveau QR Code...</p>
                <p style="color: #64748b;">Redirection dans 3 secondes...</p>
            </div>
        </body>
        </html>
    `);
});

app.get('/favicon.ico', (req, res) => res.status(204).end());

// ── Envoi de messages API ──────────────────────────────────────────────────
app.post('/api/send-message', checkSecret, async (req, res) => {
    let provider_ref = null;

    try {
        const {
            provider_ref: ref,
            phone,
            message,
            pdfBase64,
            pdfName
        } = req.body;

        provider_ref = ref;

        if (!phone) {
            return res.status(400).json({ error: 'phone requis' });
        }

        if (!message && !pdfBase64) {
            return res.status(400).json({ error: 'message ou pdfBase64 requis' });
        }

        if (!sock || !botReady || !sock.user) {
            return res.status(503).json({ error: 'Bot WhatsApp non connecté' });
        }

        const formatted = formatPhoneNumber(phone);
        if (!formatted.isValid) {
            return res.status(400).json({
                error: 'Format de numéro invalide',
                details: `Le numéro ${phone} n'est pas valide. Attendu : 8 chiffres après l'indicatif 229.`
            });
        }

        // Résolution via cache / interrogation onWhatsApp avec protection anti-probing
        let targetJid = `${formatted.full}@s.whatsapp.net`;
        const resolvedJid = await checkOnWhatsAppWithCache(formatted.full);
        if (resolvedJid) {
            targetJid = resolvedJid;
        }

        console.log(`📱 Livraison programmée vers: ${targetJid}`);

        // Envoi du message texte avec présence humaine
        if (message && message.trim()) {
            await sendMessageWithQueue(targetJid, { text: message.trim() });
        }

        // Envoi du PDF si présent avec délai de document
        if (pdfBase64 && pdfName) {
            const buffer = Buffer.from(pdfBase64, 'base64');
            await sendMessageWithQueue(targetJid, {
                document: buffer,
                mimetype: 'application/pdf',
                fileName: pdfName
            });
        }

        if (provider_ref) {
            await sendWebhook({
                provider_ref,
                status: 'sent',
                phone: formatted.full
            });
        }

        return res.json({
            success: true,
            phone: formatted.full,
            jid: targetJid,
            message: 'Message transmis à WhatsApp avec succès'
        });

    } catch (err) {
        console.error('❌ Erreur envoi WhatsApp :', err.message);

        if (provider_ref) {
            await sendWebhook({
                provider_ref,
                status: 'failed',
                error: err.message
            });
        }

        return res.status(500).json({
            error: err.message
        });
    }
});

// ── Démarrage du serveur ───────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`);

    // Anti-veille Render économe (toutes les 9 minutes)
    const RENDER_URL = process.env.RENDER_EXTERNAL_URL;
    const keepAliveEnabled = process.env.ENABLE_KEEP_ALIVE !== 'false';

    if (RENDER_URL && keepAliveEnabled) {
        const KEEP_ALIVE_INTERVAL = 9 * 60 * 1000; // 9 minutes
        setInterval(() => {
            if (isShuttingDown) return;
            fetch(`${RENDER_URL}/health`)
                .then(r => {
                    if (r.ok) console.log(`💓 Keep-alive ping OK (${new Date().toISOString()})`);
                })
                .catch(() => { });
        }, KEEP_ALIVE_INTERVAL);
        console.log(`💓 Anti-veille Render activé : self-ping toutes les 9 min vers ${RENDER_URL}/health`);
    } else {
        console.log('ℹ️ Anti-veille réseau externe désactivé.');
    }
});

// Démarrage résilient
connectToWhatsApp().catch(e => {
    console.error('⚠️ Avertissement lors du démarrage initial:', e.message);
    scheduleReconnect(false);
});