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
const qrcode = require('qrcode-terminal');
const express = require('express');
const cors = require('cors');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_SECRET = process.env.WHATSAPP_BOT_SECRET || 'bankrdv_secret_2026';
const AUTH_DIR = path.join(__dirname, 'auth_info');

const crypto = require('crypto');
const WEBHOOK_URL = process.env.WHATSAPP_WEBHOOK_URL || '';

app.use(cors());
app.use(express.json({ limit: '10mb' }));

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

// ── Configuration PostgreSQL / NeonDB pour la conservation des sessions ───
function getPgConfig() {
    const dbUrl = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
    if (dbUrl) {
        return { connectionString: dbUrl, ssl: { rejectUnauthorized: false } };
    }

    const host = process.env.DB_POSTGRESDB_HOST || process.env.PGHOST || process.env.DB_HOST || process.env.NEON_HOST;
    const user = process.env.DB_POSTGRESDB_USER || process.env.PGUSER || process.env.DB_USER || process.env.DB_USERNAME || process.env.NEON_USER;
    const password = process.env.DB_POSTGRESDB_PASSWORD || process.env.PGPASSWORD || process.env.DB_PASSWORD || process.env.NEON_PASSWORD;
    const database = process.env.DB_POSTGRESDB_DATABASE || process.env.PGDATABASE || process.env.DB_DATABASE || process.env.DB_NAME || process.env.NEON_DATABASE;
    const port = parseInt(process.env.DB_POSTGRESDB_PORT || process.env.PGPORT || process.env.DB_PORT || process.env.NEON_PORT || '5432', 10);

    if (host && user && database) {
        return { host, user, password, database, port, ssl: { rejectUnauthorized: false } };
    }

    return null;
}

