'use strict';
// The display logic in public/javascript.js (marks codes, best attempt, backlogs, Year Back, tables).
// Data is placed straight into the page, so no server is involved.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const fs = require('fs');
const path = require('path');

function page() {
    const els = {};
    const mkEl = () => ({ classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, style: {}, dataset: {}, value: '', innerHTML: '', innerText: '', textContent: '',
        checked: false, disabled: false, appendChild() {}, remove() {}, querySelector() { return mkEl(); }, querySelectorAll() { return []; }, closest() { return mkEl(); }, removeAttribute() {}, getContext() { return {}; }, reset() {}, click() {} });
    const ctx = { console, setTimeout, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Blob: function () {}, URL: { createObjectURL() { return ''; }, revokeObjectURL() {} },
        sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
        document: { getElementById: (id) => els[id] || (els[id] = mkEl()), querySelectorAll: () => [], createElement: () => mkEl() },
        fetch: async () => { throw new Error('no network in this test'); }, confirm: () => true, Chart: function () {}, addEventListener() {} };
    ctx.window = ctx; vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'javascript.js'), 'utf8'), ctx);
    return { run: (c) => vm.runInContext(c, ctx), el: (id) => ctx.document.getElementById(id) };
}

let n = 0;
const res = (roll, sem, code, attempt, internal, external, special = null, status = 'Published') =>
    ({ id: String(++n), studentRoll: roll, sem, subjectCode: code, attempt, internal, external, code: special, status, enteredBy: 'a', verifiedBy: 'b', publishedBy: 'c', publishedAt: '2026-01-01T00:00:00Z', correctionCount: 0, updatedAt: '2026-01-01T00:00:00Z' });
const subj = (code, dept, sem, credits, type = 'Theory') => ({ id: code, code, name: code + ' name', dept, sem, credits, maxInt: 30, maxExt: 70, type });
const student = (roll, dept = 'CSE') => ({ id: roll, roll, name: 'S ' + roll, fatherName: 'F', dob: '2004-01-01', gender: 'Male', course: 'B.Tech', dept, sem: 3, admissionYear: 2023, status: 'Active' });

function seed(p, data) { p.run(`Object.assign(db, ${JSON.stringify(data)})`); }
const BASE = { departments: [{ id: 'CSE', code: 'CSE', name: 'CS' }], courses: [{ name: 'B.Tech', duration: 8 }, { name: 'Diploma', duration: 6 }] };

test('codes: AB and UFM fail with 0 marks, WH withholds the semester, best attempt counts', () => {
    const p = page();
    seed(p, { ...BASE, students: [student('R1')], subjects: ['A', 'B', 'C', 'D', 'E'].map((c) => subj(c, 'CSE', 1, 4)),
        results: [res('R1', 1, 'A', 1, 25, 55), res('R1', 1, 'B', 1, null, null, 'AB'), res('R1', 1, 'C', 1, 10, 15), res('R1', 1, 'C', 2, 20, 40),
                  res('R1', 1, 'D', 1, null, null, 'UFM'), res('R1', 1, 'E', 1, 30, 70, null, 'Draft')] });
    const m = p.run('calculateSemesterMetrics("R1", 1)');
    const by = Object.fromEntries(m.subjects.map((s) => [s.code, s]));
    assert.equal(m.subjects.length, 4, 'the Draft row is invisible');
    assert.ok(by.B.isFailed && by.B.total === 0 && by.B.specialCode === 'AB');
    assert.ok(by.D.isFailed && by.D.specialCode === 'UFM');
    assert.ok(!by.C.isFailed && by.C.total === 60 && by.C.attempt === 2 && by.C.history.map((h) => h.label).join() === '25,60', 'improved marks counted, original kept in history');
    assert.equal(m.status, 'FAILED / BACKLOG');
    p.run('db.results.find(r => r.subjectCode === "A").code = "WH"; db.results.find(r => r.subjectCode === "A").internal = null; db.results.find(r => r.subjectCode === "A").external = null;');
    const w = p.run('calculateSemesterMetrics("R1", 1)');
    assert.ok(w.isWithheld && w.status === 'WITHHELD');
    // a worse re-exam never lowers the marks
    p.run('db.results.push(' + JSON.stringify(res('R1', 1, 'C', 3, 1, 1)) + ')');
    assert.equal(p.run('calculateSemesterMetrics("R1", 1).subjects.find(s => s.code === "C").total'), 60);
});

test('backlogs list failed subjects and track re-exam registration', () => {
    const p = page();
    seed(p, { ...BASE, students: [student('R1')], subjects: [subj('A', 'CSE', 1, 4), subj('B', 'CSE', 1, 4)],
        results: [res('R1', 1, 'A', 1, 5, 5), res('R1', 1, 'B', 1, 25, 55)], reexams: [] });
    assert.equal(p.run('backlogRows().map(b => b.sub.code + ":" + b.regState).join()'), 'A:none');
    p.run('db.reexams.push({ id: "1", studentRoll: "R1", subjectCode: "A", sem: 1, attempt: 2, status: "Registered" })');
    assert.equal(p.run('backlogRows()[0].regState'), 'registered');
    assert.equal(p.run('attemptOptions(db.students[0], 1).join()'), '1,2');
    p.run('db.results.push(' + JSON.stringify(res('R1', 1, 'A', 2, 20, 40, null, 'Draft')) + ')');
    assert.equal(p.run('backlogRows()[0].regState'), 'progress');
    p.run('db.results.find(r => r.attempt === 2).status = "Published"');
    assert.equal(p.run('backlogRows().length'), 0, 'cleared after passing the re-exam');
});

