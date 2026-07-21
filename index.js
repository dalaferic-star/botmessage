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
const PORT      = process.env.PORT || 3000;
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
            const isLoggedOut = code === DisconnectReason.loggedOut || code === 401;
            console.log('❌ Connexion fermée (code:', code, ')');
            if (isLoggedOut) {
                console.log('⚠️  Session expirée/déconnectée. Suppressions des anciennes clés d\'authentification...');
                if (fs.existsSync(AUTH_DIR)) {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                }
                console.log('🔄 Régénération d\'un nouveau QR Code dans 5s...');
                setTimeout(connectToWhatsApp, 5000);
            } else {
                console.log('🔄 Reconnexion dans 5s...');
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

        let num = phone.replace(/\D/g, '');

        if (num.startsWith('00')) {
            num = num.slice(2);
        }

        if (!num.startsWith('229') && num.length === 10 && num.startsWith('01')) {
            num = '229' + num;
        } else if (!num.startsWith('229') && num.length === 8) {
            num = '22901' + num;
        } else if (!num.startsWith('229')) {
            num = '229' + num;
        }

        let jid = num + '@s.whatsapp.net';
        let validJidFound = false;

        try {
            const [onWa] = await sock.onWhatsApp(num);
            if (onWa && onWa.exists && onWa.jid) {
                jid = onWa.jid;
                validJidFound = true;
            } else if (num.startsWith('22901') && num.length === 13) {
                const altNum = '229' + num.slice(5);
                const [altOnWa] = await sock.onWhatsApp(altNum);
                if (altOnWa && altOnWa.exists && altOnWa.jid) {
                    jid = altOnWa.jid;
                    validJidFound = true;
                }
            } else if (num.startsWith('229') && num.length === 11) {
                const altNum = '22901' + num.slice(3);
                const [altOnWa] = await sock.onWhatsApp(altNum);
                if (altOnWa && altOnWa.exists && altOnWa.jid) {
                    jid = altOnWa.jid;
                    validJidFound = true;
                }
            }
        } catch (e) {
            console.warn(`⚠️ Erreur vérification onWhatsApp pour ${num}:`, e.message);
        }

        console.log(`📱 Destinataire WhatsApp validé : ${jid} (Compte trouvé : ${validJidFound})`);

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

// ── Démarrage ──────────────────────────────────────────────────────────────
app.listen(PORT, () => console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`));
connectToWhatsApp().catch(e => {
    console.error('Erreur démarrage:', e.message);
    process.exit(1);
});