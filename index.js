const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    BufferJSON,
    initAuthCreds,
    proto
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

    const readData = async (keyId) => {
        try {
            const res = await pool.query(
                'SELECT data FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2',
                [sessionId, keyId]
            );
            if (res.rows.length > 0) {
                return JSON.parse(res.rows[0].data, BufferJSON.reviver);
            }
        } catch (e) {
            console.error(`⚠️ Erreur lecture NeonDB [${keyId}]:`, e.message);
        }
        return null;
    };

    const writeData = async (keyId, data) => {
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
    };

    const deleteData = async (keyId) => {
        try {
            await pool.query(
                'DELETE FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2',
                [sessionId, keyId]
            );
        } catch (e) {
            console.error(`⚠️ Erreur suppression NeonDB [${keyId}]:`, e.message);
        }
    };

    const creds = (await readData('creds')) || initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(
                        ids.map(async (id) => {
                            let value = await readData(`${type}-${id}`);
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            if (value) {
                                data[id] = value;
                            }
                        })
                    );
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
        saveCreds: () => writeData('creds', creds),
        clearState: async () => {
            await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
            console.log('🗑️ Clés de session réinitialisées dans NeonDB.');
        }
    };
}

// ── État global du socket ──────────────────────────────────────────────────
let sock = null;
let botReady = false;
let messageQueue = [];
let isProcessingQueue = false;

// ── Fonction pour formater le numéro de téléphone ────────────────────────
function formatPhoneNumber(phone) {
    // Nettoyer le numéro
    let digits = phone.replace(/\D/g, '');

    console.log(`🔍 Formatage du numéro: ${phone} -> ${digits}`);

    // Si le numéro commence par 00229 (indicatif international Bénin)
    if (digits.startsWith('00229')) {
        digits = digits.slice(5);
    }
    // Si le numéro commence par 229 (indicatif Bénin sans le 00)
    else if (digits.startsWith('229')) {
        digits = digits.slice(3);
    }
    // Si le numéro commence par 0 (format local)
    else if (digits.startsWith('0')) {
        digits = digits.slice(1);
    }

    // Pour le Bénin, les numéros font 8 chiffres après l'indicatif
    // Format: 01XXXXXX ou 9XXXXXXX ou 6XXXXXXX
    if (digits.length === 8) {
        // Format international standard: 229XXXXXXXX
        return {
            international: `229${digits}`,
            jid: `229${digits}@s.whatsapp.net`,
            digits: digits,
            isValid: true
        };
    }
    // Si le numéro fait 10 chiffres (avec 01 au début)
    else if (digits.length === 10 && digits.startsWith('01')) {
        // Prendre les 8 derniers chiffres
        const localDigits = digits.slice(2);
        return {
            international: `229${localDigits}`,
            jid: `229${localDigits}@s.whatsapp.net`,
            digits: localDigits,
            isValid: true
        };
    }
    // Si le numéro fait déjà 10 chiffres (229XXXXXXXX)
    else if (digits.length === 10) {
        return {
            international: digits,
            jid: `${digits}@s.whatsapp.net`,
            digits: digits,
            isValid: true
        };
    }
    // Si le numéro fait 11 chiffres (229XXXXXXXXX)
    else if (digits.length === 11) {
        return {
            international: digits,
            jid: `${digits}@s.whatsapp.net`,
            digits: digits,
            isValid: true
        };
    }
    // Si le numéro fait 12 chiffres (00229XXXXXXXX)
    else if (digits.length === 12 && digits.startsWith('229')) {
        return {
            international: digits,
            jid: `${digits}@s.whatsapp.net`,
            digits: digits,
            isValid: true
        };
    }
    else {
        console.warn(`⚠️ Format de numéro non reconnu: ${digits} (longueur: ${digits.length})`);
        return {
            international: digits,
            jid: `${digits}@s.whatsapp.net`,
            digits: digits,
            isValid: false
        };
    }
}

// ── Fonction pour traiter la file d'attente ──────────────────────────────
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
            console.error('❌ Erreur lors du traitement d\'un message en file d\'attente:', error);
        }
        // Petit délai entre les messages pour éviter le rate limiting
        await new Promise(resolve => setTimeout(resolve, 1000));
    }

    isProcessingQueue = false;
}

// ── Fonction pour envoyer un message avec file d'attente ──────────────────
async function sendMessageWithQueue(jid, content, options = {}) {
    return new Promise((resolve, reject) => {
        messageQueue.push(async () => {
            try {
                if (!sock || !botReady) {
                    throw new Error('Bot non connecté');
                }

                let attempts = 0;
                while (!sock.user && attempts < 10) {
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    attempts++;
                }

                if (!sock.user) {
                    throw new Error('Socket non initialisé');
                }

                console.log(`📤 Envoi du message à ${jid}`);
                const result = await sock.sendMessage(jid, content, options);
                console.log(`✅ Message envoyé avec succès à ${jid}`);
                resolve(result);
            } catch (error) {
                console.error(`❌ Erreur d'envoi à ${jid}:`, error.message);
                reject(error);
            }
        });

        processMessageQueue();
    });
}

