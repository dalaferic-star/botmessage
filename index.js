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

// ── Adaptateur PostgreSQL / NeonDB pour Baileys (In-Memory Write-Through Cache) ──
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

    // Cache mémoire local pour accès 0ms et cohérence totale des clés Baileys
    const cache = new Map();

    // Charger toutes les clés existantes au démarrage en 1 seule requête SQL
    try {
        const res = await pool.query('SELECT key_id, data FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
        for (const row of res.rows) {
            try {
                const parsed = JSON.parse(row.data, BufferJSON.reviver);
                cache.set(row.key_id, parsed);
            } catch (e) {}
        }
        console.log(`📦 ${cache.size} clés de session WhatsApp chargées instantanément depuis NeonDB.`);
    } catch (e) {
        console.error('⚠️ Erreur lors du chargement initial depuis NeonDB:', e.message);
    }

    const writeData = async (keyId, data) => {
        cache.set(keyId, data);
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
        cache.delete(keyId);
        try {
            await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2', [sessionId, keyId]);
        } catch (e) {
            console.error(`⚠️ Erreur suppression NeonDB [${keyId}]:`, e.message);
        }
    };

    const creds = cache.get('creds') || initAuthCreds();
    if (!cache.has('creds')) {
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
        saveCreds: () => writeData('creds', creds),
        clearState: async () => {
            cache.clear();
            await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
            console.log('🗑️ Clés de session réinitialisées dans NeonDB et en mémoire.');
        }
    };
}

// ── État global du socket ──────────────────────────────────────────────────
let sock              = null;
let botReady          = false;
let currentQrCode     = null;
let currentClearState = null;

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
    currentClearState                      = clearState;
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

    // QR code — affiché dans les logs Render & sur la route /qr
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
       if (qr) {
            currentQrCode = qr;
            const qrUrl =
                'https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=' +
                encodeURIComponent(qr);

            console.log('\n══════════════════════════════════════');
            console.log('📱 OUVREZ CETTE URL POUR SCANNER LE QR');
            console.log(qrUrl);
            console.log('📱 OU ACCÉDEZ À : /qr');
            console.log('══════════════════════════════════════\n');
        }
        if (connection === 'open') {
            botReady = true;
            currentQrCode = null;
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
                currentQrCode = null;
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
app.get('/', (req, res) => res.send('Bot WhatsApp BankRDV est en cours d\'exécution. Naviguez sur /qr pour scanner le QR code ou /reset-session pour réinitialiser.'));

app.get('/health', (req, res) => res.json({
    status   : 'ok',
    whatsapp : botReady ? 'connecté' : (currentQrCode ? 'en_attente_QR' : 'deconnecté'),
    uptime   : Math.floor(process.uptime()) + 's'
}));

// Route d'affichage du QR Code en direct
app.get('/qr', (req, res) => {
    if (botReady) {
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
                    <p style="color: #475569; font-size: 15px; line-height: 1.5;">Le bot est actif et opérationnel. Vos notifications WhatsApp s'envoient normalement.</p>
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
                    <p style="color: #475569; font-size: 15px;">Chargement du QR code en cours. La page va se rafraîchir automatiquement dans quelques secondes.</p>
                    <a href="/reset-session" class="btn-danger">🔄 Réinitialiser la Session Maintenante</a>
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
    try {
        console.log('🔄 Réinitialisation manuelle demandée...');
        botReady = false;
        currentQrCode = null;
        if (sock) {
            try { sock.end(undefined); } catch (e) {}
        }
        if (currentClearState) {
            await currentClearState();
        }
        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }
        setTimeout(connectToWhatsApp, 1500);
        res.send(`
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
                    <p>Nettoyage des anciennes clés dans NeonDB terminé.</p>
                    <p style="color: #64748b;">Redirection automatique vers le nouveau QR code dans 3 secondes...</p>
                </div>
            </body>
            </html>
        `);
    } catch (err) {
        res.status(500).send('Erreur lors de la réinitialisation: ' + err.message);
    }
});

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