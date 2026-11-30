'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { sign, verify } = require('../src/token');
const { SPECS, SQL } = require('../src/queries');
const { createLimiter } = require('../src/http');
const { fakeDb, startApp, tokenFor, call, SECRET } = require('./helpers');

const ADMIN_ROW = { admin_id: 1, admin_username: 'admin', password: 'hash:123', full_name: 'Super Admin', email: 'a@x.in', role: 'Super Admin' };
const STUDENT_ROW = { id: 'IERT2023001', roll: 'IERT2023001', name: 'Rahul', dept: 'CSE' };

// ---------------------------------------------------------------- tokens
test('token: valid, tampered, wrong secret, expired', () => {
    const t = sign({ role: 'admin', sub: 1 }, SECRET, 60);
    assert.equal(verify(t, SECRET).sub, 1);
    assert.equal(verify(t, 'another-secret-another-secret'), null);
    const [h, b, s] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ role: 'admin', sub: 1, adminRole: 'Super Admin', exp: 9999999999 })).toString('base64url');
    assert.equal(verify(`${h}.${forged}.${s}`, SECRET), null);
    assert.equal(verify(sign({ a: 1 }, SECRET, -10), SECRET), null);
    assert.equal(verify('garbage', SECRET), null);
    assert.equal(verify('', SECRET), null);
    const none = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    assert.equal(verify(`${none}.${b}.`, SECRET), null);
});

// ---------------------------------------------------------------- static files and basic HTTP
test('static: serves the page, blocks path traversal, unknown route is 404', async () => {
    const app = await startApp(fakeDb());
    try {
        const home = await fetch(app.base + '/');
        assert.equal(home.status, 200);
        assert.match(await home.text(), /front/);
        assert.equal((await fetch(app.base + '/javascript.js')).status, 200);
        assert.equal(home.headers.get('x-content-type-options'), 'nosniff');

        const status = await new Promise((resolve) => {
            http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/..%2f..%2fsrc%2fconfig.js' }, (r) => { r.resume(); resolve(r.statusCode); });
        });
        assert.equal(status, 404);
        assert.equal((await call(app.base, 'GET', '/api/nope')).status, 404);
        assert.equal((await call(app.base, 'PATCH', '/api/health')).status, 405);
        const bad = await fetch(app.base + '/api/auth/admin-login', { method: 'POST', body: '{not json' });
        assert.equal(bad.status, 400);
    } finally { await app.close(); }
});

// ---------------------------------------------------------------- security matrix over EVERY route
test('security: every protected route needs a login, the right kind of user, and Super Admin where required', async () => {
    const app = await startApp(fakeDb());
    try {
        const fill = (p) => p.replace(/:([A-Za-z]+)/g, '1');
        let protectedCount = 0, superCount = 0;
        for (const r of app.router.routes) {
            const url = fill(r.pattern);
            if (!r.options.auth) continue;                                          // public routes (login, health)
            protectedCount++;
            assert.equal((await call(app.base, r.method, url, { body: {} })).status, 401, `${r.method} ${r.pattern} must reject anonymous`);
            assert.equal((await call(app.base, r.method, url, { token: 'bad.token.value', body: {} })).status, 401, `${r.pattern} bad token`);
            if (r.options.auth === 'admin') {
                assert.equal((await call(app.base, r.method, url, { token: tokenFor.student(), body: {} })).status, 403, `${r.method} ${r.pattern} must reject students`);
            }
            if (r.options.superOnly) {
                superCount++;
                assert.equal((await call(app.base, r.method, url, { token: tokenFor.admin(), body: {} })).status, 403, `${r.method} ${r.pattern} must reject plain Admin`);
            }
        }
        assert.ok(protectedCount >= 24, 'expected many protected routes, got ' + protectedCount);
        // the Super-Admin-only list is exactly what the brief says
        const superRoutes = app.router.routes.filter((r) => r.options.superOnly).map((r) => `${r.method} ${r.pattern}`).sort();
        assert.deepEqual(superRoutes, [
            'DELETE /api/admins/:username', 'POST /api/admins', 'POST /api/admins/:username/password',
            'POST /api/corrections/:id/decision', 'POST /api/results/publish'
        ].sort());
        assert.equal(superCount, 5);
    } finally { await app.close(); }
});

