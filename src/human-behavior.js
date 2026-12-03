'use strict';

/**
 * Moteur de Comportement Humain & Protection Anti-Ban WhatsApp (Baileys).
 *
 * Simule fidèlement une interaction humaine :
 * - Temps de lecture / réflexion avant de commencer à écrire ;
 * - Indicateur WhatsApp « en train d'écrire… » (`composing`) ou « enregistre un audio… » (`recording`) ;
 * - Durée d'écriture réaliste proportionnelle à la longueur du message (avec variation aléatoire) ;
 * - Fin de saisie (`paused`) + micro-pause naturelle avant `sendMessage` ;
 * - Espacement aléatoire (jitter) entre destinataires + pauses longues périodiques par lots ;
 * - Quotas horaire & journalier configurables (warm-up) + plage horaire humaine (Bénin UTC+1).
 */

function sleep(ms) {
    const safeMs = Math.max(0, Math.round(Number(ms) || 0));
    if (safeMs <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, safeMs));
}

function randomInt(min, max, rng = Math.random) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.floor(lo + rng() * (hi - lo + 1));
}

/**
 * Calcule une durée d'écriture humaine réaliste (en ms) proportionnelle à la longueur du texte.
 * Vitesse humaine sur mobile/WhatsApp Web : ~35 à 55 caractères/seconde (avec pauses naturelles),
 * bornée entre `minTypingMs` et `maxTypingMs`.
 */
function computeTypingDurationMs(text, options = {}) {
    const {
        minTypingMs = 1800,
        maxTypingMs = 9500,
        charsPerSecMin = 35,
        charsPerSecMax = 55,
        rng = Math.random
    } = options;

    const clean = String(text || '').trim();
    if (!clean) {
        return randomInt(minTypingMs, Math.min(maxTypingMs, minTypingMs + 1400), rng);
    }

    const cps = charsPerSecMin + rng() * Math.max(1, charsPerSecMax - charsPerSecMin);
    const rawMs = (clean.length / cps) * 1000;
    const jitterFactor = 0.85 + rng() * 0.3; // ±15 % naturel
    const clamped = Math.max(minTypingMs, Math.min(maxTypingMs, Math.round(rawMs * jitterFactor)));
    return clamped;
}

/**
 * Extrait le texte principal d'un item d'envoi (pour calibrer la durée de frappe).
 */
function extractItemText(item) {
    if (!item || typeof item !== 'object') return '';
    return String(item.text || item.caption || item.body || '').trim();
}

/**
 * Détermine si un job est une réponse interactive / test immédiat (exempté de la plage nocturne).
 */
function isInteractiveJob(job) {
    if (!job) return false;
    if (job.isSync) return true;
    const ref = String(job.providerRef || '').toLowerCase();
    return (
        ref.startsWith('auto-reply:') ||
        ref.startsWith('admin-test:') ||
        ref.startsWith('interactive:') ||
        ref.startsWith('reply:')
    );
}

/**
 * Simule la lecture humaine d'un message entrant (petit délai puis accusé de lecture bleu).
 */
async function simulateHumanIncomingRead(sock, msg, options = {}) {
    const {
        enabled = true,
        minReadDelayMs = 800,
        maxReadDelayMs = 2200,
        sleepFn = sleep,
        rng = Math.random
    } = options;

    if (!enabled || !sock || !msg?.key) return;
    if (typeof sock.readMessages !== 'function') return;

    const readDelay = randomInt(minReadDelayMs, maxReadDelayMs, rng);
    await sleepFn(readDelay);
    try {
        await sock.readMessages([msg.key]);
    } catch {
        // Best-effort : ne bloque jamais le traitement du message entrant
    }
}

/**
 * Simule le temps de réflexion + l'indicateur « en train d'écrire… » / « enregistre un audio… »
 * avant l'envoi effectif d'un message via Baileys.
 */
