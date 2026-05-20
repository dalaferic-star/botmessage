const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const express = require('express');
const cors = require('cors');
const chromium = require('@sparticuz/chromium');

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

async function startBot() {
    const executablePath = await chromium.executablePath();
    console.log('📍 Chromium path:', executablePath);

    const client = new Client({
        authStrategy: new LocalAuth(),
        puppeteer: {
            executablePath,
            args: [
                ...chromium.args,
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--no-zygote',
                '--disable-gpu',
                '--single-process'
            ],
            headless: chromium.headless,
            timeout: 90000
        },
        webVersionCache: {
            type: 'remote',
            remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.2412.54.html'
        }
    });

    let botReady = false;

    client.on('qr', (qr) => {
        console.log('\n══ SCANNEZ CE QR CODE AVEC VOTRE WHATSAPP ══');
        qrcode.generate(qr, { small: true });
    });
    client.on('ready', () => { botReady = true; console.log('✅ Bot WhatsApp PRÊT !'); });
    client.on('disconnected', (r) => { botReady = false; console.log('❌ Déconnecté :', r); });
    client.initialize().catch(e => console.error('Init error:', e.message));

    // Health check — Render l'utilise pour maintenir le service actif
    app.get('/health', (req, res) => res.json({
        status: 'ok',
        whatsapp: botReady ? 'connecté' : 'en_attente_QR',
        uptime: Math.floor(process.uptime()) + 's'
    }));

    app.post('/api/send-message', checkSecret, async (req, res) => {
        try {
            const { phone, message, pdfBase64, pdfName } = req.body;
            if (!phone || !message)
                return res.status(400).json({ error: 'phone et message requis' });
            if (!botReady)
                return res.status(503).json({ error: 'Bot non connecté — voir logs Render pour QR' });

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
}

startBot().catch(e => {
    console.error('Erreur démarrage:', e.message);
    process.exit(1);
});