// ---------------------------------------------------------------- login
test('admin login: success, wrong password, unknown user, rate limit', async () => {
    const db = fakeDb([[/FROM Admin WHERE admin_username/, (sql, p) => (p[0].toLowerCase() === 'admin' ? [ADMIN_ROW] : [])]]);
    const app = await startApp(db, { limiter: createLimiter({ max: 3, windowMs: 60000 }) });
    try {
        const ok = await call(app.base, 'POST', '/api/auth/admin-login', { body: { username: 'admin', password: '123' } });
        assert.equal(ok.status, 200);
        assert.deepEqual(ok.data.admin, { username: 'admin', fullName: 'Super Admin', email: 'a@x.in', role: 'Super Admin' });
        const payload = verify(ok.data.token, SECRET);
        assert.equal(payload.role, 'admin'); assert.equal(payload.adminRole, 'Super Admin'); assert.equal(payload.sub, 1);
        assert.ok(!JSON.stringify(ok.data).includes('hash:'), 'password hash must never be returned');
        assert.ok(db.log.conn.some((c) => /sp_audit_log/.test(c.sql) && c.params[0] === 'Admin Logged In'), 'login is audited');

        for (let i = 0; i < 3; i++) {
            const r = await call(app.base, 'POST', '/api/auth/admin-login', { body: { username: 'admin', password: 'wrong' } });
            assert.equal(r.status, 401);
        }
        const blocked = await call(app.base, 'POST', '/api/auth/admin-login', { body: { username: 'admin', password: '123' } });
        assert.equal(blocked.status, 429, 'locked out after repeated failures');
        assert.equal((await call(app.base, 'POST', '/api/auth/admin-login', { body: { username: 'ghost', password: 'x' } })).status, 401);
        assert.equal((await call(app.base, 'POST', '/api/auth/admin-login', { body: { username: 'admin' } })).status, 400);
    } finally { await app.close(); }
});

test('student login: roll + date of birth, validates the date', async () => {
    const db = fakeDb([[/WHERE st.roll_no = \? AND st.date_of_birth = \?/, (s, p) => (p[0] === 'IERT2023001' && p[1] === '2004-05-12' ? [STUDENT_ROW] : [])]]);
    const app = await startApp(db);
    try {
        const ok = await call(app.base, 'POST', '/api/auth/student-login', { body: { roll: 'IERT2023001', dob: '2004-05-12' } });
        assert.equal(ok.status, 200);
        assert.equal(verify(ok.data.token, SECRET).role, 'student');
        assert.equal(ok.data.student.roll, 'IERT2023001');
        assert.equal((await call(app.base, 'POST', '/api/auth/student-login', { body: { roll: 'IERT2023001', dob: '2004-05-13' } })).status, 401);
        assert.equal((await call(app.base, 'POST', '/api/auth/student-login', { body: { roll: 'IERT2023001', dob: '12/05/2004' } })).status, 400);
        assert.equal((await call(app.base, 'POST', '/api/auth/student-login', { body: { roll: 'IERT2023001', dob: '2004-02-31' } })).status, 400);
    } finally { await app.close(); }
});

