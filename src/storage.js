const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
const { loadBaileys } = require('./baileys-loader');
const { formatPhoneNumber } = require('./phone');

function expandOptOutPhoneVariants(rawPhone) {
    const rawDigits = String(rawPhone || '').replace(/\D/g, '');
    if (!rawDigits) return [];
    const variants = new Set([rawDigits]);
    const formatted = formatPhoneNumber(rawPhone);
    if (formatted?.isValid) {
        if (formatted.full) variants.add(formatted.full);
        if (formatted.legacyFallback) variants.add(formatted.legacyFallback);
    }
    return Array.from(variants);
}

// Préfixes connus de clés Signal/Baileys v6 & v7 (triés du plus long au plus court pour éviter les collisions de préfixe)
const KNOWN_SIGNAL_KEY_TYPES = [
    'app-state-sync-version',
    'app-state-sync-key',
    'sender-key-memory',
    'message-secret',
    'device-list',
    'lid-mapping',
    'sender-key',
    'pre-key',
    'tctoken',
    'session'
];

function splitStorageKeyId(keyId) {
    if (!keyId || keyId === 'creds') return null;
    for (const type of KNOWN_SIGNAL_KEY_TYPES) {
        const prefix = `${type}-`;
        if (keyId.startsWith(prefix) && keyId.length > prefix.length) {
            return { category: type, id: keyId.slice(prefix.length) };
        }
    }
    const dashIdx = keyId.indexOf('-');
    if (dashIdx > 0 && dashIdx < keyId.length - 1) {
        return { category: keyId.slice(0, dashIdx), id: keyId.slice(dashIdx + 1) };
    }
    return null;
}

/**
 * Initialise un pool PostgreSQL partagé (sessions, baux, opt-outs, outbox) avec tolérance
 * aux réveils à froid NeonDB (jusqu'à 4 tentatives avec backoff avant fallback local).
 */
