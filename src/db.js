'use strict';
// MySQL access. The rest of the app only uses  db.query(sql, params)  and  db.withAdmin(adminId, fn),
// so tests can swap this file for a fake and never need a real database.

const clean = (params) => (params || []).map((p) => (p === undefined ? null : p));

function createDb(dbConfig) {
    const mysql = require('mysql2/promise');                  // loaded here so tests do not need it installed
    const pool = mysql.createPool({
        ...dbConfig,
        waitForConnections: true,
        connectionLimit: 10,
        charset: 'utf8mb4',
        dateStrings: true,
        decimalNumbers: true
    });
    // Everything is stored and shown in UTC; the browser converts to local time.
    pool.pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'"));

    const wrap = (conn) => ({
        query: async (sql, params) => {
            const [rows] = await conn.query(sql, clean(params));
            return rows;
        }
    });

    return {
        async query(sql, params) {
            const [rows] = await pool.query(sql, clean(params));
            return rows;
        },

        // Runs fn on ONE connection with the acting admin registered, so the audit triggers know who did it.
        // The actor is cleared afterwards because pooled connections are reused by other requests.
        async withAdmin(adminId, fn) {
            const conn = await pool.getConnection();
            let healthy = true;
            try {
                await conn.query('CALL sp_set_actor(?)', [adminId]);
                return await fn(wrap(conn));
            } finally {
                try {
                    await conn.query('SET @app_admin_id = NULL, @app_admin_username = NULL, @app_admin_role = NULL, ' +
                        '@publish_mode = 0, @correction_mode = 0, @audit_reason = NULL, @bypass_workflow = 0');
                } catch (err) { healthy = false; }
                if (healthy) conn.release(); else conn.destroy();
            }
        },

        async ping() { await pool.query('SELECT 1'); return true; },
        async close() { await pool.end(); }
    };
}

module.exports = { createDb };
