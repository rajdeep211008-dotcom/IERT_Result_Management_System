'use strict';
// Test helpers: a fake database + fake password hasher, and a way to start the real server on a free port.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/app');
const { createLimiter } = require('../src/http');
const { sign } = require('../src/token');

const SECRET = 'test-secret-test-secret-123456';

// rules: [ [regexForSql, rowsOrFunction(sql, params)], ... ]  (first match wins)
function fakeDb(rules = []) {
    const log = { pool: [], conn: [], actors: [] };
    const answer = (sql, params) => {
        for (const [re, out] of rules) if (re.test(sql)) return typeof out === 'function' ? out(sql, params) : out;
        return [];
    };
    return {
        log,
        async query(sql, params) { log.pool.push({ sql, params }); return answer(sql, params); },
        async withAdmin(adminId, fn) {
            log.actors.push(adminId);
            return fn({ query: async (sql, params) => { log.conn.push({ sql, params, adminId }); return answer(sql, params); } });
        },
        async ping() { return true; }
    };
}

const fakeHasher = { compare: async (plain, hash) => hash === 'hash:' + plain, hash: async (plain) => 'hash:' + plain };

async function startApp(db, opts = {}) {
    const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iert-public-'));
    fs.writeFileSync(path.join(publicDir, 'front.html'), '<h1>front</h1>');
    fs.writeFileSync(path.join(publicDir, 'javascript.js'), 'console.log(1)');
    const config = { host: '127.0.0.1', port: 0, jwtSecret: SECRET, tokenHours: 8, publicDir, db: {} };
    const { server, router } = createApp({ config, db, hasher: fakeHasher, limiter: opts.limiter || createLimiter() });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    return { base, server, router, config, close: () => new Promise((r) => server.close(r)) };
}

const tokenFor = {
    super: () => sign({ role: 'admin', sub: 1, username: 'admin', adminRole: 'Super Admin' }, SECRET, 3600),
    admin: () => sign({ role: 'admin', sub: 2, username: 'verifier', adminRole: 'Admin' }, SECRET, 3600),
    student: (roll = 'IERT2023001') => sign({ role: 'student', sub: roll, roll }, SECRET, 3600)
};

async function call(base, method, url, { token, body } = {}) {
    const res = await fetch(base + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* not JSON */ }
    return { status: res.status, data };
}

module.exports = { fakeDb, fakeHasher, startApp, tokenFor, call, SECRET };
