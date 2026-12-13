const os = require('os');
const crypto = require('crypto');

/**
 * Génère un identifiant unique par processus/conteneur Render afin de coordonner
 * proprement les bascules lors d'un redéploiement zero-downtime.
 */
function createInstanceId() {
    const host = (process.env.RENDER_INSTANCE_ID || os.hostname() || 'bot').slice(0, 32);
    const rand = crypto.randomBytes(4).toString('hex');
    return `${host}-${process.pid}-${rand}`;
}

/**
 * Classifie une déconnexion Baileys afin de ne JAMAIS effacer la session PostgreSQL
 * sur une erreur transitoire (ex. 405, 500 badSession, 440 pendant un rolling deploy).
 *
 * Actions possibles :
 * - 'step_down'         : une instance plus récente détient le bail PostgreSQL → ne pas reconnecter ni effacer
 * - 'reconnect_fast'    : 515 restartRequired → reconnexion rapide (2s) en gardant la session
 * - 'reconnect_backoff' : coupure réseau / 405 / 408 / 428 / 500 / 440 alors qu'on détient le bail → reconnexion auto
 * - 'verify_then_reset' : 1er code 401 loggedOut (possible course au redéploiement) → retenter 1 fois sans effacer
 * - 'reset_and_qr'      : déconnexion révoquée confirmée (2e 401 consécutif ou device_removed explicite) → reset + nouveau QR
 */
function classifyDisconnectAction({
    statusCode = null,
    errorMessage = '',
    consecutive401Count = 0,
    ownsLease = true
} = {}) {
    const code = Number(statusCode);
    const msg = String(errorMessage || '').toLowerCase();

    // 1. Conflit de session (440 / connectionReplaced)
    if (code === 440 || msg.includes('conflict') || msg.includes('replaced')) {
        if (!ownsLease) {
            return {
                action: 'step_down',
                clearSession: false,
                delayMs: 0,
                reason: 'superseded_by_newer_instance'
            };
        }
        // Nous détenons toujours le bail (ancien conteneur en cours d'arrêt) : reprendre après courte attente
        return {
            action: 'reconnect_backoff',
            clearSession: false,
            delayMs: 8000,
            reason: 'transient_replace_while_owner'
        };
    }

    // 2. Restart demandé par WhatsApp (515 — normal juste après appairage ou reprise)
    if (code === 515 || msg.includes('restart required')) {
        return {
            action: 'reconnect_fast',
            clearSession: false,
            delayMs: 2000,
            reason: 'whatsapp_restart_required'
        };
    }

    // 3. Révocation explicite (401 loggedOut)
    if (code === 401 || msg.includes('logged out') || msg.includes('device_removed')) {
        const explicitlyRemoved = msg.includes('device_removed') || msg.includes('intentional logout');
        if (explicitlyRemoved || consecutive401Count >= 2) {
            return {
                action: 'reset_and_qr',
                clearSession: true,
                delayMs: 5000,
                reason: explicitlyRemoved ? 'device_removed_by_phone' : 'confirmed_logged_out_401'
            };
        }
        // 1er 401 : ne pas effacer immédiatement (protège contre une course temporaire au déploiement)
        return {
            action: 'verify_then_reset',
            clearSession: false,
            delayMs: 6000,
            reason: 'first_401_reverify_before_wipe'
        };
    }

    // 4. Codes transitoires (405, 403, 408, 411, 428, 500, 503, coupures réseau) :
    // JAMAIS de clearState() destructeur — on conserve la session et on se reconnecte automatiquement !
    return {
        action: 'reconnect_backoff',
        clearSession: false,
        delayMs: null,
        reason: Number.isFinite(code) && code > 0 ? `transient_disconnect_${code}` : 'network_or_unknown_disconnect'
    };
}

/**
 * Bail distribué PostgreSQL (single-active-instance lease) :
 * - Lors d'un redéploiement Render (ancien conteneur A + nouveau conteneur B en parallèle),
 *   B réclame le bail, attend quelques secondes que A libère son socket, et empêche A d'écraser
 *   les clés `creds` en base pendant son arrêt.
 * - Si aucune base PostgreSQL n'est active, fonctionne de façon transparente en mode local.
 */
class SessionLeaseManager {
    constructor({
        sessionId,
        instanceId = createInstanceId(),
        dbContext,
        handoverWaitMs = 6000,
        heartbeatIntervalMs = 25000,
        staleLeaseMs = 90000,
        onLeaseLost = null,
        sleepFn = (ms) => new Promise((r) => setTimeout(r, ms))
    }) {
        this.sessionId = sessionId;
        this.instanceId = instanceId;
        this.dbContext = dbContext;
        this.handoverWaitMs = handoverWaitMs;
        this.heartbeatIntervalMs = heartbeatIntervalMs;
        this.staleLeaseMs = staleLeaseMs;
        this.onLeaseLost = onLeaseLost;
        this.sleepFn = sleepFn;

        this.ownsLease = true;
        this.heartbeatTimer = null;
        this.stopped = false;
    }

