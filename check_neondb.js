// Script de vérification de la table whatsapp_sessions dans NeonDB
const { Pool } = require('pg');

function getPgConfig() {
    const dbUrl = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || process.argv[2];
    if (dbUrl) {
        return { connectionString: dbUrl, ssl: { rejectUnauthorized: false } };
    }

    const host = process.env.DB_POSTGRESDB_HOST || process.env.PGHOST || process.env.DB_HOST || process.env.NEON_HOST;
    const user = process.env.DB_POSTGRESDB_USER || process.env.PGUSER || process.env.DB_USER || process.env.DB_USERNAME || process.env.NEON_USER;
    const password = process.env.DB_POSTGRESDB_PASSWORD || process.env.PGPASSWORD || process.env.DB_PASSWORD || process.env.NEON_PASSWORD;
    const database = process.env.DB_POSTGRESDB_DATABASE || process.env.PGDATABASE || process.env.DB_DATABASE || process.env.DB_NAME || process.env.NEON_DATABASE;
    const port = parseInt(process.env.DB_POSTGRESDB_PORT || process.env.PGPORT || process.env.DB_PORT || process.env.NEON_PORT || '5432', 10);

    if (host && user && database) {
        return { host, user, password, database, port, ssl: { rejectUnauthorized: false } };
    }

    return null;
}

const pgConfig = getPgConfig();

if (!pgConfig) {
    console.error('❌ Veuillez fournir l\'URL NeonDB via DATABASE_URL, les clés séparées (PGHOST, PGUSER...) ou en paramètre :');
    console.error('   node check_neondb.js "postgres://user:password@ep-xyz.neon.tech/neondb?sslmode=require"\n');
    process.exit(1);
}

const pool = new Pool(pgConfig);

async function checkDatabase() {
    console.log('🔍 Connexion à NeonDB...');
    try {
        // 1. Vérifier si la table existe
        const tableCheck = await pool.query(`
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_name = 'whatsapp_sessions'
            );
        `);

        const tableExists = tableCheck.rows[0].exists;

        if (!tableExists) {
            console.log('⚠️ La table "whatsapp_sessions" n\'existe PAS encore dans cette base NeonDB.');
            console.log('💡 La table sera créée automatiquement dès le premier démarrage du bot avec DATABASE_URL.\n');
            await pool.end();
            return;
        }

        console.log('✅ La table "whatsapp_sessions" existe bien dans NeonDB !');

        // 2. Compter le nombre de jetons enregistrés
        const countRes = await pool.query('SELECT COUNT(*) FROM whatsapp_sessions;');
        const totalKeys = parseInt(countRes.rows[0].count, 10);
        console.log(`📊 Nombre total de jetons de session stockés : ${totalKeys}`);

        // 3. Afficher les premières clés de session
        const keysRes = await pool.query(`
            SELECT session_id, key_id, LENGTH(data) as size_bytes, updated_at 
            FROM whatsapp_sessions 
            ORDER BY updated_at DESC 
            LIMIT 10;
        `);

        if (keysRes.rows.length > 0) {
            console.log('\n📋 Dernières clés de session enregistrées dans NeonDB :');
            console.table(keysRes.rows);
        } else {
            console.log('ℹ️ La table est vide. Scannez le QR code sur le bot Render pour que les clés soient enregistrées.');
        }

    } catch (err) {
        console.error('❌ Erreur lors de la connexion à NeonDB :', err.message);
    } finally {
        await pool.end();
    }
}

checkDatabase();
