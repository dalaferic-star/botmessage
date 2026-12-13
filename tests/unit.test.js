const test = require('node:test');
const assert = require('node:assert/strict');

const { formatPhoneNumber, extractPhoneFromJid } = require('../src/phone');
const {
    createSecretMiddleware,
    TtlCache,
    SlidingWindowRateLimiter,
    safeSecretEqual
} = require('../src/security');
const {
    parseIncomingMessage,
    formatInteractiveAsText,
    buildOutgoingPayloads,
    toBaileysMessageContent
} = require('../src/media');
const { OptOutStore, OutboxQueue } = require('../src/storage');

test('formatPhoneNumber — supporte le format Bénin 10 chiffres (01XXXXXXXX et +22901XXXXXXXX)', () => {
    const local10 = formatPhoneNumber('01 97 12 34 56');
    assert.equal(local10.isValid, true);
    assert.equal(local10.full, '2290197123456');
    assert.equal(local10.legacyFallback, '22997123456');
    assert.equal(local10.country, 'BJ');
    assert.equal(local10.normalizedFromLegacy, false);

    const intl13 = formatPhoneNumber('+229 01 97 12 34 56');
    assert.equal(intl13.isValid, true);
    assert.equal(intl13.full, '2290197123456');
    assert.equal(intl13.normalizedFromLegacy, false);

    const intl00 = formatPhoneNumber('002290197123456');
    assert.equal(intl00.isValid, true);
    assert.equal(intl00.full, '2290197123456');
});

test('formatPhoneNumber — normalise les anciens numéros Bénin 8 chiffres vers 10 chiffres avec fallback', () => {
    const legacyLocal = formatPhoneNumber('97123456');
    assert.equal(legacyLocal.isValid, true);
    assert.equal(legacyLocal.full, '2290197123456');
    assert.equal(legacyLocal.legacyFallback, '22997123456');
    assert.equal(legacyLocal.normalizedFromLegacy, true);

    const legacy229 = formatPhoneNumber('22997123456');
    assert.equal(legacy229.isValid, true);
    assert.equal(legacy229.full, '2290197123456');
    assert.equal(legacy229.legacyFallback, '22997123456');
    assert.equal(legacy229.normalizedFromLegacy, true);
});

test('formatPhoneNumber — accepte E.164 international et rejette les numéros béninois invalides', () => {
    const fr = formatPhoneNumber('+33 6 12 34 56 78');
    assert.equal(fr.isValid, true);
    assert.equal(fr.full, '33612345678');
    assert.equal(fr.country, 'INTL');

    const badBenin9 = formatPhoneNumber('+229 197123456');
    assert.equal(badBenin9.isValid, false);

    const badBeninWrongPrefix = formatPhoneNumber('+229 0297123456');
    assert.equal(badBeninWrongPrefix.isValid, false);

    assert.equal(formatPhoneNumber('').isValid, false);
    assert.equal(formatPhoneNumber('1234').isValid, false);
    assert.equal(extractPhoneFromJid('2290197123456:12@s.whatsapp.net'), '2290197123456');
});

