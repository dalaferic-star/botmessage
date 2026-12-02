// Script de vérification des tables PostgreSQL/NeonDB pour EDU-IA BENIN
const { Pool } = require('pg');
const { getPgConfig } = require('./src/config');

const cliUrl = process.argv[2];
const pgConfig = cliUrl
    ? { connectionString: cliUrl, ssl: { rejectUnauthorized: false } }
    : getPgConfig();

if (!pgConfig) {
    console.error('❌ Veuillez fournir DATABASE_URL (ou les variables PGHOST/PGUSER/PGDATABASE) ou passer l\'URL en argument :');
    console.error('   node check_neondb.js "postgres://user:password@ep-xyz.neon.tech/neondb?sslmode=require"\n');
    process.exit(1);
}

const pool = new Pool(pgConfig);

async function checkTable(tableName) {
    const res = await pool.query(
        `SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = $1) AS exists`,
        [tableName]
    );
    if (!res.rows[0].exists) {
        console.log(`⚠️ Table "${tableName}" absente (sera créée au démarrage du bot).`);
        return false;
    }
    const countRes = await pool.query(`SELECT COUNT(*) AS count FROM ${tableName}`);
    console.log(`✅ Table "${tableName}" : ${countRes.rows[0].count} ligne(s).`);
    return true;
}

async function checkDatabase() {
    console.log('🔍 Connexion à PostgreSQL / NeonDB (EDU-IA BENIN)...');
    try {
        const hasSessions = await checkTable('whatsapp_sessions');
        await checkTable('whatsapp_optouts');
        await checkTable('whatsapp_outbox');

        if (hasSessions) {
            const keysRes = await pool.query(`
                SELECT session_id, key_id, LENGTH(data) AS size_bytes, updated_at
                FROM whatsapp_sessions
                ORDER BY updated_at DESC
                LIMIT 10;
            `);
            if (keysRes.rows.length > 0) {
                console.log('\n📋 Dernières clés de session enregistrées :');
                console.table(keysRes.rows);
            }
        }
    } catch (err) {
        console.error('❌ Erreur lors de la vérification BD :', err.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
}

checkDatabase();