async function initDatabase(pgConfig, { maxAttempts = 4, baseDelayMs = 2000, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    if (!pgConfig) {
        return { pool: null, active: false, status: 'Stockage local exclusif (aucune base PostgreSQL configurée)' };
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const pool = new Pool(pgConfig);
        pool.on('error', (err) => {
            console.warn('⚠️ Erreur pool PostgreSQL (non bloquante) :', err.message);
        });

        try {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS whatsapp_sessions (
                    session_id VARCHAR(100) NOT NULL,
                    key_id VARCHAR(255) NOT NULL,
                    data TEXT NOT NULL,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (session_id, key_id)
                );
            `);

            await pool.query(`
                CREATE TABLE IF NOT EXISTS whatsapp_session_leases (
                    session_id VARCHAR(100) PRIMARY KEY,
                    owner_id VARCHAR(120) NOT NULL,
                    heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    released_at TIMESTAMPTZ
                );
            `);

            await pool.query(`
                CREATE TABLE IF NOT EXISTS whatsapp_optouts (
                    session_id VARCHAR(100) NOT NULL,
                    phone VARCHAR(32) NOT NULL,
                    reason VARCHAR(120) DEFAULT 'user_stop',
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (session_id, phone)
                );
            `);

            await pool.query(`
                CREATE TABLE IF NOT EXISTS whatsapp_outbox (
                    id VARCHAR(64) PRIMARY KEY,
                    session_id VARCHAR(100) NOT NULL,
                    provider_ref VARCHAR(160),
                    phone VARCHAR(32) NOT NULL,
                    legacy_fallback VARCHAR(32),
                    payload_json TEXT NOT NULL,
                    status VARCHAR(24) NOT NULL DEFAULT 'pending',
                    attempts INT NOT NULL DEFAULT 0,
                    last_error TEXT,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
            `);

            await pool.query(`
                CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_status
                ON whatsapp_outbox (session_id, status, created_at);
            `);

            await pool.query(`
                CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_outbox_provider_ref
                ON whatsapp_outbox (session_id, provider_ref)
                WHERE provider_ref IS NOT NULL;
            `);

            return {
                pool,
                active: true,
                status: 'PostgreSQL / NeonDB (avec miroir local synchronisé)'
            };
        } catch (err) {
            lastErr = err;
            const isQuota = Boolean(err?.message && /quota|compute time|limit exceeded/i.test(err.message));
            console.warn(
                `⚠️ Connexion PostgreSQL tentative ${attempt}/${maxAttempts} échouée : ${err.message}`
            );
            try {
                await pool.end();
            } catch (e) { }

            if (isQuota || attempt >= maxAttempts) {
                break;
            }
            await sleepFn(baseDelayMs * attempt);
        }
    }

    console.error('⚠️ Base PostgreSQL indisponible après plusieurs tentatives :', lastErr?.message);
    return {
        pool: null,
        active: false,
        status: 'Stockage local (PostgreSQL indisponible ou quota dépassé)'
    };
}

/**
 * Adaptateur d'authentification hybride corrigé :
 * synchronise à la fois `creds` ET toutes les clés Signal (`keys`) vers le miroir local ET PostgreSQL,
 * avec garde-fou d'écriture (`canWriteDb`) pour empêcher un ancien conteneur Render d'écraser les clés
 * du nouveau conteneur lors d'un redéploiement.
 */
async function useHybridAuthState({ sessionId, authDir, dbContext, canWriteDb = () => true }) {
    const { useMultiFileAuthState, BufferJSON, initAuthCreds, proto } = await loadBaileys();

    if (!fs.existsSync(authDir)) {
        fs.mkdirSync(authDir, { recursive: true });
    }

    const localAuthState = await useMultiFileAuthState(authDir);
    const cache = new Map();
    const pendingWrites = new Set();

    let dbActive = Boolean(dbContext?.active && dbContext?.pool);
    const pool = dbContext?.pool || null;

    const disableDbOnQuota = (err) => {
        if (err?.message && /quota|compute time|limit exceeded/i.test(err.message)) {
            console.warn('⚠️ Quota PostgreSQL/NeonDB atteint : bascule automatique sur le miroir local.');
            dbActive = false;
            if (dbContext) {
                dbContext.active = false;
                dbContext.status = 'Stockage local (quota PostgreSQL atteint)';
            }
        }
    };

    const syncLocalCreds = async (credsObj) => {
        try {
            if (localAuthState.state.creds !== credsObj) {
                for (const key of Object.keys(localAuthState.state.creds)) {
                    delete localAuthState.state.creds[key];
                }
                Object.assign(localAuthState.state.creds, credsObj);
            }
            await localAuthState.saveCreds();
        } catch (err) {
            console.warn('⚠️ Erreur écriture miroir local creds :', err.message);
        }
    };

    if (dbActive && pool) {
        try {
            const res = await pool.query(
                'SELECT key_id, data FROM whatsapp_sessions WHERE session_id = $1',
                [sessionId]
            );
            const keysToMirror = {};
            for (const row of res.rows) {
                try {
                    const parsed = JSON.parse(row.data, BufferJSON.reviver);
                    cache.set(row.key_id, parsed);

                    if (row.key_id !== 'creds') {
                        const split = splitStorageKeyId(row.key_id);
                        if (split) {
                            if (!keysToMirror[split.category]) keysToMirror[split.category] = {};
                            keysToMirror[split.category][split.id] = parsed;
                        }
                    }
                } catch (e) { }
            }

            if (cache.has('creds')) {
                await syncLocalCreds(cache.get('creds'));
            }
            if (Object.keys(keysToMirror).length > 0) {
                try {
                    await localAuthState.state.keys.set(keysToMirror);
                } catch (e) { }
            }
            console.log(`🗄️ Session "${sessionId}" chargée depuis PostgreSQL (${cache.size} clés synchronisées avec le miroir local).`);
        } catch (err) {
            console.error('⚠️ Lecture initiale PostgreSQL échouée :', err.message);
            disableDbOnQuota(err);
        }
    }

    const writeDbKey = async (keyId, data) => {
        cache.set(keyId, data);
        if (!dbActive || !pool || !canWriteDb()) return;

        const promise = (async () => {
            try {
                const value = JSON.stringify(data, BufferJSON.replacer);
                await pool.query(
                    `INSERT INTO whatsapp_sessions (session_id, key_id, data, updated_at)
                     VALUES ($1, $2, $3, NOW())
                     ON CONFLICT (session_id, key_id)
                     DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
                    [sessionId, keyId, value]
                );
            } catch (err) {
                console.error(`⚠️ Erreur écriture BD [${keyId}] :`, err.message);
                disableDbOnQuota(err);
            }
        })();

        pendingWrites.add(promise);
        try {
            await promise;
        } finally {
            pendingWrites.delete(promise);
        }
    };

    const deleteDbKey = async (keyId) => {
        cache.delete(keyId);
        if (!dbActive || !pool || !canWriteDb()) return;

        const promise = (async () => {
            try {
                await pool.query(
                    'DELETE FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2',
                    [sessionId, keyId]
                );
            } catch (err) {
                console.error(`⚠️ Erreur suppression BD [${keyId}] :`, err.message);
                disableDbOnQuota(err);
            }
        })();

        pendingWrites.add(promise);
        try {
            await promise;
        } finally {
            pendingWrites.delete(promise);
        }
    };

    // Unifier la référence `creds` entre cache RAM, miroir local et socket Baileys
    let creds = cache.get('creds') || localAuthState.state.creds;
    if (!creds) {
        creds = initAuthCreds();
    }
    cache.set('creds', creds);
    if (localAuthState.state.creds !== creds) {
        for (const key of Object.keys(localAuthState.state.creds)) {
            delete localAuthState.state.creds[key];
        }
        Object.assign(localAuthState.state.creds, creds);
        creds = localAuthState.state.creds;
        cache.set('creds', creds);
    }

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const result = {};
                    const missingIds = [];

                    for (const id of ids) {
                        const keyId = `${type}-${id}`;
                        let value = cache.get(keyId);

                        if (value === undefined) {
                            missingIds.push(id);
                            continue;
                        }

                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        if (value) {
                            result[id] = value;
                        }
                    }

                    if (missingIds.length > 0) {
                        // 1. Vérifier le miroir local
                        const localFound = await localAuthState.state.keys.get(type, missingIds);
                        const stillMissing = [];

                        for (const id of missingIds) {
                            let value = localFound[id];
                            if (value) {
                                cache.set(`${type}-${id}`, value);
                                result[id] = value;
                            } else {
                                stillMissing.push(id);
                            }
                        }

                        // 2. Sinon vérifier PostgreSQL si actif
                        if (stillMissing.length > 0 && dbActive && pool) {
                            for (const id of stillMissing) {
                                const keyId = `${type}-${id}`;
                                try {
                                    const dbRes = await pool.query(
                                        'SELECT data FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2',
                                        [sessionId, keyId]
                                    );
                                    if (dbRes.rows.length > 0) {
                                        let value = JSON.parse(dbRes.rows[0].data, BufferJSON.reviver);
                                        cache.set(keyId, value);
                                        if (type === 'app-state-sync-key' && value) {
                                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                                        }
                                        result[id] = value;
                                    }
                                } catch (err) {
                                    disableDbOnQuota(err);
                                }
                            }
                        }
                    }

                    return result;
                },
                set: async (data) => {
                    // 1. Miroir local complet (garantit un fallback sans perte de clés Signal)
                    try {
                        await localAuthState.state.keys.set(data);
                    } catch (err) {
                        console.warn('⚠️ Erreur écriture miroir local keys :', err.message);
                    }

                    // 2. Cache RAM + PostgreSQL
                    const tasks = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const keyId = `${category}-${id}`;
                            if (value) {
                                tasks.push(writeDbKey(keyId, value));
                            } else {
                                tasks.push(deleteDbKey(keyId));
                            }
                        }
                    }
                    await Promise.all(tasks);
                },
                listIds: async function* (type) {
                    const seen = new Set();
                    const prefix = `${type}-`;
                    for (const keyId of cache.keys()) {
                        if (keyId.startsWith(prefix)) {
                            const id = keyId.slice(prefix.length);
                            if (!seen.has(id)) {
                                seen.add(id);
                                yield id;
                            }
                        }
                    }
                    if (typeof localAuthState.state.keys.listIds === 'function') {
                        for await (const id of localAuthState.state.keys.listIds(type)) {
                            if (!seen.has(id)) {
                                seen.add(id);
                                yield id;
                            }
                        }
                    }
                },
                clear: async () => {
                    for (const keyId of Array.from(cache.keys())) {
                        if (keyId !== 'creds') cache.delete(keyId);
                    }
                    if (typeof localAuthState.state.keys.clear === 'function') {
                        try {
                            await localAuthState.state.keys.clear();
                        } catch (e) { }
                    }
                    if (dbActive && pool && canWriteDb()) {
                        try {
                            await pool.query(
                                "DELETE FROM whatsapp_sessions WHERE session_id = $1 AND key_id <> 'creds'",
                                [sessionId]
                            );
                        } catch (e) { }
                    }
                }
            }
        },
        saveCreds: async () => {
            await syncLocalCreds(creds);
            await writeDbKey('creds', creds);
        },
        clearState: async () => {
            cache.clear();
            if (dbActive && pool && canWriteDb()) {
                try {
                    await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
                } catch (e) { }
            }
            try {
                if (fs.existsSync(authDir)) {
                    fs.rmSync(authDir, { recursive: true, force: true });
                }
            } catch (e) { }
            console.log(`🗑️ Session "${sessionId}" réinitialisée (mémoire, disque et BD).`);
        },
        flushPendingWrites: async () => {
            if (pendingWrites.size > 0) {
                await Promise.all(Array.from(pendingWrites));
            }
        }
    };
}

