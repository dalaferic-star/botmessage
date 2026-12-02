const crypto = require('crypto');

function safeSecretEqual(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    if (!provided || !expected) return false;

    const hashA = crypto.createHash('sha256').update(provided, 'utf8').digest();
    const hashB = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function extractBearerToken(req) {
    const auth = req.headers['authorization'];
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
        return auth.slice(7).trim();
    }
    return '';
}

/**
 * Middleware strict pour /api/* (refuse par défaut si WHATSAPP_BOT_SECRET n'est pas configuré).
 */
function createSecretMiddleware(getExpectedSecret, { allowQuery = false } = {}) {
    return function checkSecret(req, res, next) {
        const expected = typeof getExpectedSecret === 'function' ? getExpectedSecret() : getExpectedSecret;

        if (!expected) {
            return res.status(503).json({
                error: 'Service non configuré',
                details: 'WHATSAPP_BOT_SECRET doit être défini dans les variables d\'environnement.'
            });
        }

        const headerSecret = typeof req.headers['x-bot-secret'] === 'string' ? req.headers['x-bot-secret'].trim() : '';
        const bearerSecret = extractBearerToken(req);
        const querySecret = allowQuery && typeof req.query?.secret === 'string' ? req.query.secret.trim() : '';
        const candidate = headerSecret || bearerSecret || querySecret;

        if (safeSecretEqual(candidate, expected)) {
            return next();
        }

        return res.status(401).json({ error: 'Non autorisé' });
    };
}

/**
 * Cache borné avec expiration TTL (déduplication messageId, cache onWhatsApp, etc.).
 */
class TtlCache {
    constructor({ maxSize = 2000, ttlMs = 10 * 60 * 1000 } = {}) {
        this.maxSize = maxSize;
        this.ttlMs = ttlMs;
        this.store = new Map();
    }

    _isExpired(entry, now) {
        return now - entry.timestamp >= this.ttlMs;
    }

    get(key, now = Date.now()) {
        const entry = this.store.get(key);
        if (!entry) return undefined;
        if (this._isExpired(entry, now)) {
            this.store.delete(key);
            return undefined;
        }
        return entry.value;
    }

    has(key, now = Date.now()) {
        return this.get(key, now) !== undefined;
    }

    set(key, value = true, now = Date.now()) {
        if (this.store.has(key)) {
            this.store.delete(key);
        } else if (this.store.size >= this.maxSize) {
            const oldestKey = this.store.keys().next().value;
            this.store.delete(oldestKey);
        }
        this.store.set(key, { value, timestamp: now });
    }

    delete(key) {
        this.store.delete(key);
    }

    clear() {
        this.store.clear();
    }

    get size() {
        return this.store.size;
    }
}

/**
 * Limiteur de débit à fenêtre glissante borné en mémoire (API Express & quotas par apprenant).
 */
class SlidingWindowRateLimiter {
    constructor({ maxRequests = 10, windowMs = 60 * 1000, maxKeys = 5000 } = {}) {
        this.maxRequests = maxRequests;
        this.windowMs = windowMs;
        this.maxKeys = maxKeys;
        this.buckets = new Map();
    }

    check(key, now = Date.now()) {
        const windowStart = now - this.windowMs;
        let bucket = this.buckets.get(key);

        if (!bucket) {
            if (this.buckets.size >= this.maxKeys) {
                const oldestKey = this.buckets.keys().next().value;
                this.buckets.delete(oldestKey);
            }
            bucket = { timestamps: [], warnedUntil: 0 };
            this.buckets.set(key, bucket);
        }

        bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);

        if (bucket.timestamps.length >= this.maxRequests) {
            const retryAfterMs = Math.max(1000, bucket.timestamps[0] + this.windowMs - now);
            const shouldNotify = now >= bucket.warnedUntil;
            if (shouldNotify) {
                bucket.warnedUntil = now + this.windowMs;
            }
            return {
                allowed: false,
                remaining: 0,
                retryAfterSec: Math.ceil(retryAfterMs / 1000),
                shouldNotify
            };
        }

        bucket.timestamps.push(now);
        return {
            allowed: true,
            remaining: this.maxRequests - bucket.timestamps.length,
            retryAfterSec: 0,
            shouldNotify: false
        };
    }

    clear() {
        this.buckets.clear();
    }
}

function createExpressRateLimitMiddleware(limiter) {
    return function rateLimitMiddleware(req, res, next) {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const result = limiter.check(ip);

        res.setHeader('X-RateLimit-Limit', String(limiter.maxRequests));
        res.setHeader('X-RateLimit-Remaining', String(result.remaining));

        if (!result.allowed) {
            res.setHeader('Retry-After', String(result.retryAfterSec));
            return res.status(429).json({
                error: 'Trop de requêtes',
                retryAfterSec: result.retryAfterSec
            });
        }

        return next();
    };
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

module.exports = {
    safeSecretEqual,
    createSecretMiddleware,
    TtlCache,
    SlidingWindowRateLimiter,
    createExpressRateLimitMiddleware,
    escapeHtml
};
