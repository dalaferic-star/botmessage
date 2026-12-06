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
            max: parsePositiveInt(process.env.PG_POOL_MAX, 4),
            idleTimeoutMillis: 20000,
            connectionTimeoutMillis: parsePositiveInt(process.env.PG_CONNECT_TIMEOUT_MS, 20000)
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
            max: parsePositiveInt(process.env.PG_POOL_MAX, 4),
            idleTimeoutMillis: 20000,
            connectionTimeoutMillis: parsePositiveInt(process.env.PG_CONNECT_TIMEOUT_MS, 20000)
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
        // Plancher de secours >= 5s même si le contrôleur humain était désactivé
        sendIntervalMs: Math.max(5000, parsePositiveInt(process.env.SEND_INTERVAL_MS, 6000)),
        maxQueueRetries: parsePositiveInt(process.env.MAX_QUEUE_RETRIES, 2),
        dedupeTtlMs: parsePositiveInt(process.env.DEDUPE_TTL_MS, 10 * 60 * 1000), // 10 min
        // Comportement humain & protection anti-ban WhatsApp (profil ultra-prudent anti-restriction Meta)
        humanBehaviorEnabled: process.env.HUMAN_BEHAVIOR_ENABLED !== 'false',
        humanReadDelayMinMs: parsePositiveInt(process.env.HUMAN_READ_DELAY_MIN_MS, 1000),
        humanReadDelayMaxMs: parsePositiveInt(process.env.HUMAN_READ_DELAY_MAX_MS, 2800),
        humanThinkingMinMs: parsePositiveInt(process.env.HUMAN_THINKING_MIN_MS, 1500),
        humanThinkingMaxMs: parsePositiveInt(process.env.HUMAN_THINKING_MAX_MS, 3800),
        humanTypingMinMs: parsePositiveInt(process.env.HUMAN_TYPING_MIN_MS, 2500),
        humanTypingMaxMs: parsePositiveInt(process.env.HUMAN_TYPING_MAX_MS, 11000),
        // Espacement aléatoire strict entre destinataires : 15s à 35s en diffusion groupée
        humanMinDelayMs: Math.max(5000, parsePositiveInt(process.env.HUMAN_MIN_DELAY_MS, 15000)),
        humanMaxDelayMs: Math.max(10000, parsePositiveInt(process.env.HUMAN_MAX_DELAY_MS, 35000)),
        // Plancher absolu du verrou global : au moins 8s (+ jitter) entre deux destinataires différents
        humanMinRecipientGapMs: Math.max(5000, parsePositiveInt(process.env.HUMAN_MIN_RECIPIENT_GAP_MS, 8000)),
        // Maximum 2 messages groupés par minute glissante (zéro rafale)
        perMinuteOutboundLimit: parsePositiveInt(process.env.PER_MINUTE_OUTBOUND_LIMIT, 2),
        // Vagues courtes de 3 destinataires suivies d'une pause longue de 8 à 12 minutes
        humanBatchRestEvery: parsePositiveInt(process.env.HUMAN_BATCH_REST_EVERY, 3),
        humanBatchRestMinMs: parsePositiveInt(process.env.HUMAN_BATCH_REST_MIN_MS, 480000), // 8 min
        humanBatchRestMaxMs: parsePositiveInt(process.env.HUMAN_BATCH_REST_MAX_MS, 720000), // 12 min
        // Quotas horaire et journalier stricts (zone de sécurité / récupération post-restriction Meta)
        hourlyOutboundLimit: parsePositiveInt(process.env.HOURLY_OUTBOUND_LIMIT, 12),
        dailyOutboundLimit: parsePositiveInt(process.env.DAILY_OUTBOUND_LIMIT, 35),
        quietHoursEnabled: process.env.QUIET_HOURS_ENABLED !== 'false',
        activeHourStart: parsePositiveInt(process.env.ACTIVE_HOUR_START, 8),
        activeHourEnd: parsePositiveInt(process.env.ACTIVE_HOUR_END, 20),
        timezoneUtcOffset: parsePositiveInt(process.env.TIMEZONE_UTC_OFFSET, 1), // Bénin WAT = UTC+1
        // Keep-alive & résilience session (Render / NeonDB)
        // Désactivé par défaut (opt-in explicite) pour ne pas consommer le quota Render via self-ping interne
        renderExternalUrl: (process.env.RENDER_EXTERNAL_URL || '').trim(),
        keepAliveEnabled: process.env.ENABLE_KEEP_ALIVE === 'true',
        deployHandoverWaitMs: parsePositiveInt(process.env.DEPLOY_HANDOVER_WAIT_MS, 6000),
        leaseHeartbeatMs: parsePositiveInt(process.env.LEASE_HEARTBEAT_MS, 25000),
        watchdogIntervalMs: parsePositiveInt(process.env.WATCHDOG_INTERVAL_MS, 45000),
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