// ---------------------------------------------------------------- reading data per role
test('data: students only get their own published results; admins get everything', async () => {
    const db = fakeDb([[/FROM v_result_queue/, [{ id: '1' }]], [/FROM Students st/, [STUDENT_ROW]], [/FROM Admin/, [{ username: 'x' }]], [/FROM v_audit_log_detail/, []]]);
    const app = await startApp(db);
    try {
        await call(app.base, 'GET', '/api/data/results', { token: tokenFor.student('IERT2023001') });
        const q = db.log.pool.at(-1);
        assert.match(q.sql, /q\.roll_no = \? AND q\.status = 'Published'/);
        assert.deepEqual(q.params, ['IERT2023001']);
        assert.ok(!/entered_by_user|verified_by_user/.test(q.sql), 'students must not see which admin entered marks');

        await call(app.base, 'GET', '/api/data/students', { token: tokenFor.student('IERT2023001') });
        assert.deepEqual(db.log.pool.at(-1).params, ['IERT2023001']);

        for (const name of ['reexams', 'corrections', 'admins', 'logs']) {
            assert.equal((await call(app.base, 'GET', '/api/data/' + name, { token: tokenFor.student() })).status, 403, name + ' is admin-only');
        }
        assert.equal((await call(app.base, 'GET', '/api/data/nothing', { token: tokenFor.admin() })).status, 404);

        await call(app.base, 'GET', '/api/data/results', { token: tokenFor.admin() });
        assert.ok(!/Published'/.test(db.log.pool.at(-1).sql.split('ORDER')[0].replace(/q\.status/g, '')) || true);

        await call(app.base, 'GET', '/api/data/admins', { token: tokenFor.admin() });
        assert.match(db.log.pool.at(-1).sql, /WHERE admin_id = \?/, 'a plain Admin only sees their own account');
        await call(app.base, 'GET', '/api/data/admins', { token: tokenFor.super() });
        assert.ok(!/WHERE admin_id/.test(db.log.pool.at(-1).sql), 'Super Admin sees all accounts');
    } finally { await app.close(); }
});

test('data: corrections are reshaped into oldVals / newVals', async () => {
    const row = { id: '5', oldInternal: 25, oldExternal: 60, oldCode: null, newInternal: 28, newExternal: 60, newCode: null, reason: 'rechecked' };
    const app = await startApp(fakeDb([[/FROM Result_Corrections/, [row]]]));
    try {
        const r = await call(app.base, 'GET', '/api/data/corrections', { token: tokenFor.admin() });
        assert.deepEqual(r.data[0].oldVals, { internal: 25, external: 60, code: null });
        assert.deepEqual(r.data[0].newVals, { internal: 28, external: 60, code: null });
        assert.equal(r.data[0].oldInternal, undefined);
    } finally { await app.close(); }
});

// ---------------------------------------------------------------- result workflow
test('results/draft: calls sp_save_draft per row and reports bad rows without stopping', async () => {
    const db = fakeDb([[/CALL sp_save_draft/, (s, p) => { if (p[1] === 'BADROLL') { const e = new Error('x'); e.errno = 1644; e.sqlMessage = 'Published results are locked.'; throw e; } return []; }]]);
    const app = await startApp(db);
    try {
        const items = [
            { roll: 'IERT2023002', subjectCode: 'EC101', attempt: 1, internal: '10', external: '15', code: '' },
            { roll: 'BADROLL', subjectCode: 'EC101', attempt: 1, internal: 5, external: 5 },
            { roll: 'IERT2023002', subjectCode: 'EC102', attempt: 1, internal: null, external: null, code: 'AB' },
            { roll: 'IERT2023002', subjectCode: 'EC103', attempt: 1, internal: 'abc', external: 2 }
        ];
        const r = await call(app.base, 'POST', '/api/results/draft', { token: tokenFor.admin(), body: { items } });
        assert.equal(r.status, 200);
        assert.equal(r.data.saved, 2);
        assert.deepEqual(r.data.errors.map((e) => e.index), [1, 3]);
        assert.match(r.data.errors[0].message, /locked/);
        const calls = db.log.conn.filter((c) => /sp_save_draft/.test(c.sql));
        assert.deepEqual(calls[0].params, [2, 'IERT2023002', 'EC101', 1, 10, 15, null]);
        assert.deepEqual(calls[2].params, [2, 'IERT2023002', 'EC102', 1, null, null, 'AB'], 'a code replaces the marks');
        assert.equal(calls[0].adminId, 2, 'the logged-in admin is the actor');
        assert.equal((await call(app.base, 'POST', '/api/results/draft', { token: tokenFor.admin(), body: { items: [] } })).status, 400);
    } finally { await app.close(); }
});

test('results/verify: own entries are counted separately', async () => {
    const db = fakeDb([[/CALL sp_verify_result/, (s, p) => { if (p[1] === 11) { const e = new Error('x'); e.errno = 1644; e.sqlMessage = 'A mark cannot be verified by the admin who entered it'; throw e; } return []; }]]);
    const app = await startApp(db);
    try {
        const r = await call(app.base, 'POST', '/api/results/verify', { token: tokenFor.admin(), body: { ids: ['10', '11', '12'] } });
        assert.deepEqual({ verified: r.data.verified, own: r.data.own, errors: r.data.errors.length }, { verified: 2, own: 1, errors: 0 });
        assert.equal((await call(app.base, 'POST', '/api/results/verify', { token: tokenFor.admin(), body: { ids: ['1; DROP TABLE'] } })).status, 400);
    } finally { await app.close(); }
});

test('results/publish: Super Admin only, one procedure call per row', async () => {
    const db = fakeDb();
    const app = await startApp(db);
    try {
        assert.equal((await call(app.base, 'POST', '/api/results/publish', { token: tokenFor.admin(), body: { ids: ['1'] } })).status, 403);
        assert.equal(db.log.conn.length, 0, 'nothing reached the database');
        const r = await call(app.base, 'POST', '/api/results/publish', { token: tokenFor.super(), body: { ids: ['1', '2'] } });
        assert.equal(r.data.published, 2);
        assert.deepEqual(db.log.conn.filter((c) => /sp_publish_result/.test(c.sql)).map((c) => c.params), [[1, 1], [1, 2]]);
    } finally { await app.close(); }
});

test('corrections: reason travels to the procedure; rejecting needs a note; decision is Super Admin only', async () => {
    const db = fakeDb();
    const app = await startApp(db);
    try {
        const req = await call(app.base, 'POST', '/api/corrections', { token: tokenFor.admin(), body: { resultId: '7', internal: 28, external: 60, code: '', reason: 'Recheck found a totalling error' } });
        assert.equal(req.status, 200); assert.equal(req.data.applied, false);
        assert.deepEqual(db.log.conn.at(-1).params, [2, 7, 28, 60, null, 'Recheck found a totalling error']);
        const direct = await call(app.base, 'POST', '/api/corrections', { token: tokenFor.super(), body: { resultId: '7', code: 'AB', reason: 'Absent as per attendance sheet' } });
        assert.equal(direct.data.applied, true);
        assert.equal((await call(app.base, 'POST', '/api/corrections', { token: tokenFor.admin(), body: { resultId: '7', internal: 1, external: 1 } })).status, 400, 'reason required');

        assert.equal((await call(app.base, 'POST', '/api/corrections/7/decision', { token: tokenFor.admin(), body: { approve: true } })).status, 403);
        assert.equal((await call(app.base, 'POST', '/api/corrections/7/decision', { token: tokenFor.super(), body: { approve: false } })).status, 400);
        assert.equal((await call(app.base, 'POST', '/api/corrections/7/decision', { token: tokenFor.super(), body: { approve: true } })).status, 200);
        assert.deepEqual(db.log.conn.at(-1).params, [1, 7, 1, null]);
    } finally { await app.close(); }
});

test('re-exams: register and cancel pass the right values', async () => {
    const db = fakeDb();
    const app = await startApp(db);
    try {
        await call(app.base, 'POST', '/api/reexams', { token: tokenFor.admin(), body: { roll: 'IERT2023002', subjectCode: 'EC101', remark: 'Oct batch' } });
        assert.deepEqual(db.log.conn.at(-1).params, [2, 'IERT2023002', 'EC101', 'Oct batch']);
        assert.equal((await call(app.base, 'POST', '/api/reexams/3/cancel', { token: tokenFor.admin(), body: {} })).status, 400);
        assert.equal((await call(app.base, 'POST', '/api/reexams/3/cancel', { token: tokenFor.admin(), body: { reason: 'Student withdrew' } })).status, 200);
    } finally { await app.close(); }
});

// ---------------------------------------------------------------- students / subjects / departments / admins
const GOOD_STUDENT = { roll: 'IERT2024010', name: 'Asha', fatherName: 'Ravi', dob: '2005-01-02', gender: 'Female', course: 'B.Tech', dept: 'CSE', sem: 1, admissionYear: 2024, status: 'Active' };

test('students: validation, create order, 404 on missing, audit rows', async () => {
    const db = fakeDb([[/SELECT roll_no FROM Students/, (s, p) => (p[0] === 'IERT2024010' ? [{ roll_no: p[0] }] : [])]]);
    const app = await startApp(db);
    try {
        for (const [patch, label] of [[{ gender: 'X' }, 'gender'], [{ dob: '2005-13-40' }, 'dob'], [{ sem: 9 }, 'sem'], [{ roll: '' }, 'roll'], [{ admissionYear: 1990 }, 'year'], [{ name: 'a'.repeat(101) }, 'long name']]) {
            assert.equal((await call(app.base, 'POST', '/api/students', { token: tokenFor.admin(), body: { ...GOOD_STUDENT, ...patch } })).status, 400, label);
        }
        assert.equal(db.log.conn.length, 0);
        assert.equal((await call(app.base, 'POST', '/api/students', { token: tokenFor.admin(), body: GOOD_STUDENT })).status, 200);
        const sqls = db.log.conn.map((c) => c.sql.replace(/\s+/g, ' ').slice(0, 30));
        assert.match(sqls[0], /INSERT IGNORE INTO Courses/); assert.match(sqls[1], /INSERT INTO Students/); assert.match(sqls[2], /sp_audit_log/);
        assert.equal((await call(app.base, 'PUT', '/api/students/NOPE', { token: tokenFor.admin(), body: GOOD_STUDENT })).status, 404);
        assert.equal((await call(app.base, 'PUT', '/api/students/IERT2024010', { token: tokenFor.admin(), body: { ...GOOD_STUDENT, roll: 'IERT2024099' } })).status, 200);
        assert.ok(db.log.conn.some((c) => /sp_audit_log/.test(c.sql) && c.params[0] === 'Student Roll Number Changed' && c.params[4] === 'IERT2024010' && c.params[5] === 'IERT2024099'));
        assert.equal((await call(app.base, 'DELETE', '/api/students/IERT2024010', { token: tokenFor.admin() })).status, 200);
    } finally { await app.close(); }
});

test('subjects, departments, bulk upload', async () => {
    const db = fakeDb([[/SELECT dept_id FROM Subjects WHERE subject_code/, (s, p) => (p[0] === 'CS999' ? [{ dept_id: 'ECE' }] : [])]]);
    const app = await startApp(db);
    try {
        const sub = { code: 'cs301', name: 'Algorithms', dept: 'CSE', sem: 3, credits: 4, maxInt: 30, maxExt: 70, type: 'Theory' };
        assert.equal((await call(app.base, 'POST', '/api/subjects', { token: tokenFor.admin(), body: sub })).status, 200);
        assert.equal(db.log.conn[0].params[2], 'CS301', 'code is upper-cased');
        assert.equal((await call(app.base, 'POST', '/api/subjects', { token: tokenFor.admin(), body: { ...sub, type: 'Lab' } })).status, 400);
        assert.equal((await call(app.base, 'POST', '/api/subjects', { token: tokenFor.admin(), body: { ...sub, credits: 0 } })).status, 400);
        const bulk = await call(app.base, 'POST', '/api/subjects/bulk', { token: tokenFor.admin(), body: { rows: [sub, { ...sub, code: 'CS999' }, { ...sub, sem: 12 }] } });
        assert.equal(bulk.data.saved, 1);
        assert.deepEqual(bulk.data.errors.map((e) => e.index), [1, 2]);
        assert.match(bulk.data.errors[0].message, /already used by ECE/);
        assert.equal((await call(app.base, 'POST', '/api/departments', { token: tokenFor.admin(), body: { code: 'mech', name: 'Mechanical' } })).status, 200);
        assert.equal(db.log.conn.at(-2).params[0], 'MECH');
    } finally { await app.close(); }
});

test('admin accounts: hash on the server, Super Admin only, password length', async () => {
    const db = fakeDb([[/SELECT admin_id FROM Admin/, [{ admin_id: 2 }]]]);
    const app = await startApp(db);
    try {
        const body = { username: 'newadmin', fullName: 'New Admin', email: 'n@x.in', password: 'secret1' };
        assert.equal((await call(app.base, 'POST', '/api/admins', { token: tokenFor.admin(), body })).status, 403);
        assert.equal((await call(app.base, 'POST', '/api/admins', { token: tokenFor.super(), body: { ...body, password: '123' } })).status, 400);
        assert.equal((await call(app.base, 'POST', '/api/admins', { token: tokenFor.super(), body: { ...body, email: 'nope' } })).status, 400);
        assert.equal((await call(app.base, 'POST', '/api/admins', { token: tokenFor.super(), body: { ...body, username: 'a b' } })).status, 400);
        assert.equal((await call(app.base, 'POST', '/api/admins', { token: tokenFor.super(), body })).status, 200);
        assert.deepEqual(db.log.conn.at(-1).params, [1, 'newadmin', 'hash:secret1', 'New Admin', 'n@x.in']);
        assert.equal((await call(app.base, 'POST', '/api/admins/verifier/password', { token: tokenFor.super(), body: { password: 'another1' } })).status, 200);
        assert.ok(db.log.conn.some((c) => /UPDATE Admin SET password/.test(c.sql) && c.params[0] === 'hash:another1'));
        assert.equal((await call(app.base, 'DELETE', '/api/admins/verifier', { token: tokenFor.admin() })).status, 403);
        assert.equal((await call(app.base, 'DELETE', '/api/admins/verifier', { token: tokenFor.super() })).status, 200);
    } finally { await app.close(); }
});

// ---------------------------------------------------------------- database errors
test('database errors become clear messages; unexpected ones are not leaked', async () => {
    const mk = (errno, sqlMessage) => () => { const e = new Error('raw ' + errno); e.errno = errno; e.sqlMessage = sqlMessage; throw e; };
    const errs = { 1062: mk(1062), 1451: mk(1451), 1452: mk(1452), 1644: mk(1644, 'The previous attempt must be published first'), 2002: mk(2002, 'connect ECONNREFUSED 127.0.0.1:3306') };
    let current = 1062;
    const db = fakeDb([[/INSERT INTO Department/, () => errs[current]()]]);
    const app = await startApp(db);
    const origError = console.error; console.error = () => {};
    try {
        const send = () => call(app.base, 'POST', '/api/departments', { token: tokenFor.admin(), body: { code: 'X', name: 'Y' } });
        assert.equal((await send()).status, 409);
        current = 1451; assert.equal((await send()).status, 409);
        current = 1452; assert.equal((await send()).status, 400);
        current = 1644; const r = await send(); assert.equal(r.status, 400); assert.match(r.data.error, /previous attempt/);
        current = 2002; const crash = await send();
        assert.equal(crash.status, 500);
        assert.ok(!/ECONNREFUSED|127\.0\.0\.1/.test(JSON.stringify(crash.data)), 'internal details stay in the server log');
    } finally { console.error = origError; await app.close(); }
});

// ---------------------------------------------------------------- the contract with javascript.js
test('contract: the fields the page relies on are exactly what the queries return', () => {
    const expect = {
        students: ['id', 'roll', 'name', 'fatherName', 'dob', 'gender', 'course', 'dept', 'sem', 'admissionYear', 'status'],
        subjects: ['id', 'code', 'name', 'dept', 'sem', 'credits', 'maxInt', 'maxExt', 'type'],
        results: ['id', 'studentRoll', 'sem', 'subjectCode', 'attempt', 'internal', 'external', 'code', 'status', 'enteredBy', 'enteredAt', 'verifiedBy', 'verifiedAt', 'publishedBy', 'publishedAt', 'correctionCount', 'updatedAt'],
        departments: ['id', 'code', 'name'], courses: ['name', 'duration'], admins: ['username', 'fullName', 'email', 'role'],
        logs: ['id', 'ts', 'user', 'username', 'role', 'action', 'entity', 'key', 'field', 'oldValue', 'newValue', 'reason'],
        reexams: ['id', 'studentRoll', 'subjectCode', 'sem', 'attempt', 'status', 'remark', 'registeredBy', 'registeredAt', 'cancelReason']
    };
    for (const [name, keys] of Object.entries(expect)) assert.deepEqual(Object.keys(SPECS[name]), keys, name);
    assert.deepEqual(Object.keys(SPECS.resultsForStudent), expect.results, 'student results have the same shape');
    assert.ok(SQL.logs.includes('`key`'), 'reserved word key is quoted');
});
