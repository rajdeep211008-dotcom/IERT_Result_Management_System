'use strict';
// Walks through the whole workflow against the RUNNING server and the REAL database:
//   start the server (npm start), then in a second terminal run:   npm run smoke
// It creates one test student ("Smoke Test ...") each run. Students that have results cannot be deleted
// (that protection is deliberate), so a few of them will stay in the Students list.
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
let failures = 0;

const check = (ok, label, extra) => {
    console.log(`${ok ? '  ✔' : '  ✘'} ${label}${!ok && extra ? '   -> ' + extra : ''}`);
    if (!ok) failures++;
};
async function call(method, url, token, body) {
    const res = await fetch(BASE + url, {
        method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body)
    });
    let data = null; try { data = await res.json(); } catch (e) { /* empty */ }
    return { status: res.status, data };
}
const step = (t) => console.log('\n' + t);

(async () => {
    step('1. Server and database');
    const health = await call('GET', '/api/health');
    check(health.status === 200 && health.data.database === true, 'server is up and MySQL answers', JSON.stringify(health.data));
    if (!health.data || !health.data.database) { console.log('\nStop here: fix the connection first (see README, Troubleshooting).'); process.exit(1); }

    step('2. Logins (run "npm run set-demo-passwords" once if these fail)');
    const sa = await call('POST', '/api/auth/admin-login', null, { username: 'admin', password: '123' });
    const ad = await call('POST', '/api/auth/admin-login', null, { username: 'verifier', password: '123' });
    check(sa.status === 200 && sa.data.admin.role === 'Super Admin', 'admin logs in as Super Admin', sa.data && sa.data.error);
    check(ad.status === 200 && ad.data.admin.role === 'Admin', 'verifier logs in as Admin', ad.data && ad.data.error);
    check((await call('POST', '/api/auth/admin-login', null, { username: 'admin', password: 'wrong' })).status === 401, 'a wrong password is refused');
    if (failures) process.exit(1);
    const SUPER = sa.data.token, ADMIN = ad.data.token;

    step('3. A new test student');
    const subjects = (await call('GET', '/api/data/subjects', ADMIN)).data;
    const dept = [...new Set(subjects.map((s) => s.dept))].find((d) => subjects.filter((s) => s.dept === d && s.sem === 1).length >= 2);
    const [subA, subB] = subjects.filter((s) => s.dept === dept && s.sem === 1);
    const roll = 'SMOKE' + Date.now().toString().slice(-8);
    const student = { roll, name: 'Smoke Test ' + roll.slice(-4), fatherName: 'Test', dob: '2005-01-02', gender: 'Other', course: 'B.Tech', dept, sem: 1, admissionYear: 2024, status: 'Active' };
    check((await call('POST', '/api/students', ADMIN, student)).status === 200, `student ${roll} created in ${dept}`);

    step('4. Draft -> Verify -> Publish');
    const drafts = await call('POST', '/api/results/draft', ADMIN, { items: [
        { roll, subjectCode: subA.code, attempt: 1, internal: 10, external: 15 },
        { roll, subjectCode: subB.code, attempt: 1, internal: null, external: null, code: 'AB' }] });
    check(drafts.status === 200 && drafts.data.saved === 2 && !drafts.data.errors.length, 'verifier saves 2 marks as drafts (one is AB)', JSON.stringify(drafts.data));
    const rows = (await call('GET', '/api/data/results', ADMIN)).data.filter((r) => r.studentRoll === roll);
    const ids = rows.map((r) => r.id);
    check(rows.length === 2 && rows.every((r) => r.status === 'Draft' && r.enteredBy === 'verifier'), 'rows are Draft, entered by verifier');
    const studentLogin = await call('POST', '/api/auth/student-login', null, { roll, dob: '2005-01-02' });
    check(studentLogin.status === 200, 'student can log in');
    const STUDENT = studentLogin.data.token;
    check((await call('GET', '/api/data/results', STUDENT)).data.length === 0, 'student sees nothing while results are drafts');

    const own = await call('POST', '/api/results/verify', ADMIN, { ids });
    check(own.status === 200 && own.data.verified === 0 && own.data.own === 2, 'verifier cannot verify their own marks', JSON.stringify(own.data));
    check((await call('POST', '/api/results/publish', ADMIN, { ids })).status === 403, 'a plain Admin cannot publish (403)');
    const ver = await call('POST', '/api/results/verify', SUPER, { ids });
    check(ver.data && ver.data.verified === 2, 'a different person (admin) verifies both', JSON.stringify(ver.data));
    check((await call('GET', '/api/data/results', STUDENT)).data.length === 0, 'student still sees nothing while only verified');
    const pub = await call('POST', '/api/results/publish', SUPER, { ids });
    check(pub.data && pub.data.published === 2, 'Super Admin publishes', JSON.stringify(pub.data));
    const seen = (await call('GET', '/api/data/results', STUDENT)).data;
    check(seen.length === 2 && seen.every((r) => r.status === 'Published' && r.enteredBy === null), 'student now sees 2 published results, without admin names');

    step('5. Locked after publishing, corrections');
    const locked = await call('POST', '/api/results/draft', ADMIN, { items: [{ roll, subjectCode: subA.code, attempt: 1, internal: 20, external: 50 }] });
    check(locked.data && locked.data.saved === 0 && /locked/i.test(locked.data.errors[0].message), 'published marks are locked', JSON.stringify(locked.data));
    const rowA = rows.find((r) => r.subjectCode === subA.code);
    check((await call('POST', '/api/corrections', ADMIN, { resultId: rowA.id, internal: 12, external: 15, reason: 'short' })).status === 400, 'a correction without a proper reason is refused');
    check((await call('POST', '/api/corrections', ADMIN, { resultId: rowA.id, internal: 12, external: 15, reason: 'Recheck found a totalling error' })).status === 200, 'admin requests a correction');
    const corr = (await call('GET', '/api/data/corrections', SUPER)).data.find((c) => c.studentRoll === roll && c.status === 'Pending');
    check(!!corr, 'request is Pending');
    check((await call('POST', `/api/corrections/${corr.id}/decision`, ADMIN, { approve: true })).status === 403, 'a plain Admin cannot approve it (403)');
    check((await call('POST', `/api/corrections/${corr.id}/decision`, SUPER, { approve: true })).status === 200, 'Super Admin approves');
    const after = (await call('GET', '/api/data/results', SUPER)).data.find((r) => r.id === rowA.id);
    check(after.internal === 12 && after.status === 'Published', 'published mark changed to the corrected value, still published');

    step('6. Backlog and re-exam');
    check((await call('POST', '/api/reexams', ADMIN, { roll, subjectCode: subB.code, remark: 'smoke test' })).status === 200, 'AB subject registered for a re-exam');
    const att = await call('POST', '/api/results/draft', ADMIN, { items: [{ roll, subjectCode: subB.code, attempt: 2, internal: 22, external: 48 }] });
    check(att.data && att.data.saved === 1, 'attempt 2 marks saved as draft', JSON.stringify(att.data));
    const a2 = (await call('GET', '/api/data/results', SUPER)).data.filter((r) => r.studentRoll === roll && r.attempt === 2).map((r) => r.id);
    await call('POST', '/api/results/verify', SUPER, { ids: a2 });
    check((await call('POST', '/api/results/publish', SUPER, { ids: a2 })).data.published === 1, 'attempt 2 verified and published');
    const all = (await call('GET', '/api/data/results', STUDENT)).data.filter((r) => r.subjectCode === subB.code);
    check(all.length === 2 && all.some((r) => r.attempt === 1 && r.code === 'AB') && all.some((r) => r.attempt === 2 && r.internal === 22), 'the original AB attempt is kept next to the improved marks');

    step('7. Audit trail');
    const logs = (await call('GET', '/api/data/logs', SUPER)).data;
    const mine = logs.filter((l) => (l.key || '').startsWith(roll + '/' + subA.code));
    check(mine.some((l) => l.action === 'Result Verified') && mine.some((l) => l.action === 'Result Published'), 'verify and publish are logged');
    check(mine.some((l) => /Corrected/.test(l.action) && l.field === 'internal' && l.oldValue === '10' && l.newValue === '12' && l.reason), 'the correction is logged with old value, new value and reason');

    console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed. The server, database and page rules work together.');
    process.exit(failures ? 1 : 0);
})().catch((err) => { console.error('\nCould not finish:', err.message); process.exit(1); });