    _hasDb() {
        return Boolean(this.dbContext?.active && this.dbContext?.pool);
    }

    async ensureTable() {
        if (!this._hasDb()) return;
        await this.dbContext.pool.query(`
            CREATE TABLE IF NOT EXISTS whatsapp_session_leases (
                session_id VARCHAR(100) PRIMARY KEY,
                owner_id VARCHAR(120) NOT NULL,
                heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                released_at TIMESTAMPTZ
            );
        `);
    }

    /**
     * Réclame la propriété de la session pour cette instance.
     * Si une autre instance était active il y a moins de `staleLeaseMs`, attend un court
     * délai de passation (`handoverWaitMs`) pour laisser l'ancien conteneur fermer son socket
     * et flusher ses dernières clés `creds` avant d'ouvrir la nouvelle connexion WhatsApp.
     */
    async claimOwnership() {
        this.stopped = false;
        if (!this._hasDb()) {
            this.ownsLease = true;
            return { claimed: true, waitedForHandover: false, previousOwner: null };
        }

        let waitedForHandover = false;
        let previousOwner = null;

        try {
            await this.ensureTable();

            const currentRes = await this.dbContext.pool.query(
                `SELECT owner_id, heartbeat_at, released_at,
                        EXTRACT(EPOCH FROM (NOW() - heartbeat_at)) * 1000 AS age_ms
                 FROM whatsapp_session_leases
                 WHERE session_id = $1`,
                [this.sessionId]
            );

            const row = currentRes.rows?.[0];
            const otherActive =
                row &&
                row.owner_id !== this.instanceId &&
                !row.released_at &&
                Number(row.age_ms ?? 0) < this.staleLeaseMs;

            // Prendre immédiatement la propriété pour signaler à l'ancien conteneur de céder la main
            await this.dbContext.pool.query(
                `INSERT INTO whatsapp_session_leases (session_id, owner_id, heartbeat_at, released_at)
                 VALUES ($1, $2, NOW(), NULL)
                 ON CONFLICT (session_id)
                 DO UPDATE SET owner_id = EXCLUDED.owner_id, heartbeat_at = NOW(), released_at = NULL`,
                [this.sessionId, this.instanceId]
            );
            this.ownsLease = true;

            if (otherActive) {
                previousOwner = row.owner_id;
                waitedForHandover = true;
                console.log(
                    `🤝 Passation Render détectée (ancien conteneur ${previousOwner}) — attente ${Math.round(this.handoverWaitMs / 1000)}s pour laisser fermer l'ancien socket proprement...`
                );
                await this.sleepFn(this.handoverWaitMs);
            }
        } catch (err) {
            console.warn('⚠️ Bail PostgreSQL indisponible au démarrage (continuation tolérante) :', err.message);
            this.ownsLease = true;
        }

        this.startHeartbeat();
        return { claimed: true, waitedForHandover, previousOwner };
    }

