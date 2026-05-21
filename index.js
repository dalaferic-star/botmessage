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
            console.log('\n══ SCANNEZ CE QR CODE AVEC VOTRE WHATSAPP ══');
            qrcode.generate(qr, { small: true });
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

// ── Routes Express ─────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({
    status   : 'ok',
    whatsapp : botReady ? 'connecté' : 'en_attente_QR',
    uptime   : Math.floor(process.uptime()) + 's'
}));

app.post('/api/send-message', checkSecret, async (req, res) => {
    try {
        const { phone, message, pdfBase64, pdfName } = req.body;
        if (!phone)
            return res.status(400).json({ error: 'phone requis' });
        if (!message && !pdfBase64)
            return res.status(400).json({ error: 'message ou pdfBase64 requis' });
        if (!botReady || !sock)
            return res.status(503).json({ error: 'Bot non connecté — voir logs Render pour QR' });

        // Formatage numéro Bénin
        // WhatsApp Bénin utilise encore l'ANCIEN format 8 chiffres (sans le 01)
        // +229 01 97000000 → on retire le 01 → +229 97000000
        let num = phone.replace(/\D/g, '');
        if (num.startsWith('229')) num = num.slice(3);          // retirer indicatif 229
        if (num.startsWith('01') && num.length === 10) num = num.slice(2); // retirer 01
        if (num.length !== 8) {
            console.warn('Numéro inattendu après normalisation:', num);
        }
        num = '229' + num;                                       // ajouter indicatif
        const jid = num + '@s.whatsapp.net';   // format Baileys (pas @c.us)

        // Envoi du message texte (seulement si non vide)
        if (message && message.trim()) {
            await sock.sendMessage(jid, { text: message });
        }

        // Envoi du PDF si fourni
        if (pdfBase64 && pdfName) {
            const buffer = Buffer.from(pdfBase64, 'base64');
            await sock.sendMessage(jid, {
                document : buffer,
                mimetype : 'application/pdf',
                fileName : pdfName
            });
        }

        console.log(`✅ Message envoyé à +${num}`);
        res.json({ success: true, phone: num });

    } catch (err) {
        console.error('Erreur envoi:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Démarrage ──────────────────────────────────────────────────────────────
app.listen(PORT, () => console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`));
connectToWhatsApp().catch(e => {
    console.error('Erreur démarrage:', e.message);
    process.exit(1);
});