/**
 * Registre des désinscriptions (STOP / START) persistant en PostgreSQL avec fallback mémoire.
 */
class OptOutStore {
    constructor({ sessionId, dbContext }) {
        this.sessionId = sessionId;
        this.dbContext = dbContext;
        this.set = new Set();
        this.feedbackWindows = new Map(); // canonicalPhone -> expiresAtMs (48h)
    }

    async init() {
        if (!this.dbContext?.active || !this.dbContext?.pool) return;
        try {
            const res = await this.dbContext.pool.query(
                'SELECT phone FROM whatsapp_optouts WHERE session_id = $1',
                [this.sessionId]
            );
            for (const row of res.rows) {
                for (const v of expandOptOutPhoneVariants(row.phone)) {
                    this.set.add(v);
                }
            }
        } catch (err) {
            console.warn('⚠️ Chargement opt-outs échoué (mode mémoire) :', err.message);
        }
    }

    isOptedOut(phone) {
        const variants = expandOptOutPhoneVariants(phone);
        return variants.some((v) => this.set.has(v));
    }

    isAwaitingFeedback(phone) {
        const variants = expandOptOutPhoneVariants(phone);
        const now = Date.now();
        for (const v of variants) {
            const exp = this.feedbackWindows.get(v);
            if (exp && exp > now) return true;
        }
        return false;
    }

    consumeFeedbackWindow(phone) {
        for (const v of expandOptOutPhoneVariants(phone)) {
            this.feedbackWindows.delete(v);
        }
    }

    async optOut(phone, reason = 'user_stop', { openFeedbackWindow = true } = {}) {
        const variants = expandOptOutPhoneVariants(phone);
        if (variants.length === 0) return;

        const formatted = formatPhoneNumber(phone);
        const canonical = formatted?.isValid && formatted.full ? formatted.full : variants[0];
        const feedbackExp = Date.now() + 48 * 60 * 60 * 1000;

        for (const v of variants) {
            this.set.add(v);
            if (openFeedbackWindow) {
                this.feedbackWindows.set(v, feedbackExp);
            } else {
                this.feedbackWindows.delete(v);
            }
        }

        if (this.dbContext?.active && this.dbContext?.pool) {
            try {
                await this.dbContext.pool.query(
                    `INSERT INTO whatsapp_optouts (session_id, phone, reason, updated_at)
                     VALUES ($1, $2, $3, NOW())
                     ON CONFLICT (session_id, phone)
                     DO UPDATE SET reason = EXCLUDED.reason, updated_at = NOW()`,
                    [this.sessionId, canonical, reason]
                );
            } catch (err) {
                console.warn('⚠️ Sauvegarde opt-out BD échouée :', err.message);
            }
        }
    }

