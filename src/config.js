'use strict';
const fs = require('fs');
const path = require('path');

// Tiny .env reader (so no extra package is needed). Real environment variables win over the file.
function loadEnvFile(file) {
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
        if (!m) continue;
        let value = m[2];
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
        if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    }
}

function loadConfig(env = process.env) {
    const secret = env.JWT_SECRET || '';
    if (secret.length < 16) {
        throw new Error('JWT_SECRET is missing or too short. Run "npm run init" to create a .env file with a random secret.');
    }
    return {
        host: env.HOST || '127.0.0.1',
        port: Number(env.PORT) || 3000,
        jwtSecret: secret,
        tokenHours: Number(env.TOKEN_HOURS) || 8,
        publicDir: path.join(__dirname, '..', 'public'),
        db: {
            host: env.DB_HOST || 'localhost',
            port: Number(env.DB_PORT) || 3306,
            user: env.DB_USER || 'root',
            password: env.DB_PASSWORD || '',
            database: env.DB_NAME || 'student_result_management'
        }
    };
}

module.exports = { loadEnvFile, loadConfig };
