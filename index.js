const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeInMemoryStore,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');
const qrcode      = require('qrcode-terminal');
const express     = require('express');
const cors        = require('cors');
const pino        = require('pino');
const path        = require('path');
const fs          = require('fs');

const app       = express();
const PORT      = process.env.PORT || 3001;
const BOT_SECRET = process.env.WHATSAPP_BOT_SECRET || '';
const AUTH_DIR  = path.join(__dirname, 'auth_info');

const crypto = require('crypto');
const WEBHOOK_URL = process.env.WHATSAPP_WEBHOOK_URL || '';

app.use(cors());
app.use(express.json({ limit: '10mb' }));

function checkSecret(req, res, next) {
    if (!BOT_SECRET) return next();
    if (req.headers['x-bot-secret'] !== BOT_SECRET)
        return res.status(401).json({ error: 'Non autorisé' });
    next();
}

// ── État global du socket ──────────────────────────────────────────────────
let sock      = null;
let botReady  = false;

// ── Connexion / reconnexion ────────────────────────────────────────────────
async function connectToWhatsApp() {
    if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version }          = await fetchLatestBaileysVersion();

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
    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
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
        }
        if (connection === 'close') {
            botReady = false;
            const code = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = code !== DisconnectReason.loggedOut;
            console.log('❌ Connexion fermée (code:', code, ')');
            if (shouldReconnect) {
                console.log('🔄 Reconnexion dans 5s...');
                setTimeout(connectToWhatsApp, 5000);
            } else {
                console.log('⚠️  Session expirée — supprimez auth_info/ et redéployez pour re-scanner.');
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

        // NORMALISATION POUR LE BÉNIN
        let num = phone.trim();

        // 1. Supprimer tous les caractères non numériques
        num = num.replace(/\D/g, '');

        // 2. Si le numéro commence par 229, enlever le préfixe
        if (num.startsWith('229')) {
            num = num.substring(3);
        }

        // 3. Si le numéro commence par 0, enlever le 0
        if (num.startsWith('0')) {
            num = num.substring(1);
        }

        // 4. Si le numéro commence par 1 et a plus de 8 chiffres, enlever le 1
        if (num.startsWith('1') && num.length > 8) {
            num = num.substring(1);
        }

        // 5. Ajouter le préfixe +229
        num = '+229' + num;

        const jid = num + '@s.whatsapp.net';

        const jid =
            num + '@s.whatsapp.net';

        if (
            message &&
            message.trim()
        ) {

            await sock.sendMessage(
                jid,
                {
                    text: message
                }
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
            `✅ Message envoyé à +${num}`
        );

        if (provider_ref) {

            await sendWebhook({
                provider_ref,
                status: 'sent'
            });
        }

        return res.json({
            success: true,
            phone: num
        });

    } catch (err) {

        console.error(
            '❌ Erreur envoi:',
            err.message
        );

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
app.listen(PORT, () => console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`));
connectToWhatsApp().catch(e => {
    console.error('Erreur démarrage:', e.message);
    process.exit(1);
});