test('security — checkSecret rejette bankrdv_secret_2026 et refuse en fail-closed si secret absent', () => {
    const mockRes = () => {
        const res = { statusCode: 200, body: null };
        res.status = (code) => {
            res.statusCode = code;
            return res;
        };
        res.json = (payload) => {
            res.body = payload;
            return res;
        };
        return res;
    };

    // Fail-closed si secret non configuré
    const mwUnset = createSecretMiddleware(() => '');
    const resUnset = mockRes();
    let nextCalled = false;
    mwUnset({ headers: { 'x-bot-secret': 'bankrdv_secret_2026' } }, resUnset, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(resUnset.statusCode, 503);

    // Rejette ancien secret hardcodé même quand un vrai secret est défini
    const mwSet = createSecretMiddleware(() => 'super_secret_edu_ia_2026');
    const resOld = mockRes();
    mwSet({ headers: { 'x-bot-secret': 'bankrdv_secret_2026' } }, resOld, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(resOld.statusCode, 401);

    // Accepte le bon secret
    const resOk = mockRes();
    mwSet({ headers: { 'x-bot-secret': 'super_secret_edu_ia_2026' } }, resOk, () => { nextCalled = true; });
    assert.equal(nextCalled, true);

    assert.equal(safeSecretEqual('abc', 'abc'), true);
    assert.equal(safeSecretEqual('abc', 'abcd'), false);
});

test('security — TtlCache déduplication & SlidingWindowRateLimiter par utilisateur', () => {
    const cache = new TtlCache({ maxSize: 2, ttlMs: 1000 });
    cache.set('m1', true, 100);
    assert.equal(cache.has('m1', 500), true);
    assert.equal(cache.has('m1', 1200), false);

    cache.set('m2', true, 2000);
    cache.set('m3', true, 2000);
    cache.set('m4', true, 2000); // éviction LRU/FIFO de m2
    assert.equal(cache.has('m2', 2001), false);
    assert.equal(cache.has('m4', 2001), true);

    const limiter = new SlidingWindowRateLimiter({ maxRequests: 2, windowMs: 60000 });
    assert.equal(limiter.check('user1', 1000).allowed, true);
    assert.equal(limiter.check('user1', 2000).allowed, true);
    const blocked1 = limiter.check('user1', 3000);
    assert.equal(blocked1.allowed, false);
    assert.equal(blocked1.shouldNotify, true);
    const blocked2 = limiter.check('user1', 4000);
    assert.equal(blocked2.allowed, false);
    assert.equal(blocked2.shouldNotify, false); // pas de spam d'avertissement
});

test('media — parsing multimodal (texte, note vocale, image, PDF, réponse interactive)', async () => {
    const fakeDownloader = async () => Buffer.from('hello-media');

    // Note vocale
    const voiceParsed = await parseIncomingMessage(
        {
            message: {
                audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus', seconds: 12, fileLength: 11 }
            }
        },
        null,
        { enableMediaDownload: true, maxMediaBytes: 1024, downloader: fakeDownloader }
    );
    assert.equal(voiceParsed.messageType, 'voice_note');
    assert.equal(voiceParsed.media.ptt, true);
    assert.equal(voiceParsed.media.seconds, 12);
    assert.equal(Buffer.from(voiceParsed.media.base64, 'base64').toString(), 'hello-media');

    // Image d'exercice avec légende
    const imgParsed = await parseIncomingMessage(
        {
            message: {
                imageMessage: { caption: 'Aide-moi sur cet exercice de maths', mimetype: 'image/jpeg', fileLength: 11 }
            }
        },
        null,
        { enableMediaDownload: true, maxMediaBytes: 1024, downloader: fakeDownloader }
    );
    assert.equal(imgParsed.messageType, 'image');
    assert.equal(imgParsed.text, 'Aide-moi sur cet exercice de maths');
    assert.ok(imgParsed.media.base64);

    // Document PDF trop volumineux (téléchargement ignoré proprement)
    const bigPdf = await parseIncomingMessage(
        {
            message: {
                documentMessage: { fileName: 'cours_svt.pdf', mimetype: 'application/pdf', fileLength: 10_000_000 }
            }
        },
        null,
        { enableMediaDownload: true, maxMediaBytes: 1024, downloader: fakeDownloader }
    );
    assert.equal(bigPdf.messageType, 'document');
    assert.equal(bigPdf.media.fileName, 'cours_svt.pdf');
    assert.equal(bigPdf.media.base64, null);
    assert.match(bigPdf.media.downloadSkippedReason, /trop volumineux/i);

    // Réponse de liste interactive
    const listReply = await parseIncomingMessage(
        {
            message: {
                listResponseMessage: {
                    title: 'Mathématiques 3ème',
                    singleSelectReply: { selectedRowId: 'mat_3e' }
                }
            }
        },
        null
    );
    assert.equal(listReply.messageType, 'interactive');
    assert.equal(listReply.interactive.id, 'mat_3e');
});

test('media — construction payloads sortants multimodaux et menu interactif', () => {
    const rendered = formatInteractiveAsText({
        header: 'EDU-IA BENIN',
        body: 'Choisissez votre matière :',
        buttons: [
            { id: 'maths', title: 'Mathématiques' },
            { id: 'physique', title: 'Physique-Chimie' }
        ],
        footer: 'Répondez par le numéro'
    });
    assert.match(rendered, /\*EDU-IA BENIN\*/);
    assert.match(rendered, /1\. Mathématiques/);
    assert.match(rendered, /2\. Physique-Chimie/);

    const items = buildOutgoingPayloads({
        message: 'Voici votre fiche',
        pdfBase64: Buffer.from('%PDF-1.4').toString('base64'),
        pdfName: 'fiche.pdf',
        media: [{ type: 'voice_note', base64: Buffer.from('ogg').toString('base64') }]
    });
    assert.equal(items.length, 3);
    assert.equal(items[0].kind, 'text');
    assert.equal(items[1].kind, 'document');
    assert.equal(items[2].kind, 'audio');
    assert.equal(items[2].ptt, true);

    const baileysDoc = toBaileysMessageContent(items[1]);
    assert.ok(Buffer.isBuffer(baileysDoc.document));
    assert.equal(baileysDoc.fileName, 'fiche.pdf');
});

test('storage — OptOutStore & OutboxQueue (idempotence provider_ref + livraison asynchrone)', async () => {
    const optOut = new OptOutStore({ sessionId: 'test', dbContext: { active: false, pool: null } });
    await optOut.optOut('2290197123456');
    assert.equal(optOut.isOptedOut('2290197123456'), true);
    await optOut.optIn('2290197123456');
    assert.equal(optOut.isOptedOut('2290197123456'), false);

    const delivered = [];
    const queue = new OutboxQueue({
        sessionId: 'test',
        dbContext: { active: false, pool: null },
        sendIntervalMs: 10,
        maxRetries: 2,
        sender: async (job) => {
            delivered.push(job);
            return { jid: `${job.phone}@s.whatsapp.net`, messageIds: ['msg-1'] };
        }
    });

    const first = await queue.enqueue({
        providerRef: 'ref-unique-1',
        phone: '2290197123456',
        items: [{ kind: 'text', text: 'Bonjour EDU-IA' }]
    });
    assert.equal(first.duplicate, false);

    const dup = await queue.enqueue({
        providerRef: 'ref-unique-1',
        phone: '2290197123456',
        items: [{ kind: 'text', text: 'Doublon' }]
    });
    assert.equal(dup.duplicate, true);

    const res = await queue.waitForJob(first.job.id);
    assert.equal(res.jid, '2290197123456@s.whatsapp.net');
    assert.equal(delivered.length, 1);
});

test('human-behavior — temps de frappe proportionnel, présence composing/recording et lecture naturelle', async () => {
    const {
        computeTypingDurationMs,
        simulateHumanTyping,
        simulateHumanIncomingRead
    } = require('../src/human-behavior');

    const fixedRng = () => 0.5;
    const shortMs = computeTypingDurationMs('Bonjour', { rng: fixedRng });
    const longMs = computeTypingDurationMs('A'.repeat(300), { rng: fixedRng });
    assert.ok(shortMs >= 1800 && shortMs <= 9500);
    assert.ok(longMs > shortMs && longMs <= 9500);

    const events = [];
    const sleeps = [];
    const fakeSock = {
        presenceSubscribe: async (jid) => events.push(['subscribe', jid]),
        sendPresenceUpdate: async (state, jid) => events.push([state, jid]),
        readMessages: async (keys) => events.push(['read', keys.length])
    };

    const result = await simulateHumanTyping(
        fakeSock,
        '2290197123456@s.whatsapp.net',
        { kind: 'text', text: 'Bonjour cher collègue, voici votre fiche pédagogique APC prête.' },
        {
            enabled: true,
            sleepFn: async (ms) => sleeps.push(ms),
            rng: fixedRng
        }
    );
    assert.equal(result.simulated, true);
    assert.equal(result.presenceState, 'composing');
    assert.equal(events[0][0], 'subscribe');
    assert.equal(events[1][0], 'composing');
    assert.equal(events[events.length - 1][0], 'paused');
    assert.ok(sleeps.length >= 3);

    const audioEvents = [];
    await simulateHumanTyping(
        { sendPresenceUpdate: async (state) => audioEvents.push(state) },
        '2290197123456@s.whatsapp.net',
        { kind: 'audio' },
        { enabled: true, sleepFn: async () => {}, rng: fixedRng }
    );
    assert.equal(audioEvents[0], 'recording');
    assert.equal(audioEvents[audioEvents.length - 1], 'paused');

    await simulateHumanIncomingRead(
        fakeSock,
        { key: { id: 'm-1', remoteJid: '2290197123456@s.whatsapp.net' } },
        { enabled: true, sleepFn: async () => {}, rng: fixedRng }
    );
    assert.ok(events.some(([kind, count]) => kind === 'read' && count === 1));
});

test('human-behavior — HumanPacingController (max 5/min, vague de 5 personnes + pause 5 min, plage horaire Bénin)', () => {
    const { HumanPacingController } = require('../src/human-behavior');

    // 02h30 heure du Bénin (01h30 UTC)
    const nightBenin = Date.UTC(2026, 11, 3, 1, 30, 0);
    // 10h30 heure du Bénin (09h30 UTC)
    const dayBenin = Date.UTC(2026, 11, 3, 9, 30, 0);

    const pacing = new HumanPacingController({
        enabled: true,
        minInterMessageMs: 8000,
        maxInterMessageMs: 12000,
        perMinuteLimit: 5,
        batchRestEvery: 5,
        batchRestMinMs: 300000, // 5 min
        batchRestMaxMs: 300000, // 5 min exact pour déterminisme du test
        hourlyLimit: 50,
        dailyLimit: 120,
        quietHoursEnabled: true,
        activeHourStart: 7,
        activeHourEnd: 22,
        utcOffsetHours: 1,
        rng: () => 0.5
    });

    // Campagne bloquée la nuit (02h30 Bénin)
    const nightCampaign = pacing.checkBeforeSend({ providerRef: 'camp:seg1:u1', isSync: false }, nightBenin);
    assert.equal(nightCampaign.allowed, false);
    assert.match(nightCampaign.reason, /quiet_hours/);
    assert.ok(nightCampaign.waitMs > 0);

    // Réponse interactive ou test admin autorisé même la nuit
    const nightReply = pacing.checkBeforeSend({ providerRef: 'auto-reply:wamid-1', isSync: false }, nightBenin);
    assert.equal(nightReply.allowed, true);
    const nightAdminTest = pacing.checkBeforeSend({ providerRef: 'admin-test:123', isSync: true }, nightBenin);
    assert.equal(nightAdminTest.allowed, true);

    // Vague 1 : 5 envois groupés autorisés en moins d'1 minute
    for (let i = 0; i < 5; i++) {
        const ts = dayBenin + i * 8000;
        const job = { providerRef: `camp:wave1:u${i + 1}`, isSync: false };
        assert.equal(pacing.checkBeforeSend(job, ts).allowed, true);
        const res = pacing.recordSendAndComputeNextDelayMs(ts, job);
        if (i < 4) {
            assert.equal(res.isBatchRest, false);
            assert.ok(res.delayMs >= 8000 && res.delayMs <= 12000);
        } else {
            // 5e destinataire -> pause de 5 minutes déclenchée
            assert.equal(res.isBatchRest, true);
            assert.equal(res.delayMs, 300000);
        }
    }

    // 6e destinataire immédiatement bloqué pendant la pause entre vagues
    const after5Ts = dayBenin + 40000;
    const sixthBlocked = pacing.checkBeforeSend({ providerRef: 'camp:wave2:u6', isSync: false }, after5Ts);
    assert.equal(sixthBlocked.allowed, false);
    assert.match(sixthBlocked.reason, /batch_cooldown/);
    assert.ok(sixthBlocked.waitMs >= 290000);

    // Pendant la pause de 5 minutes d'une campagne, une réponse interactive reste autorisée
    const replyDuringPause = pacing.checkBeforeSend({ providerRef: 'auto-reply:wamid-9', isSync: false }, after5Ts);
    assert.equal(replyDuringPause.allowed, true);

    const stats = pacing.getStats(after5Ts);
    assert.equal(stats.sentLastMinute, 5);
    assert.equal(stats.perMinuteLimit, 5);
    assert.equal(stats.batchRestEvery, 5);
    assert.equal(stats.batchRestMinMinutes, 5);
    assert.ok(stats.batchCooldownRemainingSec > 0);

    // Après 5 minutes (300 000 ms depuis le 5e envoi), la vague 2 (5 personnes suivantes) repart !
    const wave2Start = dayBenin + 4 * 8000 + 300000;
    const sixthAllowed = pacing.checkBeforeSend({ providerRef: 'camp:wave2:u6', isSync: false }, wave2Start);
    assert.equal(sixthAllowed.allowed, true);
});

test('human-behavior — GlobalHumanSendGate sérialise tous les envois (>= 5s entre deux destinataires différents, jamais 2 envois à la même seconde)', async () => {
    const { GlobalHumanSendGate } = require('../src/human-behavior');

    let fakeNow = 1_700_000_000_000;
    const sleeps = [];
    const sendLog = [];

    const gate = new GlobalHumanSendGate({
        enabled: true,
        minDifferentRecipientGapMs: 5000,
        minSameRecipientGapMs: 1200,
        jitterMaxMs: 0,
        nowFn: () => fakeNow,
        sleepFn: async (ms) => {
            sleeps.push(ms);
            fakeNow += ms;
        }
    });

    // Lancer 3 envois en parallèle (2 destinataires différents + 1 second item au même destinataire)
    await Promise.all([
        gate.runExclusive('2290197000001@s.whatsapp.net', async () => {
            sendLog.push({ jid: 'A', at: fakeNow });
            return 'ok-1';
        }),
        gate.runExclusive('2290197000002@s.whatsapp.net', async () => {
            sendLog.push({ jid: 'B', at: fakeNow });
            return 'ok-2';
        }),
        gate.runExclusive('2290197000002@s.whatsapp.net', async () => {
            sendLog.push({ jid: 'B2', at: fakeNow });
            return 'ok-3';
        })
    ]);

    assert.equal(sendLog.length, 3);
    // Jamais à la même seconde, et >= 5 000 ms entre destinataire A et destinataire B
    assert.ok(sendLog[1].at - sendLog[0].at >= 5000);
    // >= 1 200 ms entre deux messages successifs au même destinataire B
    assert.ok(sendLog[2].at - sendLog[1].at >= 1200);
    assert.equal(gate.getStats().totalSerializedSends, 3);
    assert.equal(gate.getStats().minDifferentRecipientGapSec, 5);
});

test('session-resilience — classifyDisconnectAction ne détruit JAMAIS la session sur 405/500/403/440 et gère le 401 en 2 étapes', () => {
    const { classifyDisconnectAction } = require('../src/session-resilience');

    // Erreurs transitoires (anciennement destructrices !) : jamais d'effacement
    for (const code of [405, 403, 411, 500, 408, 428, 503]) {
        const res = classifyDisconnectAction({ statusCode: code, ownsLease: true });
        assert.equal(res.clearSession, false, `code ${code} ne doit jamais effacer la session`);
        assert.equal(res.action, 'reconnect_backoff');
    }

    // 515 restartRequired -> reconnexion rapide
    const restart515 = classifyDisconnectAction({ statusCode: 515, ownsLease: true });
    assert.equal(restart515.action, 'reconnect_fast');
    assert.equal(restart515.clearSession, false);
    assert.equal(restart515.delayMs, 2000);

    // 440 alors qu'une nouvelle instance Render détient le bail -> step_down silencieux sans effacer
    const replacedOld = classifyDisconnectAction({ statusCode: 440, ownsLease: false });
    assert.equal(replacedOld.action, 'step_down');
    assert.equal(replacedOld.clearSession, false);

    // 440 alors que NOUS détenons toujours le bail -> reconnexion automatique (ne reste plus mort !)
    const replacedOwner = classifyDisconnectAction({ statusCode: 440, ownsLease: true });
    assert.equal(replacedOwner.action, 'reconnect_backoff');
    assert.equal(replacedOwner.clearSession, false);
    assert.ok(replacedOwner.delayMs >= 5000);

    // 1er 401 -> revérifier sans effacer ; 2e 401 -> reset + nouveau QR
    const first401 = classifyDisconnectAction({ statusCode: 401, consecutive401Count: 1, ownsLease: true });
    assert.equal(first401.action, 'verify_then_reset');
    assert.equal(first401.clearSession, false);

    const second401 = classifyDisconnectAction({ statusCode: 401, consecutive401Count: 2, ownsLease: true });
    assert.equal(second401.action, 'reset_and_qr');
    assert.equal(second401.clearSession, true);

    const deviceRemoved = classifyDisconnectAction({
        statusCode: 401,
        errorMessage: 'device_removed',
        consecutive401Count: 1,
        ownsLease: true
    });
    assert.equal(deviceRemoved.action, 'reset_and_qr');
    assert.equal(deviceRemoved.clearSession, true);
});

test('session-resilience — SessionLeaseManager coordonne la passation Render (handover) et stoppe l\'ancien conteneur', async () => {
    const { SessionLeaseManager } = require('../src/session-resilience');

    // Simuler une table whatsapp_session_leases en mémoire
    let leaseRow = {
        session_id: 'edu_ia_benin_whatsapp',
        owner_id: 'old-container-A',
        age_ms: 4000,
        released_at: null
    };

    const fakePool = {
        query: async (sql, params) => {
            if (sql.includes('CREATE TABLE')) return { rows: [] };
            if (sql.includes('SELECT owner_id')) {
                return { rows: leaseRow ? [leaseRow] : [] };
            }
            if (sql.includes('INSERT INTO whatsapp_session_leases')) {
                leaseRow = {
                    session_id: params[0],
                    owner_id: params[1],
                    age_ms: 0,
                    released_at: null
                };
                return { rows: [leaseRow] };
            }
            if (sql.includes('SET heartbeat_at = NOW()')) {
                if (leaseRow && leaseRow.session_id === params[0] && leaseRow.owner_id === params[1]) {
                    return { rows: [{ owner_id: leaseRow.owner_id }] };
                }
                return { rows: [] };
            }
            if (sql.includes('SET released_at = NOW()')) {
                if (leaseRow && leaseRow.owner_id === params[1]) {
                    leaseRow.released_at = new Date();
                }
                return { rows: [] };
            }
            return { rows: [] };
        }
    };

    const dbContext = { active: true, pool: fakePool };
    const sleeps = [];
    let oldSteppedDown = false;

    const oldLease = new SessionLeaseManager({
        sessionId: 'edu_ia_benin_whatsapp',
        instanceId: 'old-container-A',
        dbContext,
        heartbeatIntervalMs: 60000,
        onLeaseLost: async () => { oldSteppedDown = true; }
    });

    const newLease = new SessionLeaseManager({
        sessionId: 'edu_ia_benin_whatsapp',
        instanceId: 'new-container-B',
        dbContext,
        handoverWaitMs: 6000,
        heartbeatIntervalMs: 60000,
        sleepFn: async (ms) => { sleeps.push(ms); }
    });

    // 1. Le nouveau conteneur B démarre pendant un redéploiement Render : il détecte A, prend le bail et attend 6s
    const claim = await newLease.claimOwnership();
    assert.equal(claim.claimed, true);
    assert.equal(claim.waitedForHandover, true);
    assert.equal(claim.previousOwner, 'old-container-A');
    assert.deepEqual(sleeps, [6000]);
    assert.equal(newLease.ownsLease, true);

    // 2. L'ancien conteneur A vérifie son bail : il perd la propriété et déclenche onLeaseLost (zéro écrasement creds !)
    const oldStillOwner = await oldLease.verifyOwnership();
    assert.equal(oldStillOwner, false);
    assert.equal(oldLease.ownsLease, false);
    assert.equal(oldSteppedDown, true);

    // 3. Le nouveau conteneur B reste propriétaire actif
    assert.equal(await newLease.verifyOwnership(), true);

    // 4. Si aucune autre instance active n'existe en BD (ex. échec transitoire au démarrage),
    // verifyOwnership ré-acquiert le bail au lieu de couper le bot
    leaseRow = null;
    let falseStepDown = false;
    const orphanLease = new SessionLeaseManager({
        sessionId: 'edu_ia_benin_whatsapp',
        instanceId: 'container-C',
        dbContext,
        heartbeatIntervalMs: 60000,
        onLeaseLost: async () => { falseStepDown = true; }
    });
    assert.equal(await orphanLease.verifyOwnership(), true);
    assert.equal(orphanLease.ownsLease, true);
    assert.equal(falseStepDown, false);
    assert.equal(leaseRow.owner_id, 'container-C');

    await newLease.release();
    await oldLease.release();
    await orphanLease.release();
});

test('session-resilience — isWebSocketClosed détecte Baileys WebSocketClient fermé', () => {
    const { isWebSocketClosed } = require('../src/session-resilience');
    assert.equal(isWebSocketClosed(null), false);
    assert.equal(isWebSocketClosed({ ws: { isClosed: false, isClosing: false, socket: { readyState: 1 } } }), false);
    assert.equal(isWebSocketClosed({ ws: { isClosed: true, isClosing: false } }), true);
    assert.equal(isWebSocketClosed({ ws: { isClosed: false, isClosing: true } }), true);
    assert.equal(isWebSocketClosed({ ws: { socket: { readyState: 3 } } }), true);
});

test('session-resilience — resolveWhatsAppVersion privilégie wa.web live quand GitHub renvoie 404/obsolète', async () => {
    const { resolveWhatsAppVersion } = require('../src/session-resilience');

    // Cas 1 : fetchLatestWaWebVersion réussit -> utilisé en priorité même si fetchBaileysVersion échoue
    const live = await resolveWhatsAppVersion({
        fetchWaWebVersion: async () => ({ version: [2, 3000, 1057597896], isLatest: true }),
        fetchBaileysVersion: async () => ({ version: [2, 3000, 1023223821], isLatest: false })
    });
    assert.deepEqual(live.version, [2, 3000, 1057597896]);
    assert.equal(live.source, 'wa_web_live');

    // Cas 2 : erreur réseau transitoire -> réutilise la version en cache au lieu d'une vieille version 405
    const cached = await resolveWhatsAppVersion({
        fetchWaWebVersion: async () => { throw new Error('network error'); },
        fetchBaileysVersion: async () => ({ version: [2, 3000, 1023223821], isLatest: false })
    });
    assert.deepEqual(cached.version, [2, 3000, 1057597896]);
    assert.equal(cached.source, 'memory_cache');
});

test('storage & baileys v7 — splitStorageKeyId préserve les préfixes multi-tirets (lid-mapping, pre-key, message-secret)', async () => {
    const { splitStorageKeyId } = require('../src/storage');
    const { loadBaileys } = require('../src/baileys-loader');

    assert.deepEqual(splitStorageKeyId('pre-key-42'), { category: 'pre-key', id: '42' });
    assert.deepEqual(splitStorageKeyId('lid-mapping-2290195864403_reverse'), {
        category: 'lid-mapping',
        id: '2290195864403_reverse'
    });
    assert.deepEqual(splitStorageKeyId('app-state-sync-key-AAAA'), {
        category: 'app-state-sync-key',
        id: 'AAAA'
    });
    assert.deepEqual(splitStorageKeyId('message-secret-3EB01234'), {
        category: 'message-secret',
        id: '3EB01234'
    });
    assert.deepEqual(splitStorageKeyId('sender-key-memory-group@g.us'), {
        category: 'sender-key-memory',
        id: 'group@g.us'
    });
    assert.equal(splitStorageKeyId('creds'), null);

    const baileys = await loadBaileys();
    assert.equal(typeof baileys.makeWASocket, 'function');
    assert.equal(typeof baileys.fetchLatestWaWebVersion, 'function');
    assert.equal(typeof baileys.useMultiFileAuthState, 'function');
    assert.equal(typeof baileys.downloadMediaMessage, 'function');
});

test('human-behavior — hydratation PostgreSQL post-redémarrage & coupe-circuit restriction Meta (429/403)', async () => {
    const {
        HumanPacingController,
        GlobalHumanSendGate,
        isMetaRestrictionError
    } = require('../src/human-behavior');

    assert.equal(isMetaRestrictionError({ output: { statusCode: 429 } }), true);
    assert.equal(isMetaRestrictionError(new Error('WhatsApp rate-overlimit detected')), true);
    assert.equal(isMetaRestrictionError(new Error('Account temporarily restricted')), true);
    assert.equal(isMetaRestrictionError(new Error('Connection timeout')), false);

    // 10h30 heure du Bénin (09h30 UTC)
    const now = Date.UTC(2026, 11, 4, 9, 30, 0);
    const pacing = new HumanPacingController({
        enabled: true,
        batchRestEvery: 3,
        batchRestMinMs: 480000, // 8 min
        batchRestMaxMs: 720000,
        hourlyLimit: 12,
        dailyLimit: 35,
        nowFn: () => now
    });

    // Simuler 3 envois groupés juste avant un redémarrage Render (il y a 90s, 60s, 30s)
    const hyd = pacing.hydrateRecentSends(
        [
            { provider_ref: 'camp:c1:u1', phone: '2290197000001', updated_at: new Date(now - 90_000).toISOString() },
            { provider_ref: 'camp:c1:u2', phone: '2290197000002', updated_at: new Date(now - 60_000).toISOString() },
            { provider_ref: 'camp:c1:u3', phone: '2290197000003', updated_at: new Date(now - 30_000).toISOString() }
        ],
        now
    );
    assert.equal(hyd.hydrated, 3);
    // Après redémarrage, la pause de 8 min reste active et bloque immédiatement le 4e envoi
    const blockedAfterRestart = pacing.checkBeforeSend({ providerRef: 'camp:c1:u4', isSync: false }, now);
    assert.equal(blockedAfterRestart.allowed, false);
    assert.match(blockedAfterRestart.reason, /batch_cooldown/);

    // Coupe-circuit d'urgence sur erreur Meta -> bloque les envois groupés pendant 60 min
    pacing.triggerEmergencyCooldown(60 * 60 * 1000, 'meta_429', now);
    const blockedEmergency = pacing.checkBeforeSend({ providerRef: 'camp:c1:u5', isSync: false }, now + 500_000);
    assert.equal(blockedEmergency.allowed, false);
    assert.match(blockedEmergency.reason, /emergency_cooldown/);

    // GlobalHumanSendGate hydraté via seedLastSent garantit >= 8s dès le 1er envoi après redémarrage
    let fakeNow = now;
    const sleeps = [];
    const gate = new GlobalHumanSendGate({
        enabled: true,
        minDifferentRecipientGapMs: 8000,
        jitterMaxMs: 0,
        nowFn: () => fakeNow,
        sleepFn: async (ms) => {
            sleeps.push(ms);
            fakeNow += ms;
        }
    });
    gate.seedLastSent(now - 2000, '2290197000003@s.whatsapp.net');
    await gate.runExclusive('2290197000004@s.whatsapp.net', async () => 'ok');
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 6000, `attendu >= 6000ms, reçu ${sleeps[0]}ms`);
});

test('storage — OutboxQueue.retryFailed prévisualise, filtre STOP/purges manuelles, remet en file PG et respecte les vagues de 3 / pause 8 min', async () => {
    const { HumanPacingController } = require('../src/human-behavior');
    const optOut = new OptOutStore({ sessionId: 'edu_ia_benin_whatsapp', dbContext: { active: false, pool: null } });
    await optOut.optOut('2290197000099');

    // Simuler une table whatsapp_outbox PostgreSQL avec différents motifs d'échec
    const fakeRows = [
        {
            id: 'job-fail-1',
            provider_ref: 'auto-low-credit:bw-1:u1:attempt:1',
            phone: '2290197000001',
            legacy_fallback: null,
            payload_json: JSON.stringify([{ kind: 'text', text: 'Relance 1' }]),
            status: 'failed',
            attempts: 1,
            last_error: 'bad-request',
            created_at: '2026-12-12T10:00:00Z',
            updated_at: '2026-12-12T10:01:00Z'
        },
        {
            id: 'job-fail-2',
            provider_ref: 'auto-dormant-j3:u2:attempt:1',
            phone: '2290197000002',
            legacy_fallback: null,
            payload_json: JSON.stringify([{ kind: 'text', text: 'Relance 2' }]),
            status: 'failed',
            attempts: 2,
            last_error: 'bad-request',
            created_at: '2026-12-12T10:02:00Z',
            updated_at: '2026-12-12T10:03:00Z'
        },
        {
            id: 'job-fail-optout',
            provider_ref: 'auto-low-credit:bw-1:u99:attempt:1',
            phone: '2290197000099',
            legacy_fallback: null,
            payload_json: JSON.stringify([{ kind: 'text', text: 'Opted out' }]),
            status: 'failed',
            attempts: 1,
            last_error: 'bad-request',
            created_at: '2026-12-12T10:04:00Z',
            updated_at: '2026-12-12T10:05:00Z'
        },
        {
            id: 'job-fail-cleared',
            provider_ref: 'camp:old:u3',
            phone: '2290197000003',
            legacy_fallback: null,
            payload_json: JSON.stringify([{ kind: 'text', text: 'Purgé' }]),
            status: 'failed',
            attempts: 0,
            last_error: 'meta_restriction_emergency_clear',
            created_at: '2026-12-12T10:06:00Z',
            updated_at: '2026-12-12T10:07:00Z'
        }
    ];

    const fakePool = {
        async query(sql, params) {
            if (/SELECT id, provider_ref, phone/.test(sql)) {
                return { rows: fakeRows.filter((r) => r.status === 'failed') };
            }
            if (/UPDATE whatsapp_outbox\s+SET status = 'pending', attempts = 0/.test(sql)) {
                const ids = new Set(params[1]);
                const updated = [];
                for (const row of fakeRows) {
                    if (row.status === 'failed' && ids.has(row.id)) {
                        row.status = 'pending';
                        row.attempts = 0;
                        row.last_error = null;
                        updated.push(row);
                    }
                }
                return { rows: updated, rowCount: updated.length };
            }
            return { rows: [], rowCount: 0 };
        }
    };

    // Heure active Bénin (10h30 WAT = 09h30 UTC), vague de 3 + pause 8 min
    const now = Date.UTC(2026, 11, 13, 9, 30, 0);
    const pacing = new HumanPacingController({
        enabled: true,
        minInterMessageMs: 8000,
        maxInterMessageMs: 8000,
        batchRestEvery: 3,
        batchRestMinMs: 480000,
        batchRestMaxMs: 480000,
        nowFn: () => now
    });

    const queue = new OutboxQueue({
        sessionId: 'edu_ia_benin_whatsapp',
        dbContext: { active: true, pool: fakePool },
        pacingController: pacing,
        optOutStore: optOut,
        sender: async () => ({ jid: 'ok', messageIds: ['m1'] })
    });
    // Garder la file en pause pour inspecter la remise en file sans lancer de timers asynchrones
    queue.pause(true);

    // 1. Aperçu dryRun par défaut : exclut STOP (1) et purge manuelle (1), garde les 2 bad-request
    const preview = await queue.retryFailed({ dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.totalFailed, 4);
    assert.equal(preview.eligibleCount, 2);
    assert.equal(preview.wouldRequeueCount, 2);
    assert.equal(preview.excludedOptedOutCount, 1);
    assert.equal(preview.excludedManuallyClearedCount, 1);
    assert.equal(preview.queueLength, 0);
    assert.equal(preview.errorBreakdown[0].error, 'bad-request');
    assert.equal(preview.errorBreakdown[0].count, 3);

    // 2. Aperçu avec includeManuallyCleared=true -> 3 éligibles (toujours sans le STOP)
    const previewWithCleared = await queue.retryFailed({ dryRun: true, includeManuallyCleared: true });
    assert.equal(previewWithCleared.eligibleCount, 3);
    assert.equal(previewWithCleared.excludedOptedOutCount, 1);
    assert.equal(previewWithCleared.excludedManuallyClearedCount, 0);

    // 3. Exécution réelle (sans les purges manuelles) -> remet exactement les 2 en pending + mémoire RAM
    const executed = await queue.retryFailed({ dryRun: false, includeManuallyCleared: false });
    assert.equal(executed.dryRun, false);
    assert.equal(executed.requeuedCount, 2);
    assert.deepEqual(executed.requeuedJobIds, ['job-fail-1', 'job-fail-2']);
    assert.deepEqual(executed.requeuedProviderRefs, [
        'auto-low-credit:bw-1:u1:attempt:1',
        'auto-dormant-j3:u2:attempt:1'
    ]);
    assert.equal(queue.length, 2);
    assert.equal(fakeRows[0].status, 'pending');
    assert.equal(fakeRows[1].status, 'pending');
    assert.equal(fakeRows[2].status, 'failed'); // STOP jamais remis en file
    assert.equal(fakeRows[3].status, 'failed'); // purge manuelle exclue

    // 4. Un 2e appel immédiat ne duplique rien (0 nouveaux éligibles)
    const secondCall = await queue.retryFailed({ dryRun: false, includeManuallyCleared: false });
    assert.equal(secondCall.requeuedCount, 0);
    assert.equal(queue.length, 2);
});
