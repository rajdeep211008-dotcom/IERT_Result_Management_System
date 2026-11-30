'use strict';
// Sets the password of the two demo admins (admin, verifier) to "123" using a fresh bcrypt hash.
// Run once after importing database/sql.sql:   npm run set-demo-passwords
const path = require('path');
const bcrypt = require('bcryptjs');
const { loadEnvFile, loadConfig } = require('../src/config');
const { createDb } = require('../src/db');

loadEnvFile(path.join(__dirname, '..', '.env'));

(async () => {
    const config = loadConfig();
    const db = createDb(config.db);
    try {
        const hash = await bcrypt.hash('123', 10);
        await db.query("UPDATE Admin SET password = ? WHERE admin_username IN ('admin', 'verifier')", [hash]);
        console.log('Done. You can log in as  admin / 123  (Super Admin)  and  verifier / 123  (Admin).');
        console.log('Change these passwords before showing the project to anyone else.');
    } catch (err) {
        console.error('Could not update the passwords:', err.message);
        process.exitCode = 1;
    } finally {
        await db.close();
    }
})();
