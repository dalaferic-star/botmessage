const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    BufferJSON,
    initAuthCreds,
    proto
} = require('@whiskeysockets/baileys');
const qrcode      = require('qrcode-terminal');
const express     = require('express');
const cors        = require('cors');
const pino        = require('pino');
const path        = require('path');
const fs          = require('fs');
const { Pool }    = require('pg');

const app       = express();
const PORT      = process.env.PORT || 3000;
const BOT_SECRET = process.env.WHATSAPP_BOT_SECRET || 'bankrdv_secret_2026';
const AUTH_DIR  = path.join(__dirname, 'auth_info');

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

// Helper pour obtenir la configuration PostgreSQL (URL ou clés séparées PGHOST, PGUSER...)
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
        return {
            host,
            user,
            password,
            database,
            port,
            ssl: { rejectUnauthorized: false }
        };
    }

    return null;
}

// ── Adaptateur PostgreSQL / NeonDB pour Baileys (Permanence totale de Session) ──
async function usePgAuthState(pgConfig, sessionId = 'bankrdv_whatsapp') {
    const pool = new Pool(typeof pgConfig === 'string' ? { connectionString: pgConfig, ssl: { rejectUnauthorized: false } } : pgConfig);

    // Création automatique de la table dans NeonDB si absente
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
let sock      = null;
let botReady  = false;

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
    const { version }                     = await fetchLatestBaileysVersion();

    console.log(`🔌 Connexion WhatsApp (version WA: ${version.join('.')})`);

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),   // logs silencieux en prod
        printQRInTerminal: false,            // on gère nous-même le QR
        browser: ['BankRDV', 'Chrome', '120.0'],
        connectTimeoutMs: 60_000,
        retryRequestDelayMs: 2000,
        markOnlineOnConnect: false
    });

    // QR code — affiché dans les logs Render à scanner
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
            console.log('✅ Bot WhatsApp PRÊT et connecté sans risque de déconnexion !');
        }
        if (connection === 'close') {
            botReady = false;
            const code = lastDisconnect?.error?.output?.statusCode;
            const isLoggedOut = code === DisconnectReason.loggedOut || code === 401;
            const isReplaced = code === DisconnectReason.connectionReplaced || code === 440;
            console.log('❌ Connexion fermée (code:', code, ')');
            if (isLoggedOut) {
                console.log('⚠️  Session expirée/déconnectée. Suppression des clés d\'authentification...');
                if (clearState) {
                    await clearState();
                }
                if (fs.existsSync(AUTH_DIR)) {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                }
                console.log('🔄 Régénération d\'un nouveau QR Code dans 5s...');
                setTimeout(connectToWhatsApp, 5000);
            } else if (isReplaced) {
                console.log('⚠️ Connexion remplacée par une nouvelle instance (Code 440). Pas de boucle de reconnexion.');
            } else {
                console.log('🔄 Reconnexion automatique dans 5s...');
                setTimeout(connectToWhatsApp, 5000);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);
}

async function sendWebhook(payload) {

    if (!WEBHOOK_URL) {
        console.warn('⚠️ WHATSAPP_WEBHOOK_URL non configuré');
        return;
    }

    try {

        const body = JSON.stringify(payload);

        const signature = crypto
            .createHmac(
                'sha256',
                BOT_SECRET
            )
            .update(body)
            .digest('hex');

        const response = await fetch(
            WEBHOOK_URL,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Signature': signature
                },
                body
            }
        );

        if (!response.ok) {
            console.error(
                `❌ Webhook HTTP ${response.status}`
            );
        }

    } catch (err) {

        console.error(
            '❌ Erreur webhook:',
            err.message
        );
    }
}

// ── Routes Express ─────────────────────────────────────────────────────────
app.get('/', (req, res) => res.send('Bot WhatsApp est en cours d\'exécution.'));

app.get('/health', (req, res) => res.json({
    status   : 'ok',
    whatsapp : botReady ? 'connecté' : 'en_attente_QR',
    uptime   : Math.floor(process.uptime()) + 's'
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

        if (!botReady || !sock) {
            return res.status(503).json({
                error: 'Bot non connecté'
            });
        }

        let digits = phone.replace(/\D/g, '');

        if (digits.startsWith('00229')) {
            digits = digits.slice(5);
        } else if (digits.startsWith('229')) {
            digits = digits.slice(3);
        }

        if (digits.startsWith('01') && digits.length === 10) {
            digits = digits.slice(2);
        } else if (digits.startsWith('0') && digits.length === 9) {
            digits = digits.slice(1);
        }

        const num8 = '229' + digits;
        const num10 = '22901' + digits;
        let jid = num8 + '@s.whatsapp.net';

        // Vérifier les 2 formats (avec et sans 01) auprès des serveurs WhatsApp Meta
        try {
            const results = await sock.onWhatsApp(num8, num10);
            const found = results ? results.find(r => r && r.exists && r.jid) : null;
            if (found) {
                jid = found.jid;
                console.log(`✅ Compte WhatsApp actif trouvé : ${jid}`);
            } else {
                console.warn(`⚠️ Aucun JID WhatsApp trouvé via onWhatsApp pour ${num8} / ${num10}, envoi par défaut vers ${jid}`);
            }
        } catch (e) {
            console.warn(`⚠️ Erreur lors de la vérification onWhatsApp pour ${num8}:`, e.message);
        }

        console.log(`📱 Destinataire WhatsApp : ${phone} -> JID résolu: ${jid}`);

        if (
            message &&
            message.trim()
        ) {

           const result = await sock.sendMessage(
            jid,
            {
                text: message
            }
        );

        console.log(
            'SEND RESULT =',
            JSON.stringify(result, null, 2)
        );
        }

        if (
            pdfBase64 &&
            pdfName
        ) {

            const buffer = Buffer.from(
                pdfBase64,
                'base64'
            );

            await sock.sendMessage(
                jid,
                {
                    document: buffer,
                    mimetype: 'application/pdf',
                    fileName: pdfName
                }
            );
        }

        console.log(
            `✅ Message envoyé à +${num8}`
        );

        if (provider_ref) {

            await sendWebhook({
                provider_ref,
                status: 'sent'
            });
        }

        return res.json({
            success: true,
            phone: num8
        });

    } catch (err) {

        console.error('❌ Erreur envoi complète :');

        console.error({
            message: err.message,
            stack: err.stack,
            data: err.data,
            output: err.output
        });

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

// ── Démarrage & Gestion des signaux d'arrêt Render ─────────────────────────
process.on('SIGTERM', async () => {
    console.log('🛑 Signal SIGTERM reçu de Render - Fermeture propre de la socket WhatsApp...');
    if (sock) {
        try {
            sock.end(undefined);
        } catch (e) {}
    }
    process.exit(0);
});

process.on('SIGINT', async () => {
    console.log('🛑 Signal SIGINT reçu - Fermeture propre de la socket WhatsApp...');
    if (sock) {
        try {
            sock.end(undefined);
        } catch (e) {}
    }
    process.exit(0);
});

app.listen(PORT, () => console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`));
connectToWhatsApp().catch(e => {
    console.error('Erreur démarrage:', e.message);
    process.exit(1);
});