    async optIn(phone) {
        const variants = expandOptOutPhoneVariants(phone);
        if (variants.length === 0) return;
        for (const v of variants) {
            this.set.delete(v);
            this.feedbackWindows.delete(v);
        }

        if (this.dbContext?.active && this.dbContext?.pool) {
            try {
                await this.dbContext.pool.query(
                    'DELETE FROM whatsapp_optouts WHERE session_id = $1 AND phone = ANY($2::text[])',
                    [this.sessionId, variants]
                );
            } catch (err) {
                console.warn('⚠️ Suppression opt-out BD échouée :', err.message);
            }
        }
    }

    get size() {
        return this.set.size;
    }
}

const { isMetaRestrictionError } = require('./human-behavior');

function isPermanentRequestError(err) {
    const code = Number(err?.output?.statusCode ?? err?.statusCode ?? err?.data ?? 0);
    const message = String(err?.message || err || '').trim().toLowerCase();
    return code === 400 || message === 'bad-request' || message.includes('bad request');
}

function isManuallyClearedReason(lastError) {
    const normalized = String(lastError || '').trim().toLowerCase();
    if (!normalized) return false;
    return (
        normalized === 'admin_emergency_clear' ||
        normalized === 'meta_restriction_emergency_clear' ||
        normalized.startsWith('manual_clear') ||
        normalized.includes('emergency_clear')
    );
}

function isOptOutErrorReason(lastError) {
    const normalized = String(lastError || '').trim().toLowerCase();
    return normalized.includes('désinscrit') || normalized.includes('desinscrit') || normalized.includes('opt-out') || normalized.includes('opt_out');
}

/**
 * File d'envoi asynchrone avec persistance PostgreSQL (fallback mémoire), idempotence (provider_ref)
 * et tentatives bornées avec backoff exponentiel + persistance anti-ban entre redémarrages.
 */
class OutboxQueue {
    constructor({ sessionId, dbContext, sendIntervalMs = 6000, maxRetries = 2, sender, onJobStatus, pacingController = null, sendGate = null, optOutStore = null }) {
        this.sessionId = sessionId;
        this.dbContext = dbContext;
        this.sendIntervalMs = Math.max(5000, Number(sendIntervalMs) || 6000);
        this.maxRetries = maxRetries;
        this.sender = sender;
        this.onJobStatus = onJobStatus;
        this.pacingController = pacingController;
        this.sendGate = sendGate;
        this.optOutStore = optOutStore;

        this.jobs = [];
        this.failedJobs = [];
        this.providerRefIndex = new Map();
        this.waiters = new Map();
        this.processing = false;
        this.paused = false;
        this.manuallyPaused = false;
        this.resumeTimer = null;
    }

    async init() {
        if (!this.dbContext?.active || !this.dbContext?.pool) return;
        try {
            // 1. Hydrater les compteurs anti-ban (24h glissantes) depuis PostgreSQL
            //    pour que les quotas et pauses survivent intégralement aux redémarrages Render.
            if (this.pacingController && typeof this.pacingController.hydrateRecentSends === 'function') {
                const recentRes = await this.dbContext.pool.query(
                    `SELECT provider_ref, phone, updated_at
                     FROM whatsapp_outbox
                     WHERE session_id = $1
                       AND status = 'sent'
                       AND updated_at > NOW() - INTERVAL '24 hours'
                     ORDER BY updated_at ASC`,
                    [this.sessionId]
                );
                const hyd = this.pacingController.hydrateRecentSends(recentRes.rows || []);
                if (hyd.hydrated > 0) {
                    if (this.sendGate && typeof this.sendGate.seedLastSent === 'function' && hyd.lastSentAt > 0) {
                        this.sendGate.seedLastSent(hyd.lastSentAt, hyd.lastPhone ? `${hyd.lastPhone}@s.whatsapp.net` : null);
                    }
                    console.log(`🛡️ [Anti-Ban] ${hyd.hydrated} envoi(s) récent(s) (24h) rechargé(s) depuis PostgreSQL — quotas et pauses préservés.`);
                }
            }

            // 2. Reprendre les jobs laissés en pending ou processing suite à un redémarrage
            await this.dbContext.pool.query(
                `UPDATE whatsapp_outbox
                 SET status = 'pending', updated_at = NOW()
                 WHERE session_id = $1 AND status = 'processing'`,
                [this.sessionId]
            );

            const res = await this.dbContext.pool.query(
                `SELECT id, provider_ref, phone, legacy_fallback, payload_json, attempts
                 FROM whatsapp_outbox
                 WHERE session_id = $1 AND status = 'pending'
                 ORDER BY created_at ASC
                 LIMIT 500`,
                [this.sessionId]
            );

            for (const row of res.rows) {
                const job = {
                    id: row.id,
                    providerRef: row.provider_ref || null,
                    phone: row.phone,
                    legacyFallback: row.legacy_fallback || null,
                    items: JSON.parse(row.payload_json),
                    status: 'pending',
                    attempts: row.attempts || 0
                };
                this.jobs.push(job);
                if (job.providerRef) {
                    this.providerRefIndex.set(job.providerRef, job);
                }
            }

            if (this.jobs.length > 0) {
                console.log(`📬 ${this.jobs.length} message(s) en attente rechargé(s) depuis PostgreSQL.`);
            }
        } catch (err) {
            console.warn('⚠️ Rechargement outbox PostgreSQL ignoré :', err.message);
        }
    }

