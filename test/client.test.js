'use strict';
// Runs the REAL browser code (public/javascript.js) against the REAL server, with a simulated database.
// It checks that the page and the API agree, and that the whole workflow works end to end.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const { startApp } = require('./helpers');

// ---------------------------------------------------------------- simulated database (mimics the stored procedures)
function simulatedDb() {
    const s = {
        admins: [
            { id: 1, username: 'admin', role: 'Super Admin', fullName: 'Super Admin', email: 'a@x.in', hash: 'hash:123' },
            { id: 2, username: 'verifier', role: 'Admin', fullName: 'Exam Cell Admin', email: 'v@x.in', hash: 'hash:123' }
        ],
        departments: [{ id: 'CSE', code: 'CSE', name: 'Computer Science' }, { id: 'ECE', code: 'ECE', name: 'Electronics' }],
        courses: [{ name: 'B.Tech', duration: 8 }],
        students: [
            { id: 'IERT2023001', roll: 'IERT2023001', name: 'Rahul', fatherName: 'A', dob: '2004-05-12', gender: 'Male', course: 'B.Tech', dept: 'CSE', sem: 2, admissionYear: 2023, status: 'Active' },
            { id: 'IERT2023002', roll: 'IERT2023002', name: 'Priya', fatherName: 'B', dob: '2004-08-30', gender: 'Female', course: 'B.Tech', dept: 'ECE', sem: 1, admissionYear: 2023, status: 'Active' }
        ],
        subjects: [
            { id: '1', code: 'CS101', name: 'Maths', dept: 'CSE', sem: 1, credits: 4, maxInt: 30, maxExt: 70, type: 'Theory' },
            { id: '2', code: 'EC101', name: 'Circuits', dept: 'ECE', sem: 1, credits: 4, maxInt: 30, maxExt: 70, type: 'Theory' },
            { id: '3', code: 'EC102', name: 'Signals', dept: 'ECE', sem: 1, credits: 4, maxInt: 30, maxExt: 70, type: 'Theory' }
        ],
        results: [], reexams: [], corrections: [], logs: [], nextId: 1
    };
    const me = (id) => s.admins.find((a) => a.id === id);
    const fail = (msg) => { const e = new Error(msg); e.errno = 1644; e.sqlMessage = msg; throw e; };
    const now = () => new Date().toISOString().slice(0, 19) + 'Z';
    const log = (actor, action, key) => s.logs.unshift({ id: String(s.logs.length + 1), ts: now(), user: actor.fullName, username: actor.username, role: actor.role, action, entity: 'Result', key: key || null, field: null, oldValue: null, newValue: null, reason: null });
    const key = (r) => `${r.studentRoll}/${r.subjectCode}/A${r.attempt}`;
    const byId = (id) => s.results.find((r) => r.id === String(id));

    function exec(sql, p, actorId) {
        const actor = actorId ? me(actorId) : null;
        const need = (superOnly) => { if (superOnly && actor.role !== 'Super Admin') fail('Only a Super Admin can do this'); };
        if (/SELECT admin_id, admin_username, password/.test(sql)) return s.admins.filter((a) => a.username.toLowerCase() === p[0].toLowerCase()).map((a) => ({ admin_id: a.id, admin_username: a.username, password: a.hash, full_name: a.fullName, email: a.email, role: a.role }));
        if (/AS `maxInt`/.test(sql)) { const d = /WHERE sb.dept_id/.test(sql) ? s.students.find((x) => x.roll === p[0]).dept : null; return s.subjects.filter((x) => !d || x.dept === d); }
        if (/FROM Students st/.test(sql) && /AS `roll`/.test(sql)) {
            if (/st\.date_of_birth = \?/.test(sql)) return s.students.filter((x) => x.roll === p[0] && x.dob === p[1]);
            return /WHERE st.roll_no = \?/.test(sql) ? s.students.filter((x) => x.roll === p[0]) : s.students;
        }
        if (/FROM Admin/.test(sql) && /AS `username`/.test(sql)) return (/WHERE admin_id/.test(sql) ? s.admins.filter((a) => a.id === p[0]) : s.admins).map(({ username, fullName, email, role }) => ({ username, fullName, email, role }));
        if (/FROM Department/.test(sql) && /AS `code`/.test(sql)) return s.departments;
        if (/FROM Courses/.test(sql) && /AS `duration`/.test(sql)) return s.courses;
        if (/FROM v_result_queue/.test(sql)) {
            const student = /NULL AS `enteredBy`/.test(sql);
            const rows = /q.roll_no = \?/.test(sql) ? s.results.filter((r) => r.studentRoll === p[0] && r.status === 'Published') : s.results;
            return rows.map((r) => (student ? { ...r, enteredBy: null, verifiedBy: null, publishedBy: null } : r));
        }
        if (/FROM Re_Exam_Registrations/.test(sql)) return s.reexams;
        if (/FROM Result_Corrections/.test(sql)) return s.corrections.map((c) => ({ id: c.id, resultId: c.resultId, studentRoll: c.studentRoll, subjectCode: c.subjectCode, sem: c.sem, attempt: c.attempt, oldInternal: c.old.internal, oldExternal: c.old.external, oldCode: c.old.code, newInternal: c.nu.internal, newExternal: c.nu.external, newCode: c.nu.code, reason: c.reason, status: c.status, requestedBy: c.requestedBy, requestedAt: c.requestedAt, decidedBy: c.decidedBy, decidedAt: null, decisionNote: c.note }));
        if (/FROM v_audit_log_detail/.test(sql)) return s.logs;
        if (/^CALL sp_set_actor/.test(sql)) return [];
        if (/^CALL sp_audit_log/.test(sql)) { log(actor, p[0], p[2]); return []; }
        if (/^CALL sp_save_draft/.test(sql)) {
            const [, roll, code, attempt, i, e, c] = p;
            const st = s.students.find((x) => x.roll === roll), sub = s.subjects.find((x) => x.code === code);
            if (!st || !sub) fail('Unknown student or subject');
            let r = s.results.find((x) => x.studentRoll === roll && x.subjectCode === code && x.attempt === attempt);
            if (attempt > 1 && !s.reexams.some((x) => x.studentRoll === roll && x.subjectCode === code && x.attempt === attempt && x.status === 'Registered')) fail('Student is not registered for this re-exam attempt');
            if (r && r.status === 'Published') fail('Published results are locked. Use sp_request_correction (a documented reason is required)');
            if (!r) { r = { id: String(s.nextId++), studentRoll: roll, sem: sub.sem, subjectCode: code, attempt, status: 'Draft', enteredBy: actor.username, enteredAt: now(), verifiedBy: null, verifiedAt: null, publishedBy: null, publishedAt: null, correctionCount: 0, updatedAt: now() }; s.results.push(r); }
            else if (r.internal !== i || r.external !== e || r.code !== c) Object.assign(r, { status: 'Draft', enteredBy: actor.username, verifiedBy: null });
            Object.assign(r, { internal: i, external: e, code: c });
            log(actor, 'Mark Entered (Draft)', key(r)); return [];
        }
        if (/^CALL sp_verify_result/.test(sql)) { const r = byId(p[1]); if (!r || r.status !== 'Draft') fail('Result not found or not in Draft'); if (r.enteredBy === actor.username) fail('A mark cannot be verified by the admin who entered it'); Object.assign(r, { status: 'Verified', verifiedBy: actor.username }); log(actor, 'Result Verified', key(r)); return []; }
        if (/^CALL sp_return_to_draft/.test(sql)) { const r = byId(p[1]); if (!r || r.status !== 'Verified') fail('Result not found or not Verified'); Object.assign(r, { status: 'Draft', verifiedBy: null }); return []; }
        if (/^CALL sp_publish_result\(/.test(sql)) { need(true); const r = byId(p[1]); if (!r || r.status !== 'Verified') fail('Result not found or not Verified'); Object.assign(r, { status: 'Published', publishedBy: actor.username, publishedAt: now() }); log(actor, 'Result Published', key(r)); return []; }
        if (/^CALL sp_request_correction/.test(sql)) {
            const r = byId(p[1]); if (!r || r.status !== 'Published') fail('Only published results need a correction');
            if (String(p[5]).length < 10) fail('A documented reason of at least 10 characters is required');
            const c = { id: String(s.corrections.length + 1), resultId: r.id, studentRoll: r.studentRoll, subjectCode: r.subjectCode, sem: r.sem, attempt: r.attempt, old: { internal: r.internal, external: r.external, code: r.code }, nu: { internal: p[2], external: p[3], code: p[4] }, reason: p[5], status: 'Pending', requestedBy: actor.username, requestedAt: now(), decidedBy: null, note: null };
            s.corrections.push(c);
            if (actor.role === 'Super Admin') { Object.assign(r, c.nu, { correctionCount: r.correctionCount + 1 }); Object.assign(c, { status: 'Approved', decidedBy: actor.username }); }
            return [];
        }
        if (/^CALL sp_decide_correction/.test(sql)) {
            need(true); const c = s.corrections.find((x) => x.id === String(p[1])); if (!c || c.status !== 'Pending') fail('Correction not found or already decided');
            if (p[2] === 1) { const r = byId(c.resultId); Object.assign(r, c.nu, { correctionCount: r.correctionCount + 1 }); c.status = 'Approved'; log(actor, 'Published Mark Corrected', key(r)); }
            else { c.status = 'Rejected'; c.note = p[3]; }
            c.decidedBy = actor.username; return [];
        }
        if (/^CALL sp_register_reexam/.test(sql)) {
            const [, roll, code, remark] = p; const rows = s.results.filter((r) => r.studentRoll === roll && r.subjectCode === code);
            if (!rows.length) fail('No result exists for this student and subject');
            const next = Math.max(...rows.map((r) => r.attempt)) + 1; const sub = s.subjects.find((x) => x.code === code);
            s.reexams.push({ id: String(s.reexams.length + 1), studentRoll: roll, subjectCode: code, sem: sub.sem, attempt: next, status: 'Registered', remark, registeredBy: actor.username, registeredAt: now(), cancelReason: null });
            return [];
        }
        if (/^CALL sp_create_admin/.test(sql)) { need(true); s.admins.push({ id: s.admins.length + 1, username: p[1], hash: p[2], fullName: p[3], email: p[4], role: 'Admin' }); return []; }
        if (/^CALL sp_delete_admin/.test(sql)) { need(true); s.admins = s.admins.filter((a) => a.username !== p[1]); return []; }
        if (/^INSERT IGNORE INTO Courses/.test(sql)) { if (!s.courses.some((c) => c.name === p[0])) s.courses.push({ name: p[0], duration: p[1] }); return []; }
        if (/^INSERT INTO Students/.test(sql)) { const [roll, dept, name, fatherName, dob, gender, admissionYear, sem, status, course] = p; s.students.push({ id: roll, roll, name, fatherName, dob, gender, course, dept, sem, admissionYear, status }); return []; }
        if (/^SELECT roll_no FROM Students/.test(sql)) return s.students.filter((x) => x.roll === p[0]).map((x) => ({ roll_no: x.roll }));
        return [];
    }
    return {
        state: s,
        async query(sql, params) { return exec(sql, params || [], null); },
        async withAdmin(adminId, fn) { return fn({ query: async (sql, params) => exec(sql, params || [], adminId) }); },
        async ping() { return true; }
    };
}

// ---------------------------------------------------------------- the page, running in a stub browser
async function loadPage(base) {
    const store = {};
    const els = {};
    const mkEl = () => ({ classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, style: {}, dataset: {}, value: '', innerHTML: '', innerText: '', textContent: '',
        checked: false, disabled: false, appendChild() {}, remove() {}, querySelector() { return mkEl(); }, querySelectorAll() { return []; }, closest() { return mkEl(); }, removeAttribute() {}, getContext() { return {}; }, reset() {}, click() {} });
    const ctx = {
        console, setTimeout, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Blob: function () {}, URL: { createObjectURL() { return ''; }, revokeObjectURL() {} },
        sessionStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
        document: { getElementById: (id) => els[id] || (els[id] = mkEl()), querySelectorAll: () => [], createElement: () => mkEl() },
        fetch: (url, opts) => fetch(base + url, opts), confirm: () => true, prompt: () => 'newpass1', Chart: function () {}, addEventListener() {}
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'javascript.js'), 'utf8'), ctx);
    const run = (code) => vm.runInContext(code, ctx);
    run('var __toasts = []; showToast = function (m, t) { __toasts.push((t || "info") + ": " + m); };');
    return {
        run, store, ctx,
        el: (id) => run(`document.getElementById(${JSON.stringify(id)})`),
        toasts: () => run('__toasts.splice(0)'),
        setRows: (rows) => { ctx.document.querySelectorAll = (sel) => (/entry-marks-tbody/.test(sel) ? rows.map(fakeRow) : []); }
    };
}
const fakeRow = ({ code, internal = '', external = '', special = '', locked = '0' }) => ({
    dataset: { sub: code, locked },
    querySelector: (sel) => ({ value: /code/.test(sel) ? special : /internal/.test(sel) ? internal : external })
});