// ── Connexion / reconnexion ────────────────────────────────────────────────
async function connectToWhatsApp() {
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

    const { state, saveCreds, clearState } = authState;
    const { version } = await fetchLatestBaileysVersion();

    console.log(`🔌 Connexion WhatsApp (version WA: ${version.join('.')})`);

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['BankRDV', 'Chrome', '120.0'],
        connectTimeoutMs: 60_000,
        retryRequestDelayMs: 2000,
        markOnlineOnConnect: true,
        keepAliveIntervalMs: 30000,
        syncFullHistory: false,
        defaultQueryTimeoutMs: 60000,
        emitOwnEvents: true,
        generateHighQualityLinkPreview: false
    });

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (qr) {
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
            console.log('✅ Bot WhatsApp PRÊT !');
            processMessageQueue();
            try {
                await sock.sendPresenceUpdate('available');
            } catch (e) { }
        }
        if (connection === 'close') {
            botReady = false;
            const code = lastDisconnect?.error?.output?.statusCode;
            console.log('❌ Connexion fermée (code:', code, ')');

            const isLoggedOut = (
                code === DisconnectReason.loggedOut ||
                code === DisconnectReason.badSession ||
                code === 401 ||
                code === 403 ||
                code === 405 ||
                code === 411 ||
                code === 428 ||
                code === 515
            );

            if (isLoggedOut) {
                console.log('⚠️ Session WhatsApp expirée/déconnectée (code:', code, '). Nettoyage automatique...');
                if (clearState) {
                    await clearState();
                }
                if (fs.existsSync(AUTH_DIR)) {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                }
                console.log('🔄 Génération automatique d\'un nouveau QR Code dans 5s...');
                setTimeout(connectToWhatsApp, 5000);
            } else {
                console.log('🔄 Reconnexion automatique dans 5s...');
                setTimeout(connectToWhatsApp, 5000);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('error', (error) => {
        console.error('❌ Erreur socket WhatsApp:', error);
    });
}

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
app.get('/', (req, res) => res.send('Bot WhatsApp est en cours d\'exécution.'));

app.get('/health', (req, res) => res.json({
    status: 'ok',
    whatsapp: botReady ? 'connecté' : 'en_attente_QR',
    uptime: Math.floor(process.uptime()) + 's',
    queueLength: messageQueue.length
}));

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
            return res.status(400).json({
                error: 'phone requis'
            });
        }

        if (!message && !pdfBase64) {
            return res.status(400).json({
                error: 'message ou pdfBase64 requis'
            });
        }

        if (!sock) {
            return res.status(503).json({
                error: 'Bot non initialisé'
            });
        }

        // Formater le numéro de téléphone
        const formattedNumber = formatPhoneNumber(phone);

        if (!formattedNumber.isValid) {
            return res.status(400).json({
                error: 'Format de numéro invalide',
                details: `Le numéro ${phone} n'a pas pu être formaté correctement`
            });
        }

        console.log(`📱 Numéro formaté: ${formattedNumber.international}`);
        console.log(`📱 JID WhatsApp: ${formattedNumber.jid}`);

        let jid = formattedNumber.jid;

        // Vérifier si le numéro existe sur WhatsApp
        try {
            if (sock && sock.user) {
                // Essayer différents formats
                const numbersToCheck = [
                    formattedNumber.international,
                    `229${formattedNumber.digits}`,
                    formattedNumber.digits
                ];

                console.log(`🔍 Vérification du numéro ${formattedNumber.international} sur WhatsApp...`);

                // Vérifier les différents formats
                for (const num of numbersToCheck) {
                    try {
                        const results = await sock.onWhatsApp(num);
                        if (results && results.length > 0) {
                            const found = results.find(r => r && r.exists && r.jid);
                            if (found && found.jid) {
                                jid = found.jid;
                                console.log(`✅ Numéro vérifié sur WhatsApp: ${jid}`);
                                break;
                            }
                        }
                    } catch (e) {
                        console.warn(`⚠️ Erreur vérification ${num}:`, e.message);
                    }
                }
            }
        } catch (e) {
            console.warn(`⚠️ Erreur lors de la vérification WhatsApp:`, e.message);
        }

        console.log(`📤 Envoi du message à ${jid}`);

        // Envoyer les messages
        const sendPromises = [];

        if (message && message.trim()) {
            sendPromises.push(
                sendMessageWithQueue(
                    jid,
                    { text: message.trim() }
                ).then(result => {
                    console.log(`✅ Message texte envoyé à ${jid}`);
                    return result;
                }).catch(error => {
                    console.error(`❌ Erreur envoi message texte à ${jid}:`, error);
                    throw error;
                })
            );
        }

        if (pdfBase64 && pdfName) {
            const buffer = Buffer.from(pdfBase64, 'base64');
            sendPromises.push(
                sendMessageWithQueue(
                    jid,
                    {
                        document: buffer,
                        mimetype: 'application/pdf',
                        fileName: pdfName
                    }
                ).then(result => {
                    console.log(`✅ PDF envoyé à ${jid}`);
                    return result;
                }).catch(error => {
                    console.error(`❌ Erreur envoi PDF à ${jid}:`, error);
                    throw error;
                })
            );
        }

        // Attendre que tous les messages soient envoyés
        await Promise.all(sendPromises);

        console.log(`✅ Messages envoyés avec succès à ${formattedNumber.international}`);

        if (provider_ref) {
            await sendWebhook({
                provider_ref,
                status: 'sent',
                phone: formattedNumber.international
            });
        }

        return res.json({
            success: true,
            phone: formattedNumber.international,
            jid: jid,
            message: 'Message envoyé avec succès'
        });

    } catch (err) {
        console.error('❌ Erreur envoi complète :');
        console.error({
            message: err.message,
            stack: err.stack
        });

        if (provider_ref) {
            await sendWebhook({
                provider_ref,
                status: 'failed',
                error: err.message
            });
        }

        return res.status(500).json({
            error: err.message,
            details: err.stack
        });
    }
});

// ── Démarrage ──────────────────────────────────────────────────────────────
app.listen(PORT, () => console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`));
connectToWhatsApp().catch(e => {
    console.error('Erreur démarrage:', e.message);
    process.exit(1);
});