    async enqueue({ providerRef = null, phone, legacyFallback = null, items, isSync = false, allowOptedOutReply = false }) {
        // 1. Idempotence sur provider_ref
        if (providerRef) {
            const existingMem = this.providerRefIndex.get(providerRef);
            if (existingMem && existingMem.status !== 'failed') {
                return { duplicate: true, job: existingMem };
            }

            if (this.dbContext?.active && this.dbContext?.pool) {
                try {
                    const existingDb = await this.dbContext.pool.query(
                        `SELECT id, status, phone FROM whatsapp_outbox
                         WHERE session_id = $1 AND provider_ref = $2`,
                        [this.sessionId, providerRef]
                    );
                    if (existingDb.rows.length > 0 && existingDb.rows[0].status !== 'failed') {
                        return {
                            duplicate: true,
                            job: {
                                id: existingDb.rows[0].id,
                                providerRef,
                                phone: existingDb.rows[0].phone,
                                status: existingDb.rows[0].status
                            }
                        };
                    }
                } catch (e) { }
            }
        }

        const job = {
            id: crypto.randomUUID(),
            providerRef: providerRef || null,
            phone,
            legacyFallback: legacyFallback || null,
            items,
            isSync: Boolean(isSync),
            allowOptedOutReply: Boolean(allowOptedOutReply),
            status: 'pending',
            attempts: 0
        };

        if (this.dbContext?.active && this.dbContext?.pool) {
            try {
                await this.dbContext.pool.query(
                    `INSERT INTO whatsapp_outbox
                     (id, session_id, provider_ref, phone, legacy_fallback, payload_json, status, attempts)
                     VALUES ($1, $2, $3, $4, $5, $6, 'pending', 0)`,
                    [job.id, this.sessionId, job.providerRef, job.phone, job.legacyFallback, JSON.stringify(items)]
                );
            } catch (err) {
                console.warn('⚠️ Persistance outbox BD échouée (conservation en mémoire) :', err.message);
            }
        }

        this.jobs.push(job);
        if (job.providerRef) {
            this.providerRefIndex.set(job.providerRef, job);
            if (this.providerRefIndex.size > 2000) {
                const oldest = this.providerRefIndex.keys().next().value;
                this.providerRefIndex.delete(oldest);
            }
        }

        this.trigger();
        return { duplicate: false, job };
    }

    waitForJob(jobId) {
        return new Promise((resolve, reject) => {
            this.waiters.set(jobId, { resolve, reject });
        });
    }

    async _updateDbStatus(job, status, lastError = null) {
        if (!this.dbContext?.active || !this.dbContext?.pool) return;
        try {
            await this.dbContext.pool.query(
                `UPDATE whatsapp_outbox
                 SET status = $1, attempts = $2, last_error = $3, updated_at = NOW()
                 WHERE id = $4`,
                [status, job.attempts, lastError, job.id]
            );
        } catch (e) { }
    }

    trigger() {
        if (this.processing || this.paused || this.jobs.length === 0) return;
        this._runLoop().catch((err) => {
            console.error('❌ Erreur boucle outbox :', err.message);
            this.processing = false;
        });
    }

