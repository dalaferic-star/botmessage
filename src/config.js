const path = require('path');

function parsePositiveInt(value, fallback) {
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseAllowedOrigins(raw) {
    if (!raw || !raw.trim()) return [];
    return raw
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
}

function getPgConfig() {
    const dbUrl = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
    if (dbUrl) {
        return {
            connectionString: dbUrl,
            ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
            max: parsePositiveInt(process.env.PG_POOL_MAX, 3),
            idleTimeoutMillis: 5000,
            connectionTimeoutMillis: 5000
        };
    }

    const host = process.env.DB_POSTGRESDB_HOST || process.env.PGHOST || process.env.DB_HOST || process.env.NEON_HOST;
    const user = process.env.DB_POSTGRESDB_USER || process.env.PGUSER || process.env.DB_USER || process.env.DB_USERNAME || process.env.NEON_USER;
    const password = process.env.DB_POSTGRESDB_PASSWORD || process.env.PGPASSWORD || process.env.DB_PASSWORD || process.env.NEON_PASSWORD;
    const database = process.env.DB_POSTGRESDB_DATABASE || process.env.PGDATABASE || process.env.DB_DATABASE || process.env.DB_NAME || process.env.NEON_DATABASE;
    const port = parsePositiveInt(
        process.env.DB_POSTGRESDB_PORT || process.env.PGPORT || process.env.DB_PORT || process.env.NEON_PORT,
        5432
    );

    if (host && user && database) {
        return {
            host,
            user,
            password,
            database,
            port,
            ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
            max: parsePositiveInt(process.env.PG_POOL_MAX, 3),
            idleTimeoutMillis: 5000,
            connectionTimeoutMillis: 5000
        };
    }

    return null;
}

function loadConfig() {
    const appName = (process.env.APP_NAME || 'EDU-IA BENIN').trim();
    const sessionId = (process.env.SESSION_ID || 'edu_ia_benin_whatsapp').trim();

    return {
        appName,
        sessionId,
        port: parsePositiveInt(process.env.PORT, 3000),
        botSecret: (process.env.WHATSAPP_BOT_SECRET || '').trim(),
        adminSecret: (process.env.WHATSAPP_ADMIN_SECRET || process.env.WHATSAPP_BOT_SECRET || '').trim(),
        webhookUrl: (process.env.WHATSAPP_WEBHOOK_URL || '').trim(),
        webhookTimeoutMs: parsePositiveInt(process.env.WEBHOOK_TIMEOUT_MS, 10000),
        authDir: path.resolve(process.env.AUTH_DIR || path.join(__dirname, '..', 'auth_info')),
        allowedOrigins: parseAllowedOrigins(process.env.ALLOWED_ORIGINS),
        jsonBodyLimit: process.env.JSON_BODY_LIMIT || '10mb',
        // Multimodal media download limits
        enableMediaDownload: process.env.ENABLE_MEDIA_DOWNLOAD !== 'false',
        maxMediaBytes: parsePositiveInt(process.env.MAX_MEDIA_BYTES, 5 * 1024 * 1024), // 5 Mo par défaut
        // Quality of service & rate limits
        apiRateLimitPerMin: parsePositiveInt(process.env.API_RATE_LIMIT_PER_MIN, 60),
        userRateLimitPerMin: parsePositiveInt(process.env.USER_RATE_LIMIT_PER_MIN, 10),
        sendIntervalMs: parsePositiveInt(process.env.SEND_INTERVAL_MS, 1500),
        maxQueueRetries: parsePositiveInt(process.env.MAX_QUEUE_RETRIES, 3),
        dedupeTtlMs: parsePositiveInt(process.env.DEDUPE_TTL_MS, 10 * 60 * 1000), // 10 min
        // Keep-alive (Render / PaaS)
        renderExternalUrl: (process.env.RENDER_EXTERNAL_URL || '').trim(),
        keepAliveEnabled: process.env.ENABLE_KEEP_ALIVE !== 'false',
        // Database
        pgConfig: getPgConfig()
    };
}

module.exports = {
    loadConfig,
    getPgConfig,
    parsePositiveInt,
    parseAllowedOrigins
};