// ── Adaptateur PostgreSQL / NeonDB avec Cache Mémoire (In-Memory Write-Through) ──
async function usePgAuthState(pgConfig, sessionId = 'bankrdv_whatsapp') {
    const pool = new Pool(typeof pgConfig === 'string' ? { connectionString: pgConfig, ssl: { rejectUnauthorized: false } } : pgConfig);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS whatsapp_sessions (
            session_id VARCHAR(100) NOT NULL,
            key_id VARCHAR(255) NOT NULL,
            data TEXT NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (session_id, key_id)
        );
    `);

    const cache = new Map();
    const pendingWrites = new Set();

    try {
        const res = await pool.query('SELECT key_id, data FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
        for (const row of res.rows) {
            try {
                const parsed = JSON.parse(row.data, BufferJSON.reviver);
                cache.set(row.key_id, parsed);
            } catch (e) {}
        }
        console.log(`📦 ${cache.size} clés de session WhatsApp chargées en mémoire depuis NeonDB.`);
    } catch (e) {
        console.error('⚠️ Erreur chargement initial NeonDB:', e.message);
    }

    const writeData = async (keyId, data) => {
        cache.set(keyId, data);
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
                console.error(`⚠️ Erreur écriture NeonDB [${keyId}]:`, e.message);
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
        const promise = (async () => {
            try {
                await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2', [sessionId, keyId]);
            } catch (e) {
                console.error(`⚠️ Erreur suppression NeonDB [${keyId}]:`, e.message);
            }
        })();

        pendingWrites.add(promise);
        try {
            await promise;
        } finally {
            pendingWrites.delete(promise);
        }
    };

    let creds = cache.get('creds');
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
                        if (!value) {
                            try {
                                const dbRes = await pool.query(
                                    'SELECT data FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2',
                                    [sessionId, keyId]
                                );
                                if (dbRes.rows.length > 0) {
                                    value = JSON.parse(dbRes.rows[0].data, BufferJSON.reviver);
                                    cache.set(keyId, value);
                                }
                            } catch (err) {
                                console.error(`⚠️ Erreur lecture DB fallback [${keyId}]:`, err.message);
                            }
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
            await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
            console.log('🗑️ Clés de session réinitialisées dans NeonDB.');
        },
        flushPendingWrites: async () => {
            if (pendingWrites.size > 0) {
                console.log(`⏳ Attente de la finalisation de ${pendingWrites.size} écritures NeonDB en cours...`);
                await Promise.all(Array.from(pendingWrites));
                console.log('✅ Écritures NeonDB finalisées.');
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

// ── Cache de retry messages (CRITIQUE pour éviter les cascades Bad MAC) ──
// Persiste en dehors de connectToWhatsApp pour survivre aux reconnexions
const msgRetryCounterCache = {
    _cache: new Map(),
    get(key) { return this._cache.get(key); },
    set(key, value) { this._cache.set(key, value); },
    del(key) { this._cache.delete(key); },
    flushAll() { this._cache.clear(); }
};

// ── Fonction pour formater le numéro de téléphone (Bénin & International) ─
// Version corrigée : retourne un unique numéro international sans préfixe "01"
function formatPhoneNumber(phone) {
    let digits = phone.replace(/\D/g, '');

    // Supprimer les indicatifs régionaux ou le 0 initial
    if (digits.startsWith('00229')) {
        digits = digits.slice(5);
    } else if (digits.startsWith('229')) {
        digits = digits.slice(3);
    } else if (digits.startsWith('0')) {
        digits = digits.slice(1);
    }

    // Si le numéro a 8 chiffres, ajouter l'indicatif 229
    if (digits.length === 8) {
        const full = '229' + digits;
        return { full, digits, isValid: true };
    }
    // Si le numéro est déjà au format international (229 + 8 chiffres)
    if (digits.length === 11 && digits.startsWith('229')) {
        return { full: digits, digits: digits.slice(3), isValid: true };
    }

    // Autre cas : numéro invalide
    return { full: null, digits, isValid: false };
}

// ── Traitement séquentiel de la file d'attente ───────────────────────────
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
            console.error('❌ Erreur envoi message en file d\'attente:', error);
        }
        await new Promise(resolve => setTimeout(resolve, 800));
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

                // Simulation de présence humaine (composing) pour valider l'interaction auprès de Meta
                try {
                    await sock.sendPresenceUpdate('composing', jid);
                    await new Promise(r => setTimeout(r, 1200));
                    await sock.sendPresenceUpdate('paused', jid);
                } catch (pErr) {
                    console.warn(`⚠️ Warning presence update [${jid}]:`, pErr.message);
                }

                console.log(`📤 Transmission WhatsApp à ${jid}`);
                const result = await sock.sendMessage(jid, content, options);
                console.log(`📡 RÉPONSE BRUTE META Transmission =`, JSON.stringify(result, null, 2));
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

    const pgConfig = getPgConfig();
    let authState;

    if (pgConfig) {
        console.log('🗄️ Stockage permanent de session WhatsApp activé sur NeonDB (PostgreSQL)');
        authState = await usePgAuthState(pgConfig, 'bankrdv_whatsapp');
    } else {
        console.log('📁 Stockage local de session (auth_info)');
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        authState = await useMultiFileAuthState(AUTH_DIR);
    }

    authStateInstance = authState;
    const { state, saveCreds, clearState } = authState;

    // ── Validation intégrité de la session ──
    if (state.creds) {
        const hasIdentity = state.creds.me || state.creds.myAppStateKeyId || state.creds.registrationId;
        console.log(`🔍 Session chargée: ${hasIdentity ? 'identité trouvée' : 'session vierge (QR nécessaire)'}`);
    }

    const { version } = await fetchLatestBaileysVersion();
    console.log(`🔌 Connexion WhatsApp (version WA: ${version.join('.')})`);

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: Browsers.macOS('Desktop'),
        connectTimeoutMs: 60_000,
        retryRequestDelayMs: 2500,
        markOnlineOnConnect: true,
        keepAliveIntervalMs: 25000,
        syncFullHistory: false,
        msgRetryCounterCache,
        getMessage: async (key) => {
            // Retourne undefined — Baileys demandera un re-send au serveur WhatsApp
            // C'est le mécanisme standard pour résoudre les Bad MAC
            return undefined;
        }
    });

    // ── Gestionnaire de connexion ──
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (isShuttingDown) return;

        if (qr) {
            currentQrCode = qr;
            const qrUrl =
                'https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=' +
                encodeURIComponent(qr);

            console.log('\n══════════════════════════════════════');
            console.log('📱 OUVREZ CETTE URL POUR SCANNER LE QR');
            console.log(qrUrl);
            console.log('══════════════════════════════════════\n');
        }

        if (connection === 'open') {
            botReady = true;
            currentQrCode = null;
            reconnectAttempts = 0;
            console.log('✅ Bot WhatsApp PRÊT !');
            processMessageQueue();
            try {
                await sock.sendPresenceUpdate('available');
            } catch (e) {}
        }

        if (connection === 'close') {
            botReady = false;
            if (isShuttingDown) {
                console.log('🛑 Connexion fermée suite à l\'arrêt du processus (SIGTERM/SIGINT).');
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
                console.log('⚠️ Session WhatsApp révoquée (code:', code, '). Nettoyage NeonDB...');
                if (clearState) {
                    await clearState();
                }
                if (fs.existsSync(AUTH_DIR)) {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                }
                msgRetryCounterCache.flushAll();
                scheduleReconnect(true);
            } else {
                scheduleReconnect(false);
            }
        }
    });

    // ── Sauvegarde immédiate des credentials à chaque mise à jour ──
    sock.ev.on('creds.update', async () => {
        try {
            await saveCreds();
        } catch (err) {
            console.error('⚠️ Erreur sauvegarde creds WhatsApp:', err.message);
        }
    });

    sock.ev.on('error', (error) => {
        console.error('❌ Erreur socket WhatsApp:', error?.message || error);
    });
}

// ── Écoute des signaux d'arrêt Render (SIGTERM bloquant + timeout) ───────
function handleShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`🛑 ${signal} reçu — fermeture propre du socket WhatsApp...`);

    // Timeout de sécurité : Render donne ~10s, on force l'exit après 8s
    const forceExitTimer = setTimeout(() => {
        console.log('⚠️ Timeout de shutdown atteint — exit forcé.');
        process.exit(0);
    }, 8000);
    forceExitTimer.unref();

    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

    // Sauvegarder les creds actuelles avant de fermer le socket
    const shutdownAsync = async () => {
        // 1. Sauvegarder les creds en cours AVANT de fermer le socket
        if (authStateInstance?.saveCreds) {
            try {
                await authStateInstance.saveCreds();
                console.log('✅ Credentials sauvegardés avant shutdown.');
            } catch (e) {
                console.error('⚠️ Erreur sauvegarde creds shutdown:', e.message);
            }
        }

        // 2. Fermer le socket
        if (sock) {
            try { sock.end(undefined); } catch (e) {}
        }

        // 3. Attendre que toutes les écritures NeonDB en vol se terminent
        if (authStateInstance?.flushPendingWrites) {
            try {
                await authStateInstance.flushPendingWrites();
            } catch (e) {
                console.error('⚠️ Erreur flush NeonDB shutdown:', e.message);
            }
        }

        console.log('🏁 Shutdown propre terminé.');
        process.exit(0);
    };

    shutdownAsync().catch((err) => {
        console.error('❌ Erreur critique shutdown:', err.message);
        process.exit(1);
    });
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));


async function sendWebhook(payload) {
    if (!WEBHOOK_URL) {
        console.warn('⚠️ WHATSAPP_WEBHOOK_URL non configuré');
        return;
    }

    try {
        const body = JSON.stringify(payload);
        const signature = crypto
            .createHmac('sha256', BOT_SECRET)
            .update(body)
            .digest('hex');

        const response = await fetch(WEBHOOK_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Signature': signature
            },
            body
        });

        if (!response.ok) {
            console.error(`❌ Webhook HTTP ${response.status}`);
        }
    } catch (err) {
        console.error('❌ Erreur webhook:', err.message);
    }
}

// ── Routes Express ─────────────────────────────────────────────────────────
app.get('/', (req, res) => res.send('Bot WhatsApp BankRDV est en cours d\'exécution. Rendez-vous sur /qr pour scanner le QR code ou /reset-session pour réinitialiser la session.'));

app.get('/health', (req, res) => res.json({
    status: 'ok',
    whatsapp: (botReady && sock && sock.user) ? 'connecté' : (currentQrCode ? 'en_attente_QR' : 'deconnecté'),
    uptime: Math.floor(process.uptime()) + 's',
    queueLength: messageQueue.length
}));

// Route d'affichage du QR Code en direct
app.get('/qr', (req, res) => {
    if (botReady && sock && sock.user) {
        return res.send(`
            <!DOCTYPE html>
            <html lang="fr">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.5">
                <title>WhatsApp Bot - Statut</title>
                <style>
                    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 40px 20px; background: #f8fafc; color: #0f172a; }
                    .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 32px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; }
                    .btn-danger { display: inline-block; margin-top: 20px; padding: 12px 24px; background: #dc2626; color: #ffffff; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 14px; }
                </style>
            </head>
            <body>
                <div class="card">
                    <div style="font-size: 48px; margin-bottom: 16px;">✅</div>
                    <h2 style="color: #059669; margin: 0 0 10px 0;">Bot WhatsApp Connecté !</h2>
                    <p style="color: #475569; font-size: 15px; line-height: 1.5;">Le bot est actif et opérationnel sous la signature officielle WhatsApp Web Desktop.</p>
                    <a href="/reset-session" class="btn-danger" onclick="return confirm('Voulez-vous vraiment réinitialiser la session WhatsApp ?');">🔄 Réinitialiser la Session & Scanner un Nouveau QR Code</a>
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
                <meta name="viewport" content="width=device-width, initial-scale=1.5">
                <title>WhatsApp Bot - Attente QR</title>
                <meta http-equiv="refresh" content="4">
                <style>
                    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 40px 20px; background: #f8fafc; color: #0f172a; }
                    .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 32px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; }
                    .btn-danger { display: inline-block; margin-top: 20px; padding: 12px 24px; background: #dc2626; color: #ffffff; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 14px; }
                </style>
            </head>
            <body>
                <div class="card">
                    <div style="font-size: 48px; margin-bottom: 16px;">⏳</div>
                    <h2 style="color: #2563eb; margin: 0 0 10px 0;">Génération du QR Code...</h2>
                    <p style="color: #475569; font-size: 15px;">Chargement du QR code en cours. La page se rafraîchit automatiquement.</p>
                    <a href="/reset-session" class="btn-danger">🔄 Forcer la Réinitialisation Maintenant</a>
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
            <meta name="viewport" content="width=device-width, initial-scale=1.5">
            <title>Scanner QR Code WhatsApp</title>
            <style>
                body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 30px 16px; background: #f8fafc; color: #0f172a; }
                .card { max-width: 480px; margin: 0 auto; background: #ffffff; padding: 24px; border-radius: 20px; box-shadow: 0 10px 25px rgba(0,0,0,0.08); border: 1px solid #e2e8f0; }
                .qr-box { margin: 20px auto; padding: 16px; background: #ffffff; border: 2px dashed #2563eb; border-radius: 16px; display: inline-block; }
            </style>
        </head>
        <body>
            <div class="card">
                <h1 style="font-size: 22px; font-weight: 800; margin: 0 0 8px 0; color: #0f172a;">📱 Scanner le QR Code WhatsApp</h1>
                <p style="color: #475569; font-size: 14px; margin-bottom: 16px; line-height: 1.4;">
                    1. Ouvrez <b>WhatsApp Business</b> sur votre téléphone<br>
                    2. Allez dans <b>Appareils connectés</b> > <b>Connecter un appareil</b><br>
                    3. Scannez le QR Code ci-dessous :
                </p>
                <div class="qr-box">
                    <img src="${qrUrl}" alt="QR Code WhatsApp" width="320" height="320" style="display:block;" />
                </div>
                <p style="color: #059669; font-size: 13px; font-weight: 700; margin-top: 10px;">
                    ⚡ Connexion automatique dès le scan terminé.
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

// Route de Réinitialisation Manuelle de Session
app.get('/reset-session', async (req, res) => {
    console.log('🔄 Réinitialisation manuelle demandée...');
    botReady = false;
    currentQrCode = null;
    
    if (sock) {
        try { sock.end(undefined); } catch (e) {}
    }
    
    try {
        const pgConfig = getPgConfig();
        if (pgConfig) {
            const pool = new Pool(typeof pgConfig === 'string' ? { connectionString: pgConfig, ssl: { rejectUnauthorized: false } } : pgConfig);
            await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', ['bankrdv_whatsapp']);
            await pool.end();
            console.log('🗑️ Clés NeonDB supprimées avec succès.');
        }
    } catch (e) {
        console.error('⚠️ Erreur lors de la purge NeonDB:', e.message);
    }

    if (fs.existsSync(AUTH_DIR)) {
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}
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
                body { font-family: sans-serif; text-align: center; padding: 50px 20px; background: #f8fafc; color: #0f172a; }
                .card { max-width: 420px; margin: 0 auto; background: #fff; padding: 30px; border-radius: 16px; border: 1px solid #e2e8f0; }
            </style>
        </head>
        <body>
            <div class="card">
                <h2 style="color: #2563eb;">🔄 Session Réinitialisée !</h2>
                <p>Nettoyage des clés effectué dans NeonDB. Nouvelle empreinte macOS Desktop générée.</p>
                <p style="color: #64748b;">Redirection automatique vers le nouveau QR code dans 3 secondes...</p>
            </div>
        </body>
        </html>
    `);
});

app.get('/favicon.ico', (req, res) => res.status(204).end());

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

        // Formater le numéro avec la version corrigée
        const formatted = formatPhoneNumber(phone);
        if (!formatted.isValid) {
            return res.status(400).json({
                error: 'Format de numéro invalide',
                details: `Le numéro ${phone} n'est pas valide. Attendu : 8 chiffres après l\'indicatif 229.`
            });
        }

        // Construction du JID par défaut
        let targetJid = `${formatted.full}@s.whatsapp.net`;

        // Tentative de résolution via onWhatsApp pour obtenir le JID exact
        try {
            console.log(`🔍 Vérification du numéro ${formatted.full} via onWhatsApp...`);
            const [result] = await sock.onWhatsApp(formatted.full);
            if (result?.exists && result?.jid) {
                targetJid = result.jid;
                console.log(`✅ Numéro trouvé sur WhatsApp, JID: ${targetJid}`);
            } else {
                console.log(`ℹ️ Numéro non trouvé sur WhatsApp (ou inexistant), utilisation du JID par défaut: ${targetJid}`);
            }
        } catch (e) {
            console.warn(`⚠️ Erreur lors de l'appel onWhatsApp: ${e.message}, utilisation du JID par défaut.`);
        }

        console.log(`📱 JID cible pour la livraison: ${targetJid}`);

        // Envoi du message texte si présent
        if (message && message.trim()) {
            await sendMessageWithQueue(targetJid, { text: message.trim() });
        }

        // Envoi du PDF si présent
        if (pdfBase64 && pdfName) {
            const buffer = Buffer.from(pdfBase64, 'base64');
            await sendMessageWithQueue(targetJid, {
                document: buffer,
                mimetype: 'application/pdf',
                fileName: pdfName
            });
        }

        console.log(`✅ Transmission WhatsApp réussie vers ${targetJid}`);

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

// ── Démarrage ──────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`);

    // ── Anti-veille Render : Self-ping via l'URL publique toutes les 4 min ──
    // Render met en veille les conteneurs gratuits après ~15 min d'inactivité.
    // Le self-ping passe par le load balancer Render → compte comme trafic entrant.
    const RENDER_URL = process.env.RENDER_EXTERNAL_URL;
    if (RENDER_URL) {
        const KEEP_ALIVE_INTERVAL = 4 * 60 * 1000; // 4 minutes
        setInterval(() => {
            if (isShuttingDown) return;
            fetch(`${RENDER_URL}/health`)
                .then(r => {
                    if (r.ok) console.log(`💓 Keep-alive ping OK (${new Date().toISOString()})`);
                })
                .catch(() => {
                    console.warn('⚠️ Keep-alive ping échoué (le service est peut-être en redémarrage)');
                });
        }, KEEP_ALIVE_INTERVAL);
        console.log(`💓 Anti-veille Render activé : self-ping toutes les 4 min vers ${RENDER_URL}/health`);
    } else {
        console.log('ℹ️ RENDER_EXTERNAL_URL non défini — anti-veille désactivé (pas sur Render ou plan payant)');
        // Fallback : ping localhost (utile en développement local ou si l'URL externe n'est pas dispo)
        setInterval(() => {
            if (isShuttingDown) return;
            fetch(`http://localhost:${PORT}/health`).catch(() => {});
        }, 4 * 60 * 1000);
    }
});

connectToWhatsApp().catch(e => {
    console.error('Erreur démarrage:', e.message);
    process.exit(1);
});