    async _runLoop() {
        if (this.processing) return;
        this.processing = true;

        try {
            while (this.jobs.length > 0 && !this.paused) {
                // Contrôle anti-ban : sélectionner le premier job autorisé maintenant (permet aux réponses
                // interactives / tests admin de passer même pendant une pause de 5 min d'une campagne groupée)
                let chosenIndex = 0;
                if (this.pacingController) {
                    let firstGate = null;
                    chosenIndex = -1;
                    for (let i = 0; i < this.jobs.length; i++) {
                        const gate = this.pacingController.checkBeforeSend(this.jobs[i]);
                        if (gate.allowed) {
                            chosenIndex = i;
                            break;
                        }
                        if (!firstGate) firstGate = gate;
                    }

                    if (chosenIndex === -1 && firstGate) {
                        const waitSec = Math.round(firstGate.waitMs / 1000);
                        console.log(`🛡️ [Anti-Ban] File mise en pause (${firstGate.reason}) — reprise automatique dans ${waitSec}s.`);
                        if (this.resumeTimer) clearTimeout(this.resumeTimer);
                        const scheduleMs = Math.min(firstGate.waitMs, 30 * 60 * 1000);
                        this.resumeTimer = setTimeout(() => {
                            this.resumeTimer = null;
                            this.trigger();
                        }, scheduleMs);
                        if (typeof this.resumeTimer.unref === 'function') {
                            this.resumeTimer.unref();
                        }
                        break;
                    }
                }

                const [job] = this.jobs.splice(chosenIndex, 1);

                // Défense en profondeur : ne jamais expédier un job remis en file pour un numéro désinscrit (STOP)
                // (sauf réponse directe post-STOP / OTP explicitement autorisée via allowOptedOutReply)
                if (
                    !job.allowOptedOutReply &&
                    this.optOutStore &&
                    typeof this.optOutStore.isOptedOut === 'function' &&
                    this.optOutStore.isOptedOut(job.phone)
                ) {
                    const optOutMsg = 'Destinataire désinscrit (STOP)';
                    job.status = 'failed';
                    this._rememberFailedJob(job, optOutMsg);
                    await this._updateDbStatus(job, 'failed', optOutMsg);
                    if (this.onJobStatus) {
                        await this.onJobStatus({ job, status: 'failed', error: optOutMsg });
                    }
                    continue;
                }

                job.status = 'processing';
                job.attempts += 1;
                await this._updateDbStatus(job, 'processing', null);

                let sentSuccessfully = false;
                try {
                    const result = await this.sender(job);
                    job.status = 'sent';
                    sentSuccessfully = true;
                    await this._updateDbStatus(job, 'sent', null);

                    const waiter = this.waiters.get(job.id);
                    if (waiter) {
                        this.waiters.delete(job.id);
                        waiter.resolve(result);
                    }

                    if (this.onJobStatus) {
                        await this.onJobStatus({ job, status: 'sent', result });
                    }
                } catch (err) {
                    const errMsg = err?.message || String(err);

                    // Si la connexion WhatsApp est temporairement hors ligne, remettre le job en tête et attendre la reconnexion
                    if (err?.code === 'BOT_NOT_CONNECTED') {
                        job.attempts = Math.max(0, job.attempts - 1);
                        job.status = 'pending';
                        this.jobs.unshift(job);
                        await this._updateDbStatus(job, 'pending', errMsg);
                        break;
                    }

                    // Coupe-circuit anti-ban Meta : si erreur 429/403/rate-limit/restriction, NE PAS retenter en boucle !
                    if (isMetaRestrictionError(err)) {
                        job.attempts = Math.max(0, job.attempts - 1);
                        job.status = 'pending';
                        this.jobs.unshift(job);
                        await this._updateDbStatus(job, 'pending', `ANTI_BAN_COOLDOWN: ${errMsg}`);
                        if (this.pacingController && typeof this.pacingController.triggerEmergencyCooldown === 'function') {
                            this.pacingController.triggerEmergencyCooldown(60 * 60 * 1000, `meta_error: ${errMsg.slice(0, 80)}`);
                        }
                        console.error(`🚨 [Anti-Ban] Erreur de restriction/débit Meta détectée (${errMsg}) — pause d'urgence 60 min activée pour protéger le numéro !`);
                        if (this.onJobStatus) {
                            await this.onJobStatus({ job, status: 'paused_anti_ban', error: errMsg });
                        }
                        break;
                    }

                    if (isPermanentRequestError(err)) {
                        job.status = 'failed';
                        this._rememberFailedJob(job, errMsg);
                        await this._updateDbStatus(job, 'failed', errMsg);

                        const waiter = this.waiters.get(job.id);
                        if (waiter) {
                            this.waiters.delete(job.id);
                            waiter.reject(err);
                        }

                        if (this.onJobStatus) {
                            await this.onJobStatus({ job, status: 'failed', error: errMsg });
                        }
                    } else if (job.attempts < this.maxRetries) {
                        job.status = 'pending';
                        await this._updateDbStatus(job, 'pending', errMsg);
                        const backoffMs = Math.min(2000 * Math.pow(2, job.attempts - 1), 15000);
                        setTimeout(() => {
                            this.jobs.push(job);
                            this.trigger();
                        }, backoffMs);
                    } else {
                        job.status = 'failed';
                        this._rememberFailedJob(job, errMsg);
                        await this._updateDbStatus(job, 'failed', errMsg);

                        const waiter = this.waiters.get(job.id);
                        if (waiter) {
                            this.waiters.delete(job.id);
                            waiter.reject(err);
                        }

                        if (this.onJobStatus) {
                            await this.onJobStatus({ job, status: 'failed', error: errMsg });
                        }
                    }
                }

                // Enregistrer l'envoi : après 5 envois groupés, batchCooldownUntil (5 min) est armé
                // et géré sans bloquer la boucle (les réponses interactives restent possibles pendant la pause)
                if (sentSuccessfully && this.pacingController) {
                    const pacing = this.pacingController.recordSendAndComputeNextDelayMs(undefined, job);
                    if (pacing.isBatchRest) {
                        console.log(`☕ [Anti-Ban] Vague de ${this.pacingController.batchRestEvery} envois terminée — pause de ${Math.round(pacing.delayMs / 60000)} min (${Math.round(pacing.delayMs / 1000)}s) avant la vague suivante.`);
                    } else if (this.jobs.length > 0 && pacing.delayMs > 0) {
                        await new Promise((resolve) => setTimeout(resolve, pacing.delayMs));
                    }
                } else if (this.jobs.length > 0 && this.sendIntervalMs > 0) {
                    await new Promise((resolve) => setTimeout(resolve, this.sendIntervalMs));
                }
            }
        } finally {
            this.processing = false;
        }
    }

    pause(manual = false) {
        this.paused = true;
        if (manual) this.manuallyPaused = true;
        if (this.resumeTimer) {
            clearTimeout(this.resumeTimer);
            this.resumeTimer = null;
        }
    }

    resume(forceManualClear = false) {
        if (forceManualClear) {
            this.manuallyPaused = false;
            if (this.pacingController && typeof this.pacingController.clearEmergencyCooldown === 'function') {
                this.pacingController.clearEmergencyCooldown();
            }
        }
        if (this.manuallyPaused) return;
        this.paused = false;
        this.trigger();
    }