test('year back: under 24 credits across both semesters of a year', () => {
    const p = page();
    const subjects = [1, 2, 3, 4, 5, 6].map((i) => subj('S1' + i, 'CSE', 1, 4)).concat([1, 2, 3, 4, 5, 6].map((i) => subj('S2' + i, 'CSE', 2, 4)));
    const pass = (c, sem) => res('R1', sem, c, 1, 25, 55), fail = (c, sem) => res('R1', sem, c, 1, 5, 5);
    // 12 subjects x 4 = 48 credits; fail 7 -> 20 earned
    const results = [1, 2, 3, 4, 5, 6].map((i) => (i <= 4 ? pass : fail)('S1' + i, 1)).concat([1, 2, 3, 4, 5, 6].map((i) => (i <= 1 ? pass : fail)('S2' + i, 2)));
    seed(p, { ...BASE, students: [student('R1')], subjects, results });
    const rows = p.run('yearBackRows()');
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].year, rows[0].earned, rows[0].total, rows[0].lost, rows[0].shortfall], [1, 20, 48, 28, 4]);
    // exactly 24 is safe
    p.run('db.results.find(r => r.subjectCode === "S25").internal = 25; db.results.find(r => r.subjectCode === "S25").external = 55;');
    assert.equal(p.run('yearBackRows().length'), 0, '24 credits is not a year back');
    // one published semester only: not judged
    p.run('db.results.find(r => r.subjectCode === "S25").internal = 5; db.results.find(r => r.subjectCode === "S25").external = 5; db.results.filter(r => r.sem === 2).forEach(r => r.status = "Draft")');
    assert.equal(p.run('yearBackRows().length'), 0);
    // diploma (6 semesters) is exempt
    p.run('db.results.filter(r => r.sem === 2).forEach(r => r.status = "Published"); db.students[0].course = "Diploma"');
    assert.equal(p.run('yearBackRows().length'), 0);
    assert.match(p.run('(db.students[0].course = "B.Tech", yearBackNoticeHtml(db.students[0]))'), /Year Back/);
});

test('tables: search, filter, sort and pagination over thousands of rows; subject type filter', () => {
    const p = page();
    const students = Array.from({ length: 2500 }, (_, i) => ({ ...student('R' + String(i).padStart(5, '0'), i % 2 ? 'CSE' : 'ECE'), name: 'Student ' + i, status: i % 10 === 0 ? 'Detained' : 'Active' }));
    seed(p, { ...BASE, students, subjects: [subj('T1', 'CSE', 1, 4), subj('P1', 'CSE', 1, 2, 'Practical'), subj('T2', 'ECE', 1, 4), subj('P2', 'ECE', 1, 2, 'Practical')] });
    p.run('renderTable("students"); tableSize("students", 25)');
    assert.equal(p.run('TABLES.students.filtered.length'), 2500);
    assert.equal(p.el('table-admin-students').innerHTML.split('<tr').length - 1, 25);
    p.run('tableSearch("students", "R02499")'); assert.equal(p.run('TABLES.students.filtered.length'), 1);
    p.run('tableSearch("students", ""); tableFilter("students", "status", "Detained"); tableFilter("students", "dept", "ECE")');
    assert.equal(p.run('TABLES.students.filtered.every(s => s.dept === "ECE" && s.status === "Detained")'), true);
    p.run('tableFilter("students", "status", ""); tableFilter("students", "dept", ""); tableSort("students", "name"); tableSort("students", "name")');
    assert.equal(p.run('TABLES.students.filtered[0].name'), 'Student 2499', 'descending, numbers sorted as numbers');
    p.run('tablePage("students", 9999); renderTable("students")');
    assert.equal(p.run('TABLES.students.st.page'), 100);
    assert.match(p.el('pager-students').innerHTML, /Showing <strong>2476–2500<\/strong> of <strong>2500/);

    p.run('renderTable("subjects")');
    p.run('tableFilter("subjects", "type", "Practical")');
    assert.equal(p.run('TABLES.subjects.filtered.map(s => s.code).join()'), 'P1,P2');
    p.run('tableFilter("subjects", "dept", "CSE")');
    assert.equal(p.run('TABLES.subjects.filtered.map(s => s.code).join()'), 'P1');
    p.run('tableFilter("subjects", "type", "Theory"); tableFilter("subjects", "dept", "")');
    assert.equal(p.run('TABLES.subjects.filtered.map(s => s.code).join()'), 'T1,T2');
});

test('roles in the page match the brief', () => {
    const p = page();
    const as = (role) => p.run(`currentRole = 'admin'; currentUser = { username: 'x', role: '${role}' }`);
    as('Admin');
    for (const ok of ['enterMarks', 'verifyMarks', 'manageStudents', 'manageSubjects', 'manageReexam', 'requestCorrection']) assert.equal(p.run(`can('${ok}')`), true, ok);
    for (const no of ['publishResults', 'approveCorrection', 'directCorrection', 'manageAdmins']) assert.equal(p.run(`can('${no}')`), false, no);
    as('Super Admin');
    for (const ok of ['publishResults', 'approveCorrection', 'manageAdmins', 'enterMarks']) assert.equal(p.run(`can('${ok}')`), true, ok);
});