    /**
     * Vérifie en base si cette instance est toujours propriétaire (et rafraîchit son heartbeat).
     * Ne cède le bail QUE si une autre instance active et non expirée le détient réellement
     * (évite tout faux step-down si `claimOwnership` initial avait échoué sur un réveil NeonDB lent).
     */
    async verifyOwnership() {
        if (!this._hasDb()) return this.ownsLease;

        try {
            const res = await this.dbContext.pool.query(
                `UPDATE whatsapp_session_leases
                 SET heartbeat_at = NOW()
                 WHERE session_id = $1 AND owner_id = $2
                 RETURNING owner_id`,
                [this.sessionId, this.instanceId]
            );

            const stillOwner = (res.rows?.length || 0) > 0;
            if (stillOwner) {
                return true;
            }

            // Vérifier s'il existe réellement un autre propriétaire actif en base
            const currentRes = await this.dbContext.pool.query(
                `SELECT owner_id, heartbeat_at, released_at,
                        EXTRACT(EPOCH FROM (NOW() - heartbeat_at)) * 1000 AS age_ms
                 FROM whatsapp_session_leases
                 WHERE session_id = $1`,
                [this.sessionId]
            );

            const row = currentRes.rows?.[0];
            const anotherActiveOwner = Boolean(
                row &&
                row.owner_id !== this.instanceId &&
                !row.released_at &&
                Number(row.age_ms ?? 0) < this.staleLeaseMs
            );

            if (anotherActiveOwner) {
                if (this.ownsLease) {
                    this.ownsLease = false;
                    console.log(`🔄 Bail cédé à une nouvelle instance Render (${this.sessionId}, nouveau=${row.owner_id}) — arrêt silencieux des écritures/reconnexions sur cet ancien conteneur.`);
                    if (typeof this.onLeaseLost === 'function') {
                        await this.onLeaseLost();
                    }
                }
                return false;
            }

            // Aucun autre propriétaire actif (ligne absente après erreur transitoire ou bail expiré) : ré-acquérir
            await this.ensureTable();
            await this.dbContext.pool.query(
                `INSERT INTO whatsapp_session_leases (session_id, owner_id, heartbeat_at, released_at)
                 VALUES ($1, $2, NOW(), NULL)
                 ON CONFLICT (session_id)
                 DO UPDATE SET owner_id = EXCLUDED.owner_id, heartbeat_at = NOW(), released_at = NULL`,
                [this.sessionId, this.instanceId]
            );
            this.ownsLease = true;
            return true;
        } catch (err) {
            // En cas d'erreur réseau transitoire vers NeonDB, conserver l'état courant
            return this.ownsLease;
        }
    }

    startHeartbeat() {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        if (!this._hasDb()) return;

        this.heartbeatTimer = setInterval(() => {
            if (this.stopped || !this.ownsLease) return;
            this.verifyOwnership().catch(() => { });
        }, this.heartbeatIntervalMs);
        if (typeof this.heartbeatTimer.unref === 'function') {
            this.heartbeatTimer.unref();
        }
    }

    async release() {
        this.stopped = true;
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        if (!this._hasDb() || !this.ownsLease) {
            this.ownsLease = false;
            return;
        }
        try {
            await this.dbContext.pool.query(
                `UPDATE whatsapp_session_leases
                 SET released_at = NOW()
                 WHERE session_id = $1 AND owner_id = $2`,
                [this.sessionId, this.instanceId]
            );
        } catch (err) {
            // Ignorer à l'arrêt
        } finally {
            this.ownsLease = false;
        }
    }
}

/**
 * Détecte de façon fiable si la WebSocket Baileys (WebSocketClient v6.x ou ws brut) est fermée.
 */
function isWebSocketClosed(sock) {
    const ws = sock?.ws;
    if (!ws) return false;
    if (ws.isClosed === true || ws.isClosing === true) return true;
    if (typeof ws.socket?.readyState === 'number' && ws.socket.readyState >= 2) return true;
    if (typeof ws.readyState === 'number' && ws.readyState >= 2) return true;
    return false;
}

const DEFAULT_FALLBACK_WA_VERSION = [2, 3000, 1058806313];
let cachedLatestWaVersion = null;

/**
 * Résout la version WhatsApp Web active afin d'éviter l'erreur 405 (Connection Failure / client obsolète).
 * `fetchLatestBaileysVersion()` interroge GitHub (souvent 404 ou figé), alors que
 * `fetchLatestWaWebVersion()` interroge directement `web.whatsapp.com/sw.js`.
 */
async function resolveWhatsAppVersion({
    fetchWaWebVersion,
    fetchBaileysVersion,
    timeoutMs = 6000
} = {}) {
    if (typeof fetchWaWebVersion === 'function') {
        try {
            const waInfo = await fetchWaWebVersion({ timeout: timeoutMs });
            if (waInfo?.isLatest && Array.isArray(waInfo.version) && waInfo.version.length === 3) {
                cachedLatestWaVersion = waInfo.version;
                return { version: waInfo.version, source: 'wa_web_live' };
            }
        } catch (e) { }
    }

    if (typeof fetchBaileysVersion === 'function') {
        try {
            const bInfo = await fetchBaileysVersion({ timeout: timeoutMs });
            if (bInfo?.isLatest && Array.isArray(bInfo.version) && bInfo.version.length === 3) {
                cachedLatestWaVersion = bInfo.version;
                return { version: bInfo.version, source: 'baileys_repo' };
            }
        } catch (e) { }
    }

    if (Array.isArray(cachedLatestWaVersion)) {
        return { version: cachedLatestWaVersion, source: 'memory_cache' };
    }

    return { version: DEFAULT_FALLBACK_WA_VERSION, source: 'fallback_default' };
}

module.exports = {
    createInstanceId,
    classifyDisconnectAction,
    isWebSocketClosed,
    resolveWhatsAppVersion,
    SessionLeaseManager
};