    _rememberFailedJob(job, lastError) {
        const entry = {
            id: job.id,
            providerRef: job.providerRef || null,
            phone: job.phone,
            legacyFallback: job.legacyFallback || null,
            items: job.items,
            lastError: lastError || null,
            updatedAt: new Date().toISOString()
        };
        const idx = this.failedJobs.findIndex((item) => item.id === job.id);
        if (idx >= 0) {
            this.failedJobs[idx] = entry;
        } else {
            this.failedJobs.push(entry);
            if (this.failedJobs.length > 500) {
                this.failedJobs.shift();
            }
        }
    }

    async clearPending(reason = 'admin_emergency_clear') {
        const clearedCount = this.jobs.length;
        const clearedJobs = this.jobs.splice(0, this.jobs.length);
        for (const job of clearedJobs) {
            job.status = 'cancelled';
            this._rememberFailedJob(job, reason);
            const waiter = this.waiters.get(job.id);
            if (waiter) {
                this.waiters.delete(job.id);
                waiter.reject(new Error(`Annulé (${reason})`));
            }
            await this._updateDbStatus(job, 'failed', reason);
        }
        if (this.dbContext?.active && this.dbContext?.pool) {
            try {
                await this.dbContext.pool.query(
                    `UPDATE whatsapp_outbox
                     SET status = 'failed', last_error = $2, updated_at = NOW()
                     WHERE session_id = $1 AND status IN ('pending', 'processing')`,
                    [this.sessionId, reason]
                );
            } catch (e) { }
        }
        return { clearedCount };
    }

    async cancelPendingForPhone(phone, reason = 'Destinataire désinscrit (STOP)') {
        const variants = expandOptOutPhoneVariants(phone);
        if (variants.length === 0) return { cancelledCount: 0 };
        const variantSet = new Set(variants);

        let cancelledCount = 0;
        const remaining = [];
        for (const job of this.jobs) {
            const jobVariants = expandOptOutPhoneVariants(job.phone);
            const matches = jobVariants.some((v) => variantSet.has(v));
            if (matches && !job.allowOptedOutReply) {
                cancelledCount += 1;
                job.status = 'failed';
                this._rememberFailedJob(job, reason);
                const waiter = this.waiters.get(job.id);
                if (waiter) {
                    this.waiters.delete(job.id);
                    waiter.reject(new Error(`Annulé (${reason})`));
                }
                await this._updateDbStatus(job, 'failed', reason);
                if (this.onJobStatus) {
                    await this.onJobStatus({ job, status: 'failed', error: reason }).catch(() => { });
                }
            } else {
                remaining.push(job);
            }
        }
        this.jobs = remaining;

        if (this.dbContext?.active && this.dbContext?.pool) {
            try {
                const dbRes = await this.dbContext.pool.query(
                    `UPDATE whatsapp_outbox
                     SET status = 'failed', last_error = $2, updated_at = NOW()
                     WHERE session_id = $1 AND status = 'pending' AND phone = ANY($3::text[])`,
                    [this.sessionId, reason, variants]
                );
                if (dbRes?.rowCount > cancelledCount) {
                    cancelledCount = dbRes.rowCount;
                }
            } catch (e) { }
        }
        return { cancelledCount };
    }

