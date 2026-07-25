// Test direct d'envoi du bot WhatsApp
const BOT_URL = 'https://whatsapp-bot-pf3e.onrender.com/api/send-message';
const BOT_SECRET = 'bankrdv_secret_2026';

const testPhone = process.argv[2] || '22997000000';

async function testSend() {
    console.log(`📤 Test d'envoi direct vers ${testPhone}...`);
    try {
        const res = await fetch(BOT_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-bot-secret': BOT_SECRET
            },
            body: JSON.stringify({
                phone: testPhone,
                message: `🏦 *BANKRDV - CONFIRMATION DE RENDEZ-VOUS*\n\nBonjour *ERIC L*,\n\nVotre rendez-vous a été enregistré avec succès.\n\n📌 *Ticket N° :* BIIC-20260722-TEST\n📍 *Agence :* BIIC – Agence Jericho\n📅 *Date & Heure :* 23/07/2026 à 08:45\n\n📄 *Votre ticket officiel est disponible.* Veuillez le présenter à l'accueil.\n\n_Merci d'utiliser BankRDV._`
            })
        });

        const data = await res.json();
        console.log(`📥 Code HTTP: ${res.status}`);
        console.log('📥 Réponse du Bot:', data);
    } catch (err) {
        console.error('❌ Erreur:', err.message);
    }
}

testSend();