async function simulateHumanTyping(sock, jid, itemOrText, options = {}) {
    const {
        enabled = true,
        fastMode = false,
        thinkingMinMs = 1000,
        thinkingMaxMs = 2800,
        minTypingMs = 1800,
        maxTypingMs = 9500,
        sleepFn = sleep,
        rng = Math.random
    } = options;

    if (!enabled || !sock || !jid) {
        return { simulated: false, thinkingMs: 0, typingMs: 0 };
    }

    const isItemObj = itemOrText && typeof itemOrText === 'object';
    const text = isItemObj ? extractItemText(itemOrText) : String(itemOrText || '');
    const kind = isItemObj ? String(itemOrText.kind || 'text') : 'text';
    const presenceState = kind === 'audio' ? 'recording' : 'composing';

    // En mode rapide (sync=true ou commande système immédiate), on garde TOUJOURS un indicateur visible « en train d'écrire… »
    const thinkMs = fastMode
        ? randomInt(500, 1100, rng)
        : randomInt(thinkingMinMs, thinkingMaxMs, rng);
    const typeMs = fastMode
        ? computeTypingDurationMs(text, { minTypingMs: 1200, maxTypingMs: 2800, rng })
        : computeTypingDurationMs(text, { minTypingMs, maxTypingMs, rng });

    // 1. Temps de réflexion / lecture
    await sleepFn(thinkMs);

    // 2. S'abonner à la présence (best-effort) et afficher « en train d'écrire… »
    if (typeof sock.presenceSubscribe === 'function') {
        try {
            await sock.presenceSubscribe(jid);
        } catch {
            // ignore
        }
    }

    if (typeof sock.sendPresenceUpdate === 'function') {
        try {
            await sock.sendPresenceUpdate(presenceState, jid);
        } catch {
            // ignore
        }

        // Maintenir l'indicateur actif par tranches <= 4,5 s pour les longs messages
        let remaining = typeMs;
        while (remaining > 4500) {
            await sleepFn(4500);
            remaining -= 4500;
            try {
                await sock.sendPresenceUpdate(presenceState, jid);
            } catch {
                // ignore
            }
        }
        if (remaining > 0) {
            await sleepFn(remaining);
        }

        // 3. Arrêter « en train d'écrire… » + micro-pause naturelle avant l'envoi
        try {
            await sock.sendPresenceUpdate('paused', jid);
        } catch {
            // ignore
        }
        await sleepFn(randomInt(250, 550, rng));
    } else {
        await sleepFn(typeMs);
    }

    return {
        simulated: true,
        presenceState,
        thinkingMs: thinkMs,
        typingMs: typeMs
    };
}

/**
 * Contrôleur anti-ban pour la file d'envoi sortante (`OutboxQueue`) :
 * - Délai aléatoire humain entre destinataires (jitter) ;
 * - Pause longue périodique tous les N messages (pause café) ;
 * - Quotas horaire & journalier (warm-up anti-ban) ;
 * - Plage horaire humaine (heure du Bénin UTC+1 par défaut) pour les campagnes.
 */
class HumanPacingController {
    constructor(options = {}) {
        this.enabled = options.enabled !== false;
        this.minInterMessageMs = Math.max(0, Number(options.minInterMessageMs ?? 8000));
        this.maxInterMessageMs = Math.max(this.minInterMessageMs, Number(options.maxInterMessageMs ?? 15000));
        // Vagues d'envois groupés : max 5 envois par minute, puis pause de 5 minutes après chaque vague de 5 personnes
        this.perMinuteLimit = Math.max(0, Number(options.perMinuteLimit ?? 5));
        this.batchRestEvery = Math.max(0, Number(options.batchRestEvery ?? 5));
        this.batchRestMinMs = Math.max(0, Number(options.batchRestMinMs ?? 300000)); // 5 min
        this.batchRestMaxMs = Math.max(this.batchRestMinMs, Number(options.batchRestMaxMs ?? 330000)); // 5 min à 5 min 30
        this.hourlyLimit = Math.max(0, Number(options.hourlyLimit ?? 50));
        this.dailyLimit = Math.max(0, Number(options.dailyLimit ?? 120));
        this.quietHoursEnabled = options.quietHoursEnabled !== false;
        this.activeHourStart = Number.isFinite(Number(options.activeHourStart)) ? Number(options.activeHourStart) : 7;
        this.activeHourEnd = Number.isFinite(Number(options.activeHourEnd)) ? Number(options.activeHourEnd) : 22;
        this.utcOffsetHours = Number.isFinite(Number(options.utcOffsetHours)) ? Number(options.utcOffsetHours) : 1; // Bénin WAT = UTC+1
        this.rng = options.rng || Math.random;
        this.nowFn = options.nowFn || (() => Date.now());

        this.sentTimestamps = [];
        this.bulkSentTimestamps = [];
        this.consecutiveSent = 0;
        this.bulkConsecutiveSent = 0;
        this.batchCooldownUntil = 0;
    }

    _pruneTimestamps(now) {
        const dayAgo = now - 24 * 60 * 60 * 1000;
        while (this.sentTimestamps.length > 0 && this.sentTimestamps[0] < dayAgo) {
            this.sentTimestamps.shift();
        }
        const minAgo = now - 60 * 1000;
        while (this.bulkSentTimestamps.length > 0 && this.bulkSentTimestamps[0] < minAgo) {
            this.bulkSentTimestamps.shift();
        }
    }

    _getLocalDate(now) {
        return new Date(now + this.utcOffsetHours * 3600 * 1000);
    }

