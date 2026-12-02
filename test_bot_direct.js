// Test direct d'envoi du canal WhatsApp EDU-IA BENIN
const BOT_URL = process.env.BOT_URL || 'http://localhost:3000/api/send-message';
const BOT_SECRET = process.env.WHATSAPP_BOT_SECRET || '';
const testPhone = process.argv[2] || '2290197000000';

if (!BOT_SECRET) {
    console.error('❌ Définissez WHATSAPP_BOT_SECRET dans votre environnement avant d\'exécuter ce test.');
    process.exit(1);
}

async function testSend() {
    console.log(`📤 Test d'envoi EDU-IA BENIN vers ${testPhone} via ${BOT_URL}...`);
    try {
        const res = await fetch(BOT_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-bot-secret': BOT_SECRET
            },
            body: JSON.stringify({
                provider_ref: `edu-ia-test-${Date.now()}`,
                phone: testPhone,
                message: `🎓 *EDU-IA BENIN — Canal de communication*\n\nBonjour !\n\nVotre espace tuteur IA est prêt. Envoyez une question, une note vocale, une photo d'exercice ou un PDF de cours.\n\n_Envoyez AIDE pour les commandes ou STOP pour vous désinscrire._`
            })
        });

        const data = await res.json();
        console.log(`📥 Code HTTP : ${res.status}`);
        console.log('📥 Réponse :', data);
    } catch (err) {
        console.error('❌ Erreur :', err.message);
        process.exit(1);
    }
}

testSend();
