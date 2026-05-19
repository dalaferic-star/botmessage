const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const express = require('express');
const cors = require('cors');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3001;
const BOT_SECRET = process.env.WHATSAPP_BOT_SECRET || '';

app.use(cors());
app.use(express.json({ limit: '10mb' }));

function checkSecret(req, res, next) {
    if (!BOT_SECRET) return next();
    if (req.headers['x-bot-secret'] !== BOT_SECRET)
        return res.status(401).json({ error: 'Non autorisé' });
    next();
}

// Nettoyer l'ancienne session si nécessaire (décommentez pour forcer nouveau QR)
// if (fs.existsSync('./session')) {
//     fs.rmSync('./session', { recursive: true, force: true });
//     console.log('🗑️ Ancienne session supprimée');
// }

const client = new Client({
    authStrategy: new LocalAuth({
        dataPath: './session',
        clientId: 'bankrdv-main'
    }),
    puppeteer: {
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu',
            '--single-process'
        ],
        timeout: 90000,
        headless: true
    },
    webVersionCache: {
        type: 'remote',
        remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.2412.54.html'
    }
});

let botReady = false;
let qrDisplayed = false;

// Affichage QR avec backup
client.on('qr', (qr) => {
    qrDisplayed = true;
    console.log('\n╔════════════════════════════════════════════╗');
    console.log('║  SCANNEZ CE QR CODE AVEC VOTRE WHATSAPP   ║');
    console.log('╚════════════════════════════════════════════╝\n');
    qrcode.generate(qr, { small: false });
    
    // URL de fallback (pour affichage texte)
    console.log('\n📱 Si le QR ne s\'affiche pas correctement, scannez cette URL:');
    console.log(`https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(qr)}\n`);
});

client.on('authenticated', () => {
    console.log('🔐 Authentification réussie !');
});

client.on('ready', () => {
    botReady = true;
    console.log('\n✅ Bot WhatsApp PRÊT !');
    console.log(`📱 Connecté en tant que: ${client.info ? client.info.wid.user : 'Unknown'}\n`);
});

client.on('disconnected', (reason) => {
    botReady = false;
    console.log(`❌ Déconnecté: ${reason}`);
    console.log('🔄 Redémarrage dans 5 secondes...');
    setTimeout(() => {
        console.log('🚀 Relance du client...');
        client.initialize();
    }, 5000);
});

client.on('auth_failure', (msg) => {
    console.error('❌ Échec authentification:', msg);
    console.log('🗑️ Supprimez le dossier ./session et redéployez');
});

// Démarrer le client
client.initialize().catch(e => {
    console.error('❌ Init error:', e.message);
    process.exit(1);
});

// Health check
app.get('/health', (req, res) => res.json({
    status: 'ok',
    whatsapp: botReady ? 'connecté' : (qrDisplayed ? 'qr_emitted' : 'en_attente_QR'),
    uptime: Math.floor(process.uptime()) + 's',
    qr_displayed: qrDisplayed
}));

// Endpoint pour réafficher le QR (debug)
app.get('/debug/qr-status', (req, res) => res.json({
    bot_ready: botReady,
    qr_displayed: qrDisplayed,
    session_exists: fs.existsSync('./session')
}));

// Endpoint pour forcer nouveau QR (supprime session)
app.post('/debug/reset-session', checkSecret, async (req, res) => {
    try {
        if (fs.existsSync('./session')) {
            fs.rmSync('./session', { recursive: true, force: true });
            console.log('🗑️ Session supprimée sur demande');
        }
        res.json({ success: true, message: 'Session supprimée, redémarrez le bot' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/send-message', checkSecret, async (req, res) => {
    try {
        const { phone, message, pdfBase64, pdfName } = req.body;
        if (!phone || !message)
            return res.status(400).json({ error: 'phone et message requis' });
        if (!botReady)
            return res.status(503).json({ error: 'Bot non connecté — attendez QR' });

        let num = phone.replace(/\D/g, '');
        if (!num.startsWith('229') && num.length === 8) num = '229' + num;
        const chatId = num + '@c.us';

        const isRegistered = await client.isRegisteredUser(chatId);
        if (!isRegistered)
            return res.status(404).json({ error: 'Numéro absent de WhatsApp' });

        await client.sendMessage(chatId, message);
        if (pdfBase64 && pdfName)
            await client.sendMessage(chatId, new MessageMedia('application/pdf', pdfBase64, pdfName));

        res.json({ success: true, phone: num });
    } catch (err) {
        console.error('Erreur envoi:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, () => console.log(`🚀 BankRDV WhatsApp Bot — port ${PORT}`));