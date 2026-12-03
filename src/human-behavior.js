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

    // En mode rapide (sync=true ou commande système immédiate), on garde le signal humain mais plus bref
    const thinkMs = fastMode
        ? randomInt(400, 1000, rng)
        : randomInt(thinkingMinMs, thinkingMaxMs, rng);
    const typeMs = fastMode
        ? computeTypingDurationMs(text, { minTypingMs: 900, maxTypingMs: 2600, rng })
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
        this.minInterMessageMs = Math.max(0, Number(options.minInterMessageMs ?? 10000));
        this.maxInterMessageMs = Math.max(this.minInterMessageMs, Number(options.maxInterMessageMs ?? 26000));
        this.batchRestEvery = Math.max(0, Number(options.batchRestEvery ?? 12));
        this.batchRestMinMs = Math.max(0, Number(options.batchRestMinMs ?? 45000));
        this.batchRestMaxMs = Math.max(this.batchRestMinMs, Number(options.batchRestMaxMs ?? 95000));
        this.hourlyLimit = Math.max(0, Number(options.hourlyLimit ?? 35));
        this.dailyLimit = Math.max(0, Number(options.dailyLimit ?? 120));
        this.quietHoursEnabled = options.quietHoursEnabled !== false;
        this.activeHourStart = Number.isFinite(Number(options.activeHourStart)) ? Number(options.activeHourStart) : 7;
        this.activeHourEnd = Number.isFinite(Number(options.activeHourEnd)) ? Number(options.activeHourEnd) : 22;
        this.utcOffsetHours = Number.isFinite(Number(options.utcOffsetHours)) ? Number(options.utcOffsetHours) : 1; // Bénin WAT = UTC+1
        this.rng = options.rng || Math.random;
        this.nowFn = options.nowFn || (() => Date.now());

        this.sentTimestamps = [];
        this.consecutiveSent = 0;
    }

    _pruneTimestamps(now) {
        const dayAgo = now - 24 * 60 * 60 * 1000;
        while (this.sentTimestamps.length > 0 && this.sentTimestamps[0] < dayAgo) {
            this.sentTimestamps.shift();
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
     * (plage nocturne ou quota horaire/journalier atteint).
     */
    checkBeforeSend(job, now = this.nowFn()) {
        if (!this.enabled) return { allowed: true, waitMs: 0, reason: null };

        // Les réponses interactives et tests admin ne sont jamais bloqués par la plage nocturne
        if (!isInteractiveJob(job) && !this.isWithinActiveHours(now)) {
            return {
                allowed: false,
                waitMs: this.msUntilActiveHours(now),
                reason: `quiet_hours (${this.activeHourStart}h-${this.activeHourEnd}h UTC+${this.utcOffsetHours})`
            };
        }

        this._pruneTimestamps(now);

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
     */
    recordSendAndComputeNextDelayMs(now = this.nowFn()) {
        this._pruneTimestamps(now);
        this.sentTimestamps.push(now);
        this.consecutiveSent += 1;

        if (!this.enabled) {
            return { delayMs: 0, isBatchRest: false };
        }

        if (this.batchRestEvery > 0 && this.consecutiveSent % this.batchRestEvery === 0) {
            return {
                delayMs: randomInt(this.batchRestMinMs, this.batchRestMaxMs, this.rng),
                isBatchRest: true
            };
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
        return {
            humanBehaviorEnabled: this.enabled,
            sentThisHour,
            hourlyLimit: this.hourlyLimit,
            sentToday: this.sentTimestamps.length,
            dailyLimit: this.dailyLimit,
            consecutiveSent: this.consecutiveSent,
            withinActiveHours: this.isWithinActiveHours(now),
            activeWindowBenin: `${String(this.activeHourStart).padStart(2, '0')}h00–${String(this.activeHourEnd).padStart(2, '0')}h00 (UTC+${this.utcOffsetHours})`,
            delayRangeSec: `${Math.round(this.minInterMessageMs / 1000)}s–${Math.round(this.maxInterMessageMs / 1000)}s`,
            batchRestEvery: this.batchRestEvery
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
    HumanPacingController
};