    isWithinActiveHours(now = this.nowFn()) {
        if (!this.enabled || !this.quietHoursEnabled) return true;
        const localHour = this._getLocalDate(now).getUTCHours();
        if (this.activeHourStart < this.activeHourEnd) {
            return localHour >= this.activeHourStart && localHour < this.activeHourEnd;
        }
        return localHour >= this.activeHourStart || localHour < this.activeHourEnd;
    }

    msUntilActiveHours(now = this.nowFn()) {
        if (this.isWithinActiveHours(now)) return 0;
        const local = this._getLocalDate(now);
        const next = new Date(local.getTime());
        next.setUTCMinutes(0, 0, 0);
        if (local.getUTCHours() >= this.activeHourEnd) {
            next.setUTCDate(next.getUTCDate() + 1);
        }
        next.setUTCHours(this.activeHourStart);
        return Math.max(60 * 1000, next.getTime() - local.getTime());
    }

    /**
     * Vérifie si un job peut être envoyé maintenant ou s'il faut patienter
     * (plage nocturne, pause de 5 min après 5 personnes, plafond 5/min ou quotas horaire/journalier).
     */
    checkBeforeSend(job, now = this.nowFn()) {
        if (!this.enabled) return { allowed: true, waitMs: 0, reason: null };

        const interactive = isInteractiveJob(job);

        // Les réponses interactives et tests admin ne sont jamais bloqués par la plage nocturne ni la pause de campagne
        if (!interactive && !this.isWithinActiveHours(now)) {
            return {
                allowed: false,
                waitMs: this.msUntilActiveHours(now),
                reason: `quiet_hours (${this.activeHourStart}h-${this.activeHourEnd}h UTC+${this.utcOffsetHours})`
            };
        }

        // Pause obligatoire de 5 minutes après une vague de 5 envois groupés
        if (!interactive && this.batchCooldownUntil > now) {
            const waitMs = Math.max(1000, this.batchCooldownUntil - now);
            return {
                allowed: false,
                waitMs,
                reason: `batch_cooldown_5min (${Math.ceil(waitMs / 1000)}s restantes après ${this.batchRestEvery} envois)`
            };
        }

        this._pruneTimestamps(now);

        // Plafond strict : max 5 envois groupés par minute glissante
        if (!interactive && this.perMinuteLimit > 0 && this.bulkSentTimestamps.length >= this.perMinuteLimit) {
            const oldestMin = this.bulkSentTimestamps[0];
            const waitMs = Math.max(1000, oldestMin + 60 * 1000 - now);
            return {
                allowed: false,
                waitMs,
                reason: `per_minute_limit_reached (${this.bulkSentTimestamps.length}/${this.perMinuteLimit} par min)`
            };
        }

        if (this.dailyLimit > 0 && this.sentTimestamps.length >= this.dailyLimit) {
            const oldest = this.sentTimestamps[0];
            const waitMs = Math.max(60 * 1000, oldest + 24 * 60 * 60 * 1000 - now);
            return {
                allowed: false,
                waitMs,
                reason: `daily_limit_reached (${this.sentTimestamps.length}/${this.dailyLimit})`
            };
        }

        const hourAgo = now - 60 * 60 * 1000;
        const sentLastHour = this.sentTimestamps.filter((ts) => ts >= hourAgo);
        if (this.hourlyLimit > 0 && sentLastHour.length >= this.hourlyLimit) {
            const oldestHour = sentLastHour[0];
            const waitMs = Math.max(30 * 1000, oldestHour + 60 * 60 * 1000 - now);
            return {
                allowed: false,
                waitMs,
                reason: `hourly_limit_reached (${sentLastHour.length}/${this.hourlyLimit})`
            };
        }

        return { allowed: true, waitMs: 0, reason: null };
    }

    /**
     * Enregistre un envoi réussi et calcule la pause humaine avant le destinataire suivant.
     * Pour les envois groupés : après `batchRestEvery` (5) destinataires, déclenche une pause de 5 min.
     */
    recordSendAndComputeNextDelayMs(now = this.nowFn(), job = null) {
        this._pruneTimestamps(now);
        this.sentTimestamps.push(now);
        this.consecutiveSent += 1;

        const interactive = isInteractiveJob(job);

        if (!this.enabled) {
            return { delayMs: 0, isBatchRest: false };
        }

        if (!interactive) {
            this.bulkSentTimestamps.push(now);
            this.bulkConsecutiveSent += 1;

            if (this.batchRestEvery > 0 && this.bulkConsecutiveSent % this.batchRestEvery === 0) {
                const restMs = randomInt(this.batchRestMinMs, this.batchRestMaxMs, this.rng);
                this.batchCooldownUntil = now + restMs;
                return {
                    delayMs: restMs,
                    isBatchRest: true
                };
            }
        }

        return {
            delayMs: randomInt(this.minInterMessageMs, this.maxInterMessageMs, this.rng),
            isBatchRest: false
        };
    }