    /**
     * Prévisualise (dryRun=true par défaut) ou remet en file (`status='pending'`, `attempts=0`)
     * les messages `failed` éligibles, en excluant les désinscrits (STOP) et, par défaut,
     * les purges volontaires (`admin_emergency_clear` / `meta_restriction_emergency_clear`).
     * Tous les jobs remis en file respectent intégralement HumanPacingController et GlobalHumanSendGate
     * (vagues de 3, >= 8s / 15-35s d'écart, pause 8-12 min, 12/h, 35/j, 08h-20h).
     */
    async retryFailed({
        dryRun = true,
        includeManuallyCleared = false,
        limit = 200,
        maxAgeHours = null,
        optOutStore = this.optOutStore
    } = {}) {
        const isDryRun = dryRun !== false;
        const includeCleared = includeManuallyCleared === true;
        const safeLimit = Math.min(500, Math.max(1, Number.parseInt(String(limit ?? 200), 10) || 200));
        const parsedAgeHours = maxAgeHours === null || maxAgeHours === undefined || maxAgeHours === ''
            ? null
            : Math.max(1, Math.min(24 * 90, Number.parseInt(String(maxAgeHours), 10) || 0));

        let rows = [];
        const hasPg = Boolean(this.dbContext?.active && this.dbContext?.pool);

        if (hasPg) {
            const params = [this.sessionId];
            let ageClause = '';
            if (parsedAgeHours) {
                params.push(parsedAgeHours);
                ageClause = ` AND updated_at >= NOW() - ($${params.length} * INTERVAL '1 hour')`;
            }
            const res = await this.dbContext.pool.query(
                `SELECT id, provider_ref, phone, legacy_fallback, payload_json, last_error, created_at, updated_at
                 FROM whatsapp_outbox
                 WHERE session_id = $1
                   AND status = 'failed'${ageClause}
                 ORDER BY created_at ASC
                 LIMIT 1000`,
                params
            );
            rows = (res.rows || []).map((row) => ({
                id: row.id,
                providerRef: row.provider_ref || null,
                phone: row.phone,
                legacyFallback: row.legacy_fallback || null,
                payloadJson: row.payload_json,
                lastError: row.last_error || null,
                createdAt: row.created_at || null,
                updatedAt: row.updated_at || null
            }));
        } else {
            const cutoffMs = parsedAgeHours ? Date.now() - parsedAgeHours * 3600 * 1000 : null;
            rows = this.failedJobs
                .filter((item) => {
                    if (!cutoffMs) return true;
                    const ts = Date.parse(String(item.updatedAt || ''));
                    return !Number.isFinite(ts) || ts >= cutoffMs;
                })
                .map((item) => ({
                    id: item.id,
                    providerRef: item.providerRef || null,
                    phone: item.phone,
                    legacyFallback: item.legacyFallback || null,
                    items: item.items,
                    lastError: item.lastError || null,
                    createdAt: item.updatedAt || null,
                    updatedAt: item.updatedAt || null
                }));
        }

        const errorCounts = new Map();
        const eligible = [];
        let excludedManuallyClearedCount = 0;
        let excludedOptedOutCount = 0;

        for (const row of rows) {
            const rawError = String(row.lastError || 'unknown_error').trim() || 'unknown_error';
            const manuallyCleared = isManuallyClearedReason(rawError);
            const prevEntry = errorCounts.get(rawError) || { error: rawError, count: 0, manuallyCleared };
            prevEntry.count += 1;
            errorCounts.set(rawError, prevEntry);

            const isOptedOut = Boolean(
                isOptOutErrorReason(rawError) ||
                (optOutStore && typeof optOutStore.isOptedOut === 'function' && optOutStore.isOptedOut(row.phone))
            );
            if (isOptedOut) {
                excludedOptedOutCount += 1;
                continue;
            }
            if (manuallyCleared && !includeCleared) {
                excludedManuallyClearedCount += 1;
                continue;
            }
            eligible.push(row);
        }

        const errorBreakdown = Array.from(errorCounts.values()).sort((a, b) => b.count - a.count);
        const selected = eligible.slice(0, safeLimit);

        const buildSample = (list) =>
            list.slice(0, 10).map((item) => ({
                id: item.id,
                providerRef: item.providerRef,
                phone: item.phone ? `${String(item.phone).slice(0, 5)}***${String(item.phone).slice(-2)}` : '***',
                lastError: item.lastError || 'unknown_error',
                updatedAt: item.updatedAt
            }));

        if (isDryRun) {
            return {
                dryRun: true,
                totalFailed: rows.length,
                eligibleCount: eligible.length,
                wouldRequeueCount: selected.length,
                requeuedCount: 0,
                excludedManuallyClearedCount,
                excludedOptedOutCount,
                errorBreakdown,
                sample: buildSample(selected),
                queueLength: this.jobs.length,
                paused: this.paused,
                manuallyPaused: this.manuallyPaused
            };
        }

        const selectedIds = selected.map((item) => item.id);
        let rowsToEnqueue = [];

        if (selectedIds.length > 0) {
            if (hasPg) {
                const updatedRes = await this.dbContext.pool.query(
                    `UPDATE whatsapp_outbox
                     SET status = 'pending', attempts = 0, last_error = NULL, updated_at = NOW()
                     WHERE session_id = $1
                       AND status = 'failed'
                       AND id = ANY($2::varchar[])
                     RETURNING id, provider_ref, phone, legacy_fallback, payload_json`,
                    [this.sessionId, selectedIds]
                );
                rowsToEnqueue = (updatedRes.rows || []).map((row) => ({
                    id: row.id,
                    providerRef: row.provider_ref || null,
                    phone: row.phone,
                    legacyFallback: row.legacy_fallback || null,
                    items: typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json
                }));
            } else {
                const selectedSet = new Set(selectedIds);
                rowsToEnqueue = selected.map((item) => ({
                    id: item.id,
                    providerRef: item.providerRef || null,
                    phone: item.phone,
                    legacyFallback: item.legacyFallback || null,
                    items: item.items
                }));
                this.failedJobs = this.failedJobs.filter((item) => !selectedSet.has(item.id));
            }
        }

        const existingIds = new Set(this.jobs.map((j) => j.id));
        const requeuedJobIds = [];
        const requeuedProviderRefs = [];

        for (const item of rowsToEnqueue) {
            requeuedJobIds.push(item.id);
            if (item.providerRef) requeuedProviderRefs.push(item.providerRef);
            if (existingIds.has(item.id)) continue;
            const job = {
                id: item.id,
                providerRef: item.providerRef,
                phone: item.phone,
                legacyFallback: item.legacyFallback,
                items: Array.isArray(item.items) ? item.items : [],
                isSync: false,
                status: 'pending',
                attempts: 0
            };
            this.jobs.push(job);
            existingIds.add(job.id);
            if (job.providerRef) {
                this.providerRefIndex.set(job.providerRef, job);
            }
        }

        if (requeuedJobIds.length > 0) {
            this.trigger();
        }

        return {
            dryRun: false,
            totalFailed: rows.length,
            eligibleCount: eligible.length,
            wouldRequeueCount: selected.length,
            requeuedCount: requeuedJobIds.length,
            requeuedJobIds,
            requeuedProviderRefs,
            excludedManuallyClearedCount,
            excludedOptedOutCount,
            errorBreakdown,
            sample: buildSample(selected),
            queueLength: this.jobs.length,
            paused: this.paused,
            manuallyPaused: this.manuallyPaused
        };
    }

    get length() {
        return this.jobs.length;
    }
}

module.exports = {
    initDatabase,
    splitStorageKeyId,
    isManuallyClearedReason,
    useHybridAuthState,
    OptOutStore,
    OutboxQueue
};
