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
        if (!phone || !message)
            return res.status(400).json({ error: 'phone et message requis' });
        if (!botReady || !sock)
            return res.status(503).json({ error: 'Bot non connecté — voir logs Render pour QR' });

        // Formatage numéro Bénin (ancien 8 chiffres ou nouveau 10 chiffres avec 01)
        let num = phone.replace(/\D/g, '');
        if (num.startsWith('229')) num = num.slice(3);          // retirer 229 si présent
        if (num.length === 8)  num = '229' + num;               // ancien format
        if (num.length === 10 && num.startsWith('01')) num = '229' + num; // nouveau format
        const jid = num + '@s.whatsapp.net';   // format Baileys (pas @c.us)

        // Envoi du message texte
        await sock.sendMessage(jid, { text: message });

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
