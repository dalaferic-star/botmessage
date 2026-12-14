const test = require('node:test');
const assert = require('node:assert/strict');
const { OptOutStore, OutboxQueue } = require('../src/storage');

test('OptOutStore bloque les deux formats Bénin (8 chiffres 22997... et 10 chiffres 2290197...) et gère la fenêtre feedback', async () => {
    const store = new OptOutStore({ sessionId: 'test', dbContext: { active: false } });

    // STOP envoyé depuis l'ancien format 8 chiffres
    await store.optOut('22997123456', 'user_stop', { openFeedbackWindow: true });

    // Doit être détecté aussi bien en 8 chiffres qu'en 10 chiffres ou local 01...
    assert.equal(store.isOptedOut('22997123456'), true);
    assert.equal(store.isOptedOut('2290197123456'), true);
    assert.equal(store.isOptedOut('0197123456'), true);
    assert.equal(store.isOptedOut('97123456'), true);

    // Fenêtre feedback ouverte 48h puis consommée sur 1 seul avis
    assert.equal(store.isAwaitingFeedback('2290197123456'), true);
    store.consumeFeedbackWindow('2290197123456');
    assert.equal(store.isAwaitingFeedback('22997123456'), false);
    // Toujours désinscrit après avoir donné son avis !
    assert.equal(store.isOptedOut('2290197123456'), true);

    // START lève le blocage sur toutes les variantes
    await store.optIn('2290197123456');
    assert.equal(store.isOptedOut('22997123456'), false);
    assert.equal(store.isOptedOut('2290197123456'), false);
});

test('OutboxQueue.cancelPendingForPhone annule immédiatement les jobs pending marketing (8 & 10 chiffres) mais préserve allowOptedOutReply', async () => {
    const store = new OptOutStore({ sessionId: 'test', dbContext: { active: false } });
    const queue = new OutboxQueue({
        sessionId: 'test',
        dbContext: { active: false },
        sender: async () => ({ jid: 'x', messageIds: ['1'] }),
        optOutStore: store
    });
    queue.pause(true); // garder les jobs en pending pour le test

    await queue.enqueue({ phone: '2290197123456', items: [{ type: 'text', text: 'Promo 1' }] });
    await queue.enqueue({ phone: '22997123456', items: [{ type: 'text', text: 'Promo 2' }] });
    await queue.enqueue({ phone: '2290197123456', items: [{ type: 'text', text: 'Merci feedback' }], allowOptedOutReply: true });
    await queue.enqueue({ phone: '2290166001122', items: [{ type: 'text', text: 'Autre enseignant' }] });

    assert.equal(queue.length, 4);

    const res = await queue.cancelPendingForPhone('22997123456', 'Destinataire désinscrit (STOP)');
    assert.equal(res.cancelledCount, 2);
    assert.equal(queue.length, 2); // seul l'autre enseignant + allowOptedOutReply restent
});
