'use strict';
const path = require('path');
const { loadEnvFile, loadConfig } = require('./config');

loadEnvFile(path.join(__dirname, '..', '.env'));

let config;
try { config = loadConfig(); } catch (err) { console.error('\n' + err.message + '\n'); process.exit(1); }

const bcrypt = require('bcryptjs');
const { createDb } = require('./db');
const { createApp } = require('./app');

const db = createDb(config.db);
const hasher = { compare: (plain, hash) => bcrypt.compare(plain, hash), hash: (plain) => bcrypt.hash(plain, 10) };
const { server } = createApp({ config, db, hasher });

server.listen(config.port, config.host, async () => {
    console.log(`\nI.E.R.T Result Management System`);
    console.log(`Open in your browser:  http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
    try {
        await db.ping();
        console.log(`Database connected:    ${config.db.database} on ${config.db.host}:${config.db.port}\n`);
    } catch (err) {
        console.error(`\nCould not connect to MySQL (${err.code || err.message}).`);
        console.error('Check DB_HOST / DB_USER / DB_PASSWORD in .env and that the MySQL service is running.\n');
    }
});

const stop = () => { server.close(() => db.close().finally(() => process.exit(0))); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