async function login(page, kind, a, b) {
    page.el(kind === 'admin' ? 'login-username' : 'login-roll').value = a;
    page.el(kind === 'admin' ? 'login-password' : 'login-dob').value = b;
    await page.run(kind === 'admin' ? 'handleAdminLogin({ preventDefault() {} })' : 'handleStudentLogin({ preventDefault() {} })');
}

// ---------------------------------------------------------------- the end-to-end story
test('page + server: the whole Draft -> Verify -> Publish workflow, as different people', async () => {
    const sim = simulatedDb();
    const app = await startApp(sim);
    const page = await loadPage(app.base);
    try {
        // --- wrong passwords are refused, nothing is kept
        await login(page, 'admin', 'admin', 'nope');
        assert.match(page.toasts().join(), /Invalid admin credentials/);
        assert.equal(page.run('currentRole'), null);
        assert.equal(page.run('authToken'), null);

        // --- verifier (plain Admin) logs in and enters marks for Priya
        await login(page, 'admin', 'verifier', '123');
        assert.equal(page.run('currentRole'), 'admin');
        assert.equal(page.run('currentUser.role'), 'Admin');
        assert.equal(page.run('can("publishResults")'), false);
        assert.equal(page.run('can("manageAdmins")'), false);
        assert.equal(page.run('db.students.length'), 2);
        assert.ok(page.store.iert_token, 'token kept for this tab only (sessionStorage)');
        assert.equal(Object.keys(page.store).some((k) => /iert_(students|results|admins)/.test(k)), false, 'no data is stored in the browser');

        page.run("activeSearchResultRoll = 'IERT2023002'");
        page.el('entry-attempt-select').value = '1';
        page.setRows([{ code: 'EC101', internal: '10', external: '15' }, { code: 'EC102', special: 'AB' }]);
        await page.run('saveMarksEntry({ preventDefault() {} })');
        assert.match(page.toasts().join(), /saved as DRAFT/i);
        assert.deepEqual(sim.state.results.map((r) => [r.subjectCode, r.status, r.enteredBy, r.code]), [['EC101', 'Draft', 'verifier', null], ['EC102', 'Draft', 'verifier', 'AB']]);
        assert.equal(page.run('db.results.length'), 2, 'page reloaded the drafts from the server');

        // out-of-range marks are caught in the browser before reaching the server
        page.setRows([{ code: 'EC101', internal: '99', external: '15' }]);
        await page.run('saveMarksEntry({ preventDefault() {} })');
        assert.match(page.toasts().join(), /Internal marks must be between 0 and 30/);

        // --- verifier cannot verify own entries
        const ids = page.run('db.results.map(r => r.id)');
        await page.run(`verifyResults(${JSON.stringify(ids)})`);
        assert.match(page.toasts().join(), /you entered them/);
        assert.ok(sim.state.results.every((r) => r.status === 'Draft'));

        // --- a plain Admin cannot publish: blocked in the page AND by the server
        await page.run(`publishResults(${JSON.stringify(ids)})`);
        assert.match(page.toasts().join(), /Only a Super Admin/);
        const direct = await fetch(app.base + '/api/results/publish', { method: 'POST', headers: { Authorization: 'Bearer ' + page.run('authToken'), 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
        assert.equal(direct.status, 403);

        // --- Super Admin logs in on the same page, verifies and publishes
        await page.run('logout()');
        assert.equal(page.run('db.results.length'), 0, 'previous session data is wiped on logout');
        assert.equal(page.run('authToken'), null);
        await login(page, 'admin', 'admin', '123');
        assert.equal(page.run('currentUser.role'), 'Super Admin');
        await page.run('loadData(["results"])');
        await page.run(`verifyResults(${JSON.stringify(ids)})`);
        assert.match(page.toasts().join(), /2 result\(s\) verified/);
        await page.run(`publishResults(${JSON.stringify(ids)})`);
        assert.match(page.toasts().join(), /2 result\(s\) published/);
        assert.ok(sim.state.results.every((r) => r.status === 'Published' && r.publishedBy === 'admin'));

        // --- locked: editing a published mark is refused with the server's message
        page.setRows([{ code: 'EC101', internal: '20', external: '50' }]);
        page.run("activeSearchResultRoll = 'IERT2023002'");
        await page.run('saveMarksEntry({ preventDefault() {} })');
        assert.match(page.toasts().join(), /locked/);

        // --- Super Admin applies a correction directly; the audit log shows it
        const ec101 = page.run('db.results.find(r => r.subjectCode === "EC101").id');
        page.run(`openCorrectionModal("${ec101}")`);
        page.el('corr-result-id').value = ec101; page.el('corr-internal').value = '12'; page.el('corr-external').value = '15'; page.el('corr-code').value = '';
        page.el('corr-reason').value = 'short';
        await page.run('submitCorrection({ preventDefault() {} })');
        assert.match(page.toasts().join(), /documented reason/);
        page.el('corr-reason').value = 'Recheck found a totalling error';
        await page.run('submitCorrection({ preventDefault() {} })');
        assert.match(page.toasts().join(), /Correction applied/);
        assert.equal(sim.state.results.find((r) => r.subjectCode === 'EC101').internal, 12);
        assert.equal(page.run('db.results.find(r => r.subjectCode === "EC101").internal'), 12, 'page shows the corrected value');

        // --- backlog -> re-exam registration
        assert.equal(page.run('backlogRows().map(b => b.sub.code).sort().join()'), 'EC101,EC102');
        const row = page.run('(() => { const b = backlogRows().find(b => b.sub.code === "EC101"); return { st: b.st.id, sub: b.sub.id }; })()');
        page.run(`registerReexam("${row.st}", "${row.sub}")`);
        await page.run("reasonCallback.cb('Oct batch')");
        assert.equal(sim.state.reexams.length, 1);
        assert.equal(sim.state.reexams[0].attempt, 2);
        assert.equal(page.run('attemptOptions(db.students.find(s => s.roll === "IERT2023002"), 1).join()'), '1,2');

        // --- admin accounts: Super Admin creates, plain Admin cannot
        page.el('m-admin-username').value = 'newadmin'; page.el('m-admin-fullname').value = 'New'; page.el('m-admin-email').value = 'n@x.in'; page.el('m-admin-password').value = 'secret1';
        await page.run('saveAdminUser({ preventDefault() {} })');
        assert.ok(sim.state.admins.some((a) => a.username === 'newadmin' && a.hash === 'hash:secret1' && a.role === 'Admin'), 'password is hashed by the server');
        assert.ok(!JSON.stringify(page.run('db.admins')).includes('hash:'), 'password hashes never reach the page');

        // --- audit trail visible to the page, newest first
        await page.run('loadData(["logs"])');
        const actions = page.run('db.logs.map(l => l.action)');
        assert.ok(actions.includes('Result Verified') && actions.includes('Result Published'));
        assert.ok(page.run('db.logs.every(l => l.username)'));
    } finally { await app.close(); }
});

test('page + server: a student sees only their own published results', async () => {
    const sim = simulatedDb();
    sim.state.results.push(
        { id: '1', studentRoll: 'IERT2023002', sem: 1, subjectCode: 'EC101', attempt: 1, internal: 20, external: 50, code: null, status: 'Published', enteredBy: 'verifier', enteredAt: 't', verifiedBy: 'admin', verifiedAt: 't', publishedBy: 'admin', publishedAt: '2026-01-01T00:00:00Z', correctionCount: 0, updatedAt: 't' },
        { id: '2', studentRoll: 'IERT2023002', sem: 1, subjectCode: 'EC102', attempt: 1, internal: 5, external: 5, code: null, status: 'Draft', enteredBy: 'verifier', enteredAt: 't', verifiedBy: null, verifiedAt: null, publishedBy: null, publishedAt: null, correctionCount: 0, updatedAt: 't' },
        { id: '3', studentRoll: 'IERT2023001', sem: 1, subjectCode: 'CS101', attempt: 1, internal: 25, external: 55, code: null, status: 'Published', enteredBy: 'x', enteredAt: 't', verifiedBy: 'y', verifiedAt: 't', publishedBy: 'z', publishedAt: '2026-01-01T00:00:00Z', correctionCount: 0, updatedAt: 't' });
    const app = await startApp(sim);
    const page = await loadPage(app.base);
    try {
        await login(page, 'student', 'IERT2023002', '2004-01-01');
        assert.match(page.toasts().join(), /Invalid Roll Number or Date of Birth/);
        await login(page, 'student', 'IERT2023002', '2004-08-30');
        assert.equal(page.run('currentRole'), 'student');
        assert.deepEqual(page.run('db.results.map(r => r.subjectCode)'), ['EC101'], 'no drafts, no other students');
        assert.deepEqual(page.run('db.students.map(s => s.roll)'), ['IERT2023002']);
        assert.equal(page.run('db.results[0].enteredBy'), null, 'student cannot see which admin entered the mark');
        assert.equal(page.run('calculateSemesterMetrics("IERT2023002", 1).subjects.length'), 1);
        assert.equal(page.run('db.admins.length + db.logs.length + db.corrections.length'), 0);

        // students are refused admin data by the server even if they ask directly
        const token = page.run('authToken');
        for (const name of ['logs', 'admins', 'reexams', 'corrections']) {
            const r = await fetch(app.base + '/api/data/' + name, { headers: { Authorization: 'Bearer ' + token } });
            assert.equal(r.status, 403, name);
        }
    } finally { await app.close(); }
});

test('page + server: session restore after a refresh, and expiry', async () => {
    const sim = simulatedDb();
    const app = await startApp(sim);
    const page = await loadPage(app.base);
    try {
        await login(page, 'admin', 'admin', '123');
        page.run('switchAdminTab("verify")');                               // saves the session
        const keep = { iert_token: page.store.iert_token, iert_session: page.store.iert_session };
        assert.ok(keep.iert_token && keep.iert_session);

        // "refresh": fresh page, same sessionStorage
        const page2 = await loadPage(app.base);
        Object.assign(page2.store, keep);
        page2.run(`authToken = ${JSON.stringify(keep.iert_token)}`);
        await page2.run('restoreSession()');
        assert.equal(page2.run('currentRole'), 'admin');
        assert.equal(page2.run('activeAdminTab'), 'verify');
        assert.equal(page2.run('db.students.length'), 2);

        // tampered / expired token: back to the login screen, no data kept
        const page3 = await loadPage(app.base);
        Object.assign(page3.store, keep, { iert_token: keep.iert_token.slice(0, -3) + 'abc' });
        page3.run(`authToken = ${JSON.stringify(page3.store.iert_token)}`);
        await page3.run('restoreSession()');
        assert.equal(page3.run('currentRole'), null);
        assert.equal(page3.run('authToken'), null);

        // a token that stops working mid-session logs the page out cleanly
        await page.run('loadData(["students"])');
        page.run('authToken = "bad.token.here"');
        await page.run('manualRefresh()');
        assert.equal(page.run('currentRole'), null);
        assert.match(page.toasts().join(), /session has ended|Please log in again/);

        // server unreachable: a friendly message, not a crash
        const dead = await loadPage('http://127.0.0.1:1');
        await login(dead, 'admin', 'admin', '123');
        assert.match(dead.toasts().join(), /Cannot reach the server/);
    } finally { await app.close(); }
});