    getStats(now = this.nowFn()) {
        this._pruneTimestamps(now);
        const hourAgo = now - 60 * 60 * 1000;
        const sentThisHour = this.sentTimestamps.filter((ts) => ts >= hourAgo).length;
        const batchCooldownRemainingSec =
            this.batchCooldownUntil > now ? Math.ceil((this.batchCooldownUntil - now) / 1000) : 0;
        return {
            humanBehaviorEnabled: this.enabled,
            sentLastMinute: this.bulkSentTimestamps.length,
            perMinuteLimit: this.perMinuteLimit,
            sentThisHour,
            hourlyLimit: this.hourlyLimit,
            sentToday: this.sentTimestamps.length,
            dailyLimit: this.dailyLimit,
            consecutiveSent: this.consecutiveSent,
            bulkConsecutiveSent: this.bulkConsecutiveSent,
            batchRestEvery: this.batchRestEvery,
            batchRestMinMinutes: Math.round(this.batchRestMinMs / 60000),
            batchCooldownRemainingSec,
            withinActiveHours: this.isWithinActiveHours(now),
            activeWindowBenin: `${String(this.activeHourStart).padStart(2, '0')}h00–${String(this.activeHourEnd).padStart(2, '0')}h00 (UTC+${this.utcOffsetHours})`,
            delayRangeSec: `${Math.round(this.minInterMessageMs / 1000)}s–${Math.round(this.maxInterMessageMs / 1000)}s`
        };
    }
}

/**
 * Verrou global sérialisé pour TOUS les envois WhatsApp (campagnes groupées, relances automatiques,
 * messages transactionnels et réponses système).
 *
 * Garanties absolues anti-ban :
 * 1. Jamais deux messages envoyés à la même seconde (exécution strictement sérialisée 1 par 1).
 * 2. Toujours au moins `minDifferentRecipientGapMs` (5 000 ms = 5 s par défaut) entre deux
 *    destinataires différents, même pour les envois automatiques.
 * 3. Au moins `minSameRecipientGapMs` (1 200 ms) entre deux messages successifs au même destinataire.
 */
class GlobalHumanSendGate {
    constructor(options = {}) {
        this.enabled = options.enabled !== false;
        this.minDifferentRecipientGapMs = Math.max(0, Number(options.minDifferentRecipientGapMs ?? 5000));
        this.minSameRecipientGapMs = Math.max(0, Number(options.minSameRecipientGapMs ?? 1200));
        this.jitterMaxMs = Math.max(0, Number(options.jitterMaxMs ?? 1500));
        this.sleepFn = options.sleepFn || sleep;
        this.nowFn = options.nowFn || (() => Date.now());
        this.rng = options.rng || Math.random;

        this._tail = Promise.resolve();
        this.lastSentAt = 0;
        this.lastRecipientJid = null;
        this.totalSerializedSends = 0;
    }

    async runExclusive(targetJid, sendFn) {
        const prev = this._tail;
        let release;
        this._tail = new Promise((resolve) => {
            release = resolve;
        });

        await prev;
        try {
            if (this.enabled && this.lastSentAt > 0) {
                const now = this.nowFn();
                const isDifferentRecipient = Boolean(
                    this.lastRecipientJid && targetJid && this.lastRecipientJid !== targetJid
                );
                const requiredGap = isDifferentRecipient
                    ? this.minDifferentRecipientGapMs
                    : this.minSameRecipientGapMs;
                const elapsed = now - this.lastSentAt;
                if (elapsed < requiredGap) {
                    const jitter = this.jitterMaxMs > 0 ? randomInt(0, this.jitterMaxMs, this.rng) : 0;
                    await this.sleepFn(requiredGap - elapsed + jitter);
                }
            }

            const result = await sendFn();
            this.lastSentAt = this.nowFn();
            if (targetJid) this.lastRecipientJid = targetJid;
            this.totalSerializedSends += 1;
            return result;
        } finally {
            release();
        }
    }

    getStats() {
        return {
            enabled: this.enabled,
            minDifferentRecipientGapSec: Math.round(this.minDifferentRecipientGapMs / 1000),
            minSameRecipientGapMs: this.minSameRecipientGapMs,
            totalSerializedSends: this.totalSerializedSends,
            lastSentAtIso: this.lastSentAt > 0 ? new Date(this.lastSentAt).toISOString() : null
        };
    }
}

module.exports = {
    sleep,
    randomInt,
    computeTypingDurationMs,
    extractItemText,
    isInteractiveJob,
    simulateHumanIncomingRead,
    simulateHumanTyping,
    HumanPacingController,
    GlobalHumanSendGate
};
