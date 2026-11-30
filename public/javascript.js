// Read-only copy of the server's data (filled by loadData). Nothing is stored in the browser any more.
let db = { departments: [], courses: [], students: [], subjects: [], results: [], reexams: [], corrections: [], admins: [], logs: [] };

// ===================== SERVER CONNECTION =====================
// All data lives in MySQL. The page keeps a read-only copy in `db` (loaded from the server) so the screens,
// search, sorting and pagination stay fast, and every change is sent to the server and then reloaded.
const API_BASE = '/api';
let authToken = null;
try { authToken = sessionStorage.getItem('iert_token'); } catch (err) { /* storage unavailable */ }

class ApiError extends Error {
    constructor(message, status, data) { super(message); this.status = status; this.data = data; }
}

function setAuth(token) {
    authToken = token;
    try { sessionStorage.setItem('iert_token', token); } catch (err) { }
}
function clearAuth() {
    authToken = null;
    try { sessionStorage.removeItem('iert_token'); } catch (err) { }
}

async function api(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (authToken) headers.Authorization = 'Bearer ' + authToken;
    let res;
    try {
        res = await fetch(API_BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (err) {
        throw new ApiError('Cannot reach the server. Is it running? (start it with: npm start)', 0);
    }
    let data = null;
    try { data = await res.json(); } catch (err) { /* empty body */ }
    if (!res.ok) {
        if (res.status === 401 && authToken && !path.startsWith('/auth/') && path !== '/me') handleSessionExpired();
        throw new ApiError((data && data.error) || `Request failed (${res.status})`, res.status, data);
    }
    return data;
}

const DATA_SETS = {
    admin: ['departments', 'courses', 'students', 'subjects', 'results', 'reexams', 'corrections', 'admins', 'logs'],
    student: ['departments', 'courses', 'students', 'subjects', 'results']
};

// Which lists each admin screen needs fresh from the server (other admins may have changed them)
const TAB_DATA = {
    dashboard: ['students', 'subjects', 'results', 'reexams', 'corrections'],
    students: ['students', 'courses'], departments: ['departments'], subjects: ['subjects', 'departments'],
    results: ['results', 'reexams', 'students', 'subjects'], verify: ['results', 'corrections'], reexam: ['results', 'reexams'],
    corrections: ['corrections', 'results'], yearback: ['results', 'subjects'], admins: ['admins'], logs: ['logs']
};

async function loadData(names) {
    const list = names && names.length ? names : DATA_SETS[currentRole === 'student' ? 'student' : 'admin'];
    const loaded = await Promise.all(list.map(name => api('GET', '/data/' + name)));
    list.forEach((name, i) => { db[name] = loaded[i]; });
}

// Runs one change on the server, reloads the affected lists, redraws the screens, and shows any error.
async function mutate(requestFn, reload) {
    try {
        const data = await requestFn();
        if (reload && reload.length) await loadData(reload);
        refreshAllViews();
        return { ok: true, data };
    } catch (err) {
        showToast(esc(err.message || 'Something went wrong'), 'error', 7000);
        return { ok: false, error: err };
    }
}

function emptyDb() {
    ['departments', 'courses', 'students', 'subjects', 'results', 'reexams', 'corrections', 'admins', 'logs'].forEach(n => { db[n] = []; });
}

function handleSessionExpired() {
    if (!authToken) return;
    resetLocalSession();
    showToast('Your session has ended. Please log in again.', 'error');
}

async function manualRefresh() {
    try {
        await loadData();
        refreshAllViews();
        showToast('Data refreshed', 'info', 1500);
    } catch (err) {
        showToast(esc(err.message), 'error');
    }
}

// Counts rows the server rejected inside a batch and builds one readable message
function batchProblems(errors, lineOf) {
    if (!errors || !errors.length) return '';
    const shown = errors.slice(0, 3).map(e => `${lineOf ? lineOf(e.index) : 'Row ' + (e.index + 1)}: ${e.message}`);
    return `${esc(shown.join(' | '))}${errors.length > 3 ? ` ... (+${errors.length - 3} more)` : ''}`;
}


// Application State Variables
let currentUser = null;
let currentRole = null;
let activeSearchResultRoll = null;
let chartProgressionInstance = null;
let chartComparisonInstance = null;
let activeAdminTab = 'dashboard';
let activeStudentTab = 'results';
const TOTAL_SEMESTERS = 8;

// ===================== WORKFLOW, ROLES & AUDIT FOUNDATION =====================
const PASS_MARK = 33;                 // total below this = BACK
const MIN_REASON_LENGTH = 10;         // documented reason for post-publish changes
const SPECIAL_CODES = { AB: 'Absent', WH: 'Withheld', UFM: 'Unfair Means' };
const ADMIN_TABS = ['dashboard', 'students', 'departments', 'subjects', 'results', 'verify', 'reexam', 'corrections', 'yearback', 'admins', 'logs'];

// Year Back rule: a 4-year course (8 semesters, 2 per academic year). If a student earns fewer than
// 24 credits in the two semesters of one academic year (credits of failed / absent subjects are lost),
// that year is a "Year Back". Mirrors the Academic_Rules table in the SQL file.
const YEAR_BACK_MIN_CREDITS = 24;
const YEAR_BACK_COURSE_SEMESTERS = 8;

// Admin: enters marks, verifies marks (never their own), manages students / subjects / re-exams.
// Super Admin only: publishes results, approves corrections, creates / deletes admins.
const ROLE_PERMISSIONS = {
    enterMarks:        ['Admin', 'Super Admin'],
    verifyMarks:       ['Admin', 'Super Admin'],
    manageStudents:    ['Admin', 'Super Admin'],
    manageSubjects:    ['Admin', 'Super Admin'],
    manageReexam:      ['Admin', 'Super Admin'],
    requestCorrection: ['Admin', 'Super Admin'],
    publishResults:    ['Super Admin'],
    approveCorrection: ['Super Admin'],
    directCorrection:  ['Super Admin'],
    manageAdmins:      ['Super Admin']
};

function can(perm) {
    if (currentRole !== 'admin' || !currentUser) return false;
    return (ROLE_PERMISSIONS[perm] || []).includes(currentUser.role || 'Admin');
}

function requirePerm(perm) {
    if (can(perm)) return true;
    const superOnly = (ROLE_PERMISSIONS[perm] || []).length === 1;
    showToast(superOnly ? 'Only a Super Admin can do this.' : 'You do not have permission to do this.', 'error');
    return false;
}

function applyRoleUI() {
    document.querySelectorAll('[data-perm]').forEach(el => el.classList.toggle('hidden', !can(el.dataset.perm)));
}

function headerName(a) { return `${a.fullName || a.username} (${a.role || 'Admin'})`; }
function esc(v) { return escapeHtml(v == null ? '' : v); }
function fmtDateTime(iso) { return iso ? new Date(iso).toLocaleString() : '---'; }
function fmtDate(iso) { return iso ? new Date(iso).toLocaleDateString() : '---'; }

function actor() {
    if (currentRole === 'admin' && currentUser) {
        return { username: currentUser.username, name: currentUser.fullName || currentUser.username, role: currentUser.role || 'Admin' };
    }
    return { username: 'system', name: 'System', role: 'System' };
}

// ---------- Audit trail (append-only: nothing in the UI edits or deletes a log row) ----------
function dispVal(v) { return (v === null || v === undefined || v === '') ? '—' : String(v); }

function resultKey(r) { return `${r.studentRoll}/${r.subjectCode}/A${r.attempt}`; }

// ---------- Result helpers (attempts, codes, outcomes) ----------
function resultIndex(filterFn) {
    const m = new Map();
    db.results.forEach(r => {
        if (filterFn && !filterFn(r)) return;
        const k = r.studentRoll + '|' + r.subjectCode;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(r);
    });
    m.forEach(list => list.sort((a, b) => a.attempt - b.attempt));
    return m;
}

function outcomeOf(r) {
    if (r.code === 'WH') return 'WITHHELD';
    if (r.code === 'AB' || r.code === 'UFM') return 'FAIL';
    return (Number(r.internal) + Number(r.external)) < PASS_MARK ? 'FAIL' : 'PASS';
}

function marksLabel(r) { return r.code ? r.code : String(Number(r.internal) + Number(r.external)); }

// Which attempt counts: a withheld latest attempt holds the subject; otherwise the best attempt wins
// (the original attempt is never deleted, it stays in the history).
function pickEffective(list) {
    const latest = list[list.length - 1];
    if (latest.code === 'WH') return latest;
    const rank = r => r.code ? -1 : Number(r.internal) + Number(r.external);
    return list.reduce((best, r) => rank(r) >= rank(best) ? r : best);
}

function activeRegistration(roll, subjectCode, attempt) {
    return db.reexams.find(x => x.studentRoll === roll && x.subjectCode === subjectCode &&
        Number(x.attempt) === Number(attempt) && x.status !== 'Cancelled');
}

function reexamStatus(x) {
    if (x.status === 'Cancelled') return 'Cancelled';
    const r = db.results.find(y => y.studentRoll === x.studentRoll && y.subjectCode === x.subjectCode && y.attempt === Number(x.attempt));
    if (!r) return 'Registered';
    return r.status === 'Published' ? 'Completed' : 'Marks Entered';
}

function subjectsForEntry(student, sem, attempt) {
    const subs = db.subjects.filter(s => s.dept === student.dept && Number(s.sem) === Number(sem));
    return attempt > 1 ? subs.filter(s => activeRegistration(student.roll, s.code, attempt)) : subs;
}

function attemptOptions(student, sem) {
    const set = new Set([1]);
    db.reexams.forEach(x => {
        if (x.studentRoll === student.roll && Number(x.sem) === Number(sem) && x.status !== 'Cancelled') set.add(Number(x.attempt));
    });
    return [...set].sort((a, b) => a - b);
}

function attemptLabel(a) { return a === 1 ? 'Attempt 1 (Regular)' : `Attempt ${a} (Re-exam)`; }

function statusPill(r) {
    if (!r) return '<span class="text-xs text-slate-400">Not entered</span>';
    const map = {
        Draft: 'bg-amber-100 text-amber-800',
        Verified: 'bg-blue-100 text-blue-800',
        Published: 'bg-emerald-100 text-emerald-800'
    };
    const icon = r.status === 'Published' ? '<i class="fa-solid fa-lock text-[10px] mr-1"></i>' : '';
    return `<span class="px-2 py-0.5 rounded text-xs font-semibold ${map[r.status] || 'bg-slate-100 text-slate-600'}">${icon}${esc(r.status)}</span>`;
}

function codeBadge(code) {
    if (!code) return '';
    const map = { AB: 'bg-slate-200 text-slate-700', WH: 'bg-amber-100 text-amber-800', UFM: 'bg-red-100 text-red-700' };
    return `<span title="${esc(SPECIAL_CODES[code])}" class="px-2 py-0.5 rounded text-xs font-bold ${map[code]}">${esc(code)}</span>`;
}

// Validates marks / code against a subject. Returns { ok, code, internal, external, msg }.
function validateMarkInput(sub, vals) {
    const code = vals.code || null;
    if (code) {
        if (!SPECIAL_CODES[code]) return { ok: false, msg: 'Unknown special code' };
        return { ok: true, code, internal: null, external: null };
    }
    const iv = vals.internal, ev = vals.external;
    if (iv === '' || ev === '' || iv == null || ev == null) return { ok: false, msg: 'Enter both internal and external marks, or choose AB / WH / UFM' };
    const internal = Number(iv), external = Number(ev);
    if (!Number.isInteger(internal) || !Number.isInteger(external) || internal < 0 || external < 0) return { ok: false, msg: 'Marks must be whole numbers, 0 or more' };
    if (internal > Number(sub.maxInt)) return { ok: false, msg: `Internal marks must be between 0 and ${sub.maxInt}` };
    if (external > Number(sub.maxExt)) return { ok: false, msg: `External marks must be between 0 and ${sub.maxExt}` };
    return { ok: true, code: null, internal, external };
}

// Single entry point for saving marks as a DRAFT (form, single-result modal and CSV all use it).
// ===================== TABLE ENGINE: search, filter, sort, pagination =====================
const TABLES = {};

function defineTable(name, cfg) {
    TABLES[name] = { cfg, st: { q: '', page: 1, size: 10, sortKey: cfg.defaultSort || null, sortDir: cfg.defaultDir || 'asc', filters: {} }, filtered: [] };
}

function cmpValues(a, b) {
    if (a == null) a = '';
    if (b == null) b = '';
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function renderTable(name) {
    const t = TABLES[name];
    if (!t) return;
    const body = document.getElementById(t.cfg.tbody);
    if (!body) return;
    const st = t.st;

    let rows = t.cfg.rows();
    const q = st.q.trim().toLowerCase();
    if (q) rows = rows.filter(r => t.cfg.search(r).toLowerCase().includes(q));
    Object.keys(st.filters).forEach(k => {
        const v = st.filters[k];
        if (v !== '' && v != null && t.cfg.filters && t.cfg.filters[k]) rows = rows.filter(r => t.cfg.filters[k](r, v));
    });
    if (t.cfg.onFiltered) t.cfg.onFiltered(rows);

    const getter = st.sortKey && t.cfg.sorters ? t.cfg.sorters[st.sortKey] : null;
    if (getter) {
        const dir = st.sortDir === 'desc' ? -1 : 1;
        rows = rows.slice().sort((a, b) => cmpValues(getter(a), getter(b)) * dir);
    }
    t.filtered = rows;

    const pages = Math.max(1, Math.ceil(rows.length / st.size));
    if (st.page > pages) st.page = pages;
    if (st.page < 1) st.page = 1;
    const slice = rows.slice((st.page - 1) * st.size, st.page * st.size);

    body.innerHTML = slice.length
        ? slice.map(t.cfg.row).join('')
        : `<tr><td colspan="${t.cfg.cols}" class="p-6 text-center text-slate-400">${t.cfg.empty || 'No records found.'}</td></tr>`;

    renderPager(name, rows.length, pages);
    document.querySelectorAll(`#tbl-${name} th[data-sort]`).forEach(th => {
        const ind = th.querySelector('.sort-ind');
        if (ind) ind.textContent = th.dataset.sort === st.sortKey ? (st.sortDir === 'desc' ? ' ▼' : ' ▲') : '';
    });
    if (t.cfg.after) t.cfg.after(rows);
}

function renderPager(name, total, pages) {
    const el = document.getElementById('pager-' + name);
    if (!el) return;
    const st = TABLES[name].st;
    const from = total ? (st.page - 1) * st.size + 1 : 0;
    const to = Math.min(total, st.page * st.size);
    const btn = (label, p, disabled, active) =>
        `<button ${disabled ? 'disabled' : `onclick="tablePage('${name}',${p})"`} class="px-2.5 py-1 text-xs rounded border ${active ? 'bg-primary text-white border-primary' : 'border-slate-300 text-slate-600 hover:bg-slate-100'} ${disabled ? 'opacity-40 cursor-not-allowed' : ''}">${label}</button>`;
    let nums = '', last = 0;
    for (let p = 1; p <= pages; p++) {
        if (p === 1 || p === pages || Math.abs(p - st.page) <= 2) {
            if (last && p - last > 1) nums += '<span class="px-1 text-slate-400">…</span>';
            nums += btn(p, p, false, p === st.page);
            last = p;
        }
    }
    el.innerHTML = `
        <div class="flex flex-col sm:flex-row justify-between items-center gap-2 p-3 border-t border-slate-100 text-xs text-slate-500">
            <span>Showing <strong>${from}–${to}</strong> of <strong>${total}</strong></span>
            <div class="flex items-center gap-1 flex-wrap justify-center">${btn('Prev', st.page - 1, st.page <= 1)}${nums}${btn('Next', st.page + 1, st.page >= pages)}</div>
            <label class="flex items-center gap-1">Rows
                <select onchange="tableSize('${name}', this.value)" class="border border-slate-300 rounded px-1 py-0.5">
                    ${[10, 25, 50, 100].map(n => `<option value="${n}" ${n === st.size ? 'selected' : ''}>${n}</option>`).join('')}
                </select>
            </label>
        </div>`;
}

function tableSearch(name, v) { TABLES[name].st.q = v; TABLES[name].st.page = 1; renderTable(name); }
function tableFilter(name, key, v) { TABLES[name].st.filters[key] = v; TABLES[name].st.page = 1; renderTable(name); }
function tablePage(name, p) { TABLES[name].st.page = p; renderTable(name); }
function tableSize(name, n) { TABLES[name].st.size = Number(n); TABLES[name].st.page = 1; renderTable(name); }
function tableSort(name, key) {
    const st = TABLES[name].st;
    if (st.sortKey === key) st.sortDir = st.sortDir === 'asc' ? 'desc' : 'asc';
    else { st.sortKey = key; st.sortDir = 'asc'; }
    renderTable(name);
}

// Fills the department / log filter dropdowns while keeping each selection
function populateFilterDropdowns() {
    const deptOpts = '<option value="">All Departments</option>' + db.departments.map(d => `<option value="${esc(d.code)}">${esc(d.code)}</option>`).join('');
    [['f-students-dept', 'students'], ['f-subjects-dept', 'subjects'], ['f-verify-dept', 'results'],
     ['f-backlogs-dept', 'backlogs'], ['f-reexams-dept', 'reexams'], ['f-yearback-dept', 'yearback']].forEach(([id, table]) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.innerHTML = deptOpts;
        el.value = (TABLES[table] && TABLES[table].st.filters.dept) || '';
    });
    const distinct = (fn) => [...new Set(db.logs.map(fn).filter(Boolean))].sort();
    const fill = (id, key, values, label) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.innerHTML = `<option value="">${label}</option>` + values.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
        el.value = TABLES.logs.st.filters[key] || '';
    };
    fill('f-logs-user', 'user', distinct(l => l.username || l.user), 'All Users');
    fill('f-logs-entity', 'entity', distinct(l => l.entity), 'All Entities');
}

// Helpers to save state
// ---------- Session persistence (survives page refresh) ----------
function saveSession() {
    if (!currentUser || !currentRole) return;
    const semSel = document.getElementById('st-sem-select');
    const entrySem = document.getElementById('entry-sem-select');
    try {
        sessionStorage.setItem('iert_session', JSON.stringify({
            role: currentRole,
            key: currentRole === 'admin' ? currentUser.username : currentUser.roll,
            adminTab: activeAdminTab,
            studentTab: activeStudentTab,
            studentSem: semSel ? semSel.value : null,
            entryRoll: activeSearchResultRoll,
            entrySem: entrySem ? entrySem.value : null
        }));
    } catch (err) { /* storage unavailable */ }
}

function clearSession() {
    try { sessionStorage.removeItem('iert_session'); } catch (err) { }
}

function showStudentView(student, tab, sem) {
    currentUser = student;
    currentRole = 'student';
    document.getElementById('view-login').classList.add('hidden');
    document.getElementById('view-admin').classList.add('hidden');
    document.getElementById('view-admin').classList.remove('flex');
    document.getElementById('view-student').classList.remove('hidden');
    document.getElementById('header-user-info').classList.remove('hidden');
    document.getElementById('user-display-name').innerText = student.name;
    setupStudentDashboard(tab || 'results', sem);
}

function showAdminView(admin, tab) {
    currentUser = admin;
    currentRole = 'admin';
    document.getElementById('view-login').classList.add('hidden');
    document.getElementById('view-student').classList.add('hidden');
    document.getElementById('view-admin').classList.remove('hidden');
    document.getElementById('view-admin').classList.add('flex');
    document.getElementById('header-user-info').classList.remove('hidden');
    document.getElementById('user-display-name').innerText = headerName(admin);
    applyRoleUI();
    refreshAdminStats();
    switchAdminTab(tab || 'dashboard');
}

async function restoreSession() {
    let s = null;
    try { s = JSON.parse(sessionStorage.getItem('iert_session')); } catch (err) { s = null; }
    if (!authToken || !s) { clearAuth(); return; }
    try {
        const me = await api('GET', '/me');
        currentRole = me.role;
        currentUser = me.profile;
        await loadData();
        if (me.role === 'admin') {
            const admin = db.admins.find(a => a.username === me.profile.username) || me.profile;
            showAdminView(admin, s.adminTab);
            if (s.entryRoll) {
                document.getElementById('entry-search-roll').value = s.entryRoll;
                if (s.entrySem) document.getElementById('entry-sem-select').value = s.entrySem;
                searchStudentByRoll();
            }
        } else {
            const student = db.students.find(st => st.roll === me.profile.roll) || me.profile;
            showStudentView(student, s.studentTab, s.studentSem);
        }
    } catch (err) {
        currentUser = null; currentRole = null; clearAuth(); clearSession(); emptyDb();
    }
}

// ---------- Real-time refresh of every visible view ----------
function refreshResultEntryForm() {
    if (!activeSearchResultRoll) return;
    const student = db.students.find(s => s.roll === activeSearchResultRoll);
    const infoBox = document.getElementById('search-student-info');
    if (!student) {
        activeSearchResultRoll = null;
        document.getElementById('result-entry-form-container').classList.add('hidden');
        infoBox.classList.add('hidden');
        saveSession();
        return;
    }
    infoBox.classList.remove('hidden');
    infoBox.innerHTML = `<i class="fa-solid fa-user-check text-emerald-600 mr-1"></i> Found: <strong>${esc(student.name)}</strong> (${esc(student.roll)}) | Dept: <strong>${esc(student.dept)}</strong> | Course: <strong>${esc(student.course || 'B.Tech')}</strong>`;
    loadResultEntrySubjects();
}

function refreshAllViews(opts) {
    opts = opts || {};
    if (currentRole === 'admin') {
        const fresh = db.admins.find(a => a.username === currentUser.username);
        if (!fresh) { logout(); return; }
        currentUser = fresh;
        document.getElementById('user-display-name').innerText = headerName(fresh);
        applyRoleUI();
        if (activeAdminTab === 'admins' && !can('manageAdmins')) activeAdminTab = 'dashboard';
        refreshAdminStats();
        populateFilterDropdowns();
        renderAdminTabContent(activeAdminTab);
        if (!opts.skipEntryForm) refreshResultEntryForm();
    } else if (currentRole === 'student') {
        const fresh = db.students.find(s => s.id === currentUser.id);
        if (!fresh) { logout(); return; }
        currentUser = fresh;

        document.getElementById('user-display-name').innerText = fresh.name;
        document.getElementById('st-avatar').innerText = fresh.name.charAt(0);
        document.getElementById('st-header-name').innerText = fresh.name;
        document.getElementById('st-header-roll').innerText = fresh.roll;
        document.getElementById('st-header-dept').innerText = fresh.dept;

        const semSelect = document.getElementById('st-sem-select');
        const prev = semSelect.value;
        semSelect.innerHTML = '';
        for (let i = 1; i <= fresh.sem; i++) {
            semSelect.innerHTML += `<option value="${i}">Semester ${i}</option>`;
        }
        semSelect.value = (prev && Number(prev) <= fresh.sem) ? prev : '1';

        renderStudentResult();
        if (activeStudentTab === 'analytics') renderStudentAnalytics();
    }
}

// Toast System
function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Keeps the old timestamp when marks did not change, otherwise stamps "now"
function showToast(message, type = 'info', duration = 3000) {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    const bgColors = {
        success: 'bg-emerald-600',
        error: 'bg-red-600',
        info: 'bg-primary'
    };
    const icons = { success: 'fa-circle-check', error: 'fa-circle-exclamation', info: 'fa-circle-info' };
    toast.className = `${bgColors[type] || 'bg-slate-800'} text-white px-4 py-3 rounded-lg shadow-lg text-sm flex items-start gap-2 max-w-sm transition-all duration-300`;
    toast.innerHTML = `<i class="fa-solid ${icons[type] || icons.info} mt-0.5"></i> <span>${message}</span>`;
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 300);
    }, duration);
}

// Global View & Auth Handlers
function switchLoginTab(tab) {
    const studentBtn = document.getElementById('tab-btn-student');
    const adminBtn = document.getElementById('tab-btn-admin');
    const studentForm = document.getElementById('form-student-login');
    const adminForm = document.getElementById('form-admin-login');

    if (tab === 'student') {
        studentBtn.className = "flex-1 py-3 text-center font-medium border-b-2 border-primary text-primary transition";
        adminBtn.className = "flex-1 py-3 text-center font-medium border-b-2 border-transparent text-slate-500 hover:text-slate-700 transition";
        studentForm.classList.remove('hidden');
        adminForm.classList.add('hidden');
    } else {
        adminBtn.className = "flex-1 py-3 text-center font-medium border-b-2 border-primary text-primary transition";
        studentBtn.className = "flex-1 py-3 text-center font-medium border-b-2 border-transparent text-slate-500 hover:text-slate-700 transition";
        adminForm.classList.remove('hidden');
        studentForm.classList.add('hidden');
    }
}

async function handleStudentLogin(e) {
    e.preventDefault();
    const roll = document.getElementById('login-roll').value.trim();
    const dob = document.getElementById('login-dob').value;
    try {
        const res = await api('POST', '/auth/student-login', { roll, dob });
        setAuth(res.token);
        currentRole = 'student';
        currentUser = res.student;
        await loadData();
        const me = db.students.find(s => s.roll === res.student.roll) || res.student;
        showStudentView(me, 'results');
        showToast(`Welcome back, ${esc(me.name)}!`, 'success');
    } catch (err) {
        clearAuth(); currentRole = null; currentUser = null; emptyDb();
        showToast(esc(err.message), 'error');
    }
}

async function handleAdminLogin(e) {
    e.preventDefault();
    const username = document.getElementById('login-username').value.trim();
    const password = document.getElementById('login-password').value;
    try {
        const res = await api('POST', '/auth/admin-login', { username, password });
        setAuth(res.token);
        currentRole = 'admin';
        currentUser = res.admin;
        activeSearchResultRoll = null;
        await loadData();
        const me = db.admins.find(a => a.username === res.admin.username) || res.admin;
        showAdminView(me, 'dashboard');
        showToast('Administrator logged in successfully', 'success');
    } catch (err) {
        clearAuth(); currentRole = null; currentUser = null; emptyDb();
        showToast(esc(err.message), 'error');
    }
}

// Password Recovery Handler
async function logout() {
    if (currentRole === 'admin' && authToken) {
        try { await api('POST', '/auth/logout'); } catch (err) { /* logging out anyway */ }
    }
    resetLocalSession();
    showToast('Logged out successfully');
}

// Clears everything on this page (used by logout and when the login expires)
function resetLocalSession() {
    currentUser = null;
    currentRole = null;
    activeAdminTab = 'dashboard';
    activeStudentTab = 'results';
    activeSearchResultRoll = null;
    clearSession();
    clearAuth();
    emptyDb();

    document.getElementById('view-student').classList.add('hidden');
    document.getElementById('view-admin').classList.add('hidden');
    document.getElementById('view-admin').classList.remove('flex');
    document.getElementById('header-user-info').classList.add('hidden');
    document.getElementById('view-login').classList.remove('hidden');

    document.getElementById('form-student-login').reset();
    document.getElementById('form-admin-login').reset();
}

/* =========================================================
   STUDENT MODULE & PERFORMANCE ANALYTICS
   ========================================================= */

function switchStudentSubTab(tab) {
    activeStudentTab = tab;
    saveSession();

    const active = "px-4 py-2 font-medium text-sm border-b-2 border-primary text-primary";
    const idle = "px-4 py-2 font-medium text-sm border-b-2 border-transparent text-slate-500 hover:text-slate-700";

    ['results', 'analytics', 'transcript'].forEach(name => {
        document.getElementById(`st-tab-${name}`).className = (name === tab) ? active : idle;
        document.getElementById(`st-section-${name}`).classList.toggle('hidden', name !== tab);
    });
    document.getElementById('st-result-selector-container').classList.toggle('hidden', tab !== 'results');

    if (tab === 'analytics') renderStudentAnalytics();
    if (tab === 'transcript') renderStudentTranscript();
}

function setupStudentDashboard(tab, sem) {
    document.getElementById('st-avatar').innerText = currentUser.name.charAt(0);
    document.getElementById('st-header-name').innerText = currentUser.name;
    document.getElementById('st-header-roll').innerText = currentUser.roll;
    document.getElementById('st-header-dept').innerText = currentUser.dept;

    // Populate semester dropdown options
    const semSelect = document.getElementById('st-sem-select');
    semSelect.innerHTML = '';
    for (let i = 1; i <= currentUser.sem; i++) {
        semSelect.innerHTML += `<option value="${i}">Semester ${i}</option>`;
    }

    if (sem && Number(sem) >= 1 && Number(sem) <= currentUser.sem) {
        semSelect.value = String(sem);
    }

    switchStudentSubTab(tab || 'results');
    renderStudentResult();
}

function calculateGradePoint(percentage) {
    if (percentage >= 90) return { grade: 'A+', point: 10 };
    if (percentage >= 80) return { grade: 'A', point: 9 };
    if (percentage >= 70) return { grade: 'B+', point: 8 };
    if (percentage >= 60) return { grade: 'B', point: 7 };
    if (percentage >= 50) return { grade: 'C', point: 6 };
    if (percentage >= 40) return { grade: 'D', point: 5 };
    return { grade: 'F', point: 0 };
}

// Students and analytics only ever see PUBLISHED results. Per subject the effective attempt is used;
// AB / UFM count as failed (0 marks), WH holds the subject and withholds the semester result.
function calculateSemesterMetrics(studentRoll, sem, opts) {
    opts = opts || {};
    const rows = db.results.filter(r => r.studentRoll === studentRoll && Number(r.sem) === Number(sem) &&
        (opts.includeUnpublished || r.status === 'Published'));

    const bySubject = new Map();
    rows.forEach(r => {
        if (!bySubject.has(r.subjectCode)) bySubject.set(r.subjectCode, []);
        bySubject.get(r.subjectCode).push(r);
    });

    let totalObtained = 0, totalMax = 0, totalCredits = 0, weightedPoints = 0;
    let anyFail = false, anyWithheld = false;
    const subjectsData = [];

    bySubject.forEach((list, code) => {
        list.sort((a, b) => a.attempt - b.attempt);
        const res = pickEffective(list);
        const sub = db.subjects.find(s => s.code === code) || { name: code, credits: 4, maxInt: 30, maxExt: 70 };
        const maxMarks = Number(sub.maxInt) + Number(sub.maxExt);
        const outcome = outcomeOf(res);
        let obtained = null, gradeInfo;

        if (outcome === 'WITHHELD') {
            anyWithheld = true;
            gradeInfo = { grade: 'WH', point: 0 };
        } else if (res.code) {
            obtained = 0;
            gradeInfo = { grade: res.code, point: 0 };
        } else {
            obtained = Number(res.internal) + Number(res.external);
            gradeInfo = calculateGradePoint((obtained / maxMarks) * 100);
        }

        if (outcome !== 'WITHHELD') {
            totalObtained += obtained;
            totalMax += maxMarks;
            totalCredits += Number(sub.credits);
            weightedPoints += gradeInfo.point * Number(sub.credits);
        }
        if (outcome === 'FAIL') anyFail = true;

        subjectsData.push({
            code, name: sub.name, type: sub.type || 'Theory', credits: sub.credits,
            internal: res.code ? '—' : res.internal, external: res.code ? '—' : res.external,
            total: obtained, maxMarks, grade: gradeInfo.grade, point: gradeInfo.point,
            isFailed: outcome === 'FAIL', isWithheld: outcome === 'WITHHELD', specialCode: res.code || null,
            attempt: res.attempt, attemptsCount: list.length,
            history: list.map(h => ({ attempt: h.attempt, label: marksLabel(h), outcome: outcomeOf(h), publishedAt: h.publishedAt }))
        });
    });
    subjectsData.sort((a, b) => a.code.localeCompare(b.code));

    const sgpa = totalCredits > 0 ? Number((weightedPoints / totalCredits).toFixed(2)) : 0;
    const hasData = rows.length > 0;
    const status = !hasData ? 'PENDING' : anyWithheld ? 'WITHHELD' : anyFail ? 'FAILED / BACKLOG' : 'PASSED';

    return {
        subjects: subjectsData, totalObtained, totalMax, totalCredits, sgpa,
        isPassed: hasData && !anyFail && !anyWithheld, isWithheld: anyWithheld, status, hasData,
        declaredOn: rows.reduce((latest, r) => (r.publishedAt && (!latest || r.publishedAt > latest)) ? r.publishedAt : latest, null)
    };
}

function attemptNote(sub) {
    if (!sub.attemptsCount || sub.attemptsCount < 2) return '';
    const parts = sub.history.map(h => `A${h.attempt}: ${esc(h.label)}`).join(', ');
    return `<div class="text-[10px] text-slate-500 font-normal">Attempt ${sub.attempt} counted &middot; ${parts}</div>`;
}

function renderStudentResult() {
    const selectedSem = document.getElementById('st-sem-select').value;
    saveSession();
    const metrics = calculateSemesterMetrics(currentUser.roll, selectedSem);
    document.getElementById('st-header-session').innerText = formatSession(currentUser.admissionYear);
    document.getElementById('st-header-status').innerHTML = statusBadge(currentUser.status);
    if (activeStudentTab === 'transcript') renderStudentTranscript();

    document.getElementById('card-roll').innerText = currentUser.roll;
    document.getElementById('card-name').innerText = currentUser.name;
    document.getElementById('card-father').innerText = currentUser.fatherName || '---';
    document.getElementById('card-dob').innerText = currentUser.dob || '---';
    document.getElementById('card-gender').innerText = currentUser.gender || '---';
    document.getElementById('card-course').innerText = currentUser.course || '---';
    document.getElementById('card-dept').innerText = currentUser.dept;
    document.getElementById('card-sem').innerText = `Semester ${selectedSem}`;

    const tbody = document.getElementById('card-marks-body');
    const legend = document.getElementById('card-legend');
    tbody.innerHTML = '';
    legend.innerHTML = '';

    if (!metrics.hasData) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center py-4 text-slate-400">No results published for this semester yet.</td></tr>`;
        document.getElementById('card-total-marks').innerText = `0 / 0`;
        document.getElementById('card-sgpa').innerText = `0.00`;
        document.getElementById('card-status').innerText = `Pending`;
        document.getElementById('card-status').className = `font-bold text-amber-500`;
        document.getElementById('card-date').innerText = `N/A`;
        return;
    }

    const cell = 'border border-slate-300 px-3 py-2';
    metrics.subjects.forEach(sub => {
        let backCol = '';
        if (sub.isWithheld) backCol = `<span class="inline-flex items-center gap-1 bg-amber-100 text-amber-800 text-xs px-2 py-0.5 rounded font-semibold">Withheld</span>`;
        else if (sub.isFailed) backCol = `<span class="inline-flex items-center gap-1 bg-red-100 text-red-700 text-xs px-2 py-0.5 rounded font-semibold"><i class="fa-solid fa-triangle-exclamation text-[10px]"></i> Back (${esc(sub.name)})</span>`;

        const totalCell = sub.isWithheld ? 'WH'
            : sub.specialCode ? `${sub.specialCode}` : `${sub.total} / ${sub.maxMarks}`;
        const bad = sub.isFailed || sub.isWithheld;

        tbody.innerHTML += `
            <tr>
                <td class="${cell} font-mono text-xs">${esc(sub.code)}</td>
                <td class="${cell} font-medium">${esc(sub.name)}${attemptNote(sub)}</td>
                <td class="${cell} text-center text-xs">${esc(sub.type)}</td>
                <td class="${cell} text-center">${sub.credits}</td>
                <td class="${cell} text-center">${sub.internal}</td>
                <td class="${cell} text-center">${sub.external}</td>
                <td class="${cell} text-center font-bold">${totalCell}</td>
                <td class="${cell} text-center font-bold ${bad ? 'text-red-600' : 'text-emerald-600'}">${sub.grade}</td>
                <td class="${cell} text-center">${backCol}</td>
            </tr>`;
    });

    const used = [...new Set(metrics.subjects.map(s => s.specialCode).filter(Boolean))];
    if (used.length) legend.innerHTML = used.map(c => `<strong>${c}</strong> = ${SPECIAL_CODES[c]}`).join(' &nbsp;|&nbsp; ');

    document.getElementById('card-total-marks').innerText = `${metrics.totalObtained} / ${metrics.totalMax}`;
    document.getElementById('card-sgpa').innerText = metrics.isWithheld ? '—' : metrics.sgpa.toFixed(2);
    document.getElementById('card-status').innerText = metrics.status;
    document.getElementById('card-status').className = metrics.isWithheld ? 'font-bold text-amber-600' : (metrics.isPassed ? 'font-bold text-emerald-600' : 'font-bold text-red-600');
    document.getElementById('card-date').innerText = metrics.declaredOn ? fmtDate(metrics.declaredOn) : 'N/A';
}

function renderStudentAnalytics() {
    const availableSemesters = [];
    let totalSgpaSum = 0;
    let highestSgpa = 0;
    let highestSem = 'N/A';
    const semDataList = [];

    for (let s = 1; s <= TOTAL_SEMESTERS; s++) {
        const metrics = calculateSemesterMetrics(currentUser.roll, s);
        if (metrics.hasData && !metrics.isWithheld) {
            availableSemesters.push(s);
            semDataList.push({ sem: s, metrics: metrics });
            totalSgpaSum += metrics.sgpa;

            if (metrics.sgpa > highestSgpa) {
                highestSgpa = metrics.sgpa;
                highestSem = `Semester ${s}`;
            }
        }
    }

    const cgpa = availableSemesters.length > 0 ? (totalSgpaSum / availableSemesters.length).toFixed(2) : "0.00";

    document.getElementById('analytics-cgpa').innerText = cgpa;
    document.getElementById('analytics-highest-sgpa').innerText = highestSgpa.toFixed(2);
    document.getElementById('analytics-highest-sem').innerText = highestSem !== 'N/A' ? `Achieved in ${highestSem}` : 'No records';
    document.getElementById('analytics-sems-count').innerText = availableSemesters.length;

    const compare1 = document.getElementById('compare-sem-1');
    const compare2 = document.getElementById('compare-sem-2');
    compare1.innerHTML = '';
    compare2.innerHTML = '';

    availableSemesters.forEach((s, idx) => {
        compare1.innerHTML += `<option value="${s}">Sem ${s}</option>`;
        compare2.innerHTML += `<option value="${s}" ${idx === 1 ? 'selected' : ''}>Sem ${s}</option>`;
    });

    renderSGPAProgressionChart(semDataList);
    updateSemesterComparisonChart();
}

function renderSGPAProgressionChart(semDataList) {
    const ctx = document.getElementById('chart-sgpa-progression').getContext('2d');
    
    if (chartProgressionInstance) {
        chartProgressionInstance.destroy();
    }

    const labels = semDataList.map(d => `Semester ${d.sem}`);
    const sgpaValues = semDataList.map(d => d.metrics.sgpa);

    chartProgressionInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: labels,
            datasets: [{
                label: 'Semester SGPA',
                data: sgpaValues,
                borderColor: '#1e3a8a',
                backgroundColor: 'rgba(30, 58, 138, 0.1)',
                borderWidth: 3,
                fill: true,
                tension: 0.3,
                pointBackgroundColor: '#0284c7',
                pointRadius: 6
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                y: {
                    min: 0,
                    max: 10,
                    ticks: { stepSize: 2 }
                }
            }
        }
    });
}

function updateSemesterComparisonChart() {
    const sem1 = document.getElementById('compare-sem-1').value;
    const sem2 = document.getElementById('compare-sem-2').value;

    if (!sem1 || !sem2) return;

    const metrics1 = calculateSemesterMetrics(currentUser.roll, sem1);
    const metrics2 = calculateSemesterMetrics(currentUser.roll, sem2);

    const ctx = document.getElementById('chart-sem-comparison').getContext('2d');

    if (chartComparisonInstance) {
        chartComparisonInstance.destroy();
    }

    chartComparisonInstance = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: ['SGPA', 'Total Marks %', 'Subjects Evaluated'],
            datasets: [
                {
                    label: `Semester ${sem1}`,
                    data: [
                        metrics1.sgpa,
                        metrics1.totalMax > 0 ? ((metrics1.totalObtained / metrics1.totalMax) * 100).toFixed(1) : 0,
                        metrics1.subjects.length
                    ],
                    backgroundColor: '#1e3a8a'
                },
                {
                    label: `Semester ${sem2}`,
                    data: [
                        metrics2.sgpa,
                        metrics2.totalMax > 0 ? ((metrics2.totalObtained / metrics2.totalMax) * 100).toFixed(1) : 0,
                        metrics2.subjects.length
                    ],
                    backgroundColor: '#f59e0b'
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                y: { beginAtZero: true }
            }
        }
    });
}

/* =========================================================
   ADMINISTRATOR MODULE & EDIT OPTIONS
   ========================================================= */

function switchAdminTab(tab) {
    if (tab === 'admins' && !can('manageAdmins')) {
        showToast('Only a Super Admin can manage admin accounts.', 'error');
        tab = 'dashboard';
    }
    activeAdminTab = tab;
    saveSession();
    ADMIN_TABS.forEach(t => {
        const btn = document.getElementById(`admin-nav-${t}`);
        const view = document.getElementById(`admin-tab-${t}`);
        if (btn) btn.className = "nav-btn";
        if (view) view.classList.add('hidden');
    });

    const activeBtn = document.getElementById(`admin-nav-${tab}`);
    const activeView = document.getElementById(`admin-tab-${tab}`);
    if (activeBtn) activeBtn.className = "nav-btn nav-active";
    if (activeView) activeView.classList.remove('hidden');

    applyRoleUI();
    populateFilterDropdowns();
    renderAdminTabContent(tab);
    // pick up anything other admins changed since this list was last loaded
    loadData(TAB_DATA[tab] || []).then(() => {
        if (activeAdminTab === tab && currentRole === 'admin') { populateFilterDropdowns(); renderAdminTabContent(tab); applyRoleUI(); }
    }).catch(() => { /* a failed refresh keeps the data already on screen */ });
}

function refreshAdminStats() {
    document.getElementById('stat-students').innerText = db.students.length;
    document.getElementById('stat-depts').innerText = db.departments.length;
    document.getElementById('stat-subjects').innerText = db.subjects.length;

    const declared = new Set();
    let drafts = 0, verified = 0;
    db.results.forEach(r => {
        if (r.status === 'Published') declared.add(`${r.studentRoll}_${r.sem}`);
        else if (r.status === 'Verified') verified++;
        else drafts++;
    });
    document.getElementById('stat-results').innerText = declared.size;
    document.getElementById('stat-drafts').innerText = drafts;
    document.getElementById('stat-verified').innerText = verified;
    document.getElementById('stat-corrections').innerText = db.corrections.filter(c => c.status === 'Pending').length;
    document.getElementById('stat-backlogs').innerText = backlogRows().length;
}

// Populate Admin Dashboard Analytics Filter Dropdown
function setupAdminAnalyticsDropdowns() {
    const deptSelect = document.getElementById('admin-analytics-dept');
    if (!deptSelect) return;

    const currentVal = deptSelect.value;
    deptSelect.innerHTML = `<option value="ALL">All Departments</option>`;
    db.departments.forEach(d => {
        deptSelect.innerHTML += `<option value="${d.code}">${d.name} (${d.code})</option>`;
    });
    deptSelect.value = currentVal || 'ALL';
}

// Render Admin Department-Wise & Subject-Wise Pass/Fail Analytics Table & Metrics
function renderAdminPassFailAnalytics() { renderTable('analytics'); }

function analyticsRows() {
    const deptFilter = document.getElementById('admin-analytics-dept')?.value || 'ALL';
    const semFilter = document.getElementById('admin-analytics-sem')?.value || 'ALL';
    const stats = new Map();
    resultIndex(r => r.status === 'Published').forEach(list => {
        const eff = pickEffective(list);
        if (!stats.has(eff.subjectCode)) stats.set(eff.subjectCode, { pass: 0, fail: 0, wh: 0, ab: 0, ufm: 0 });
        const c = stats.get(eff.subjectCode);
        const o = outcomeOf(eff);
        if (o === 'PASS') c.pass++; else if (o === 'FAIL') c.fail++; else c.wh++;
        if (eff.code === 'AB') c.ab++;
        if (eff.code === 'UFM') c.ufm++;
    });
    return db.subjects
        .filter(s => (deptFilter === 'ALL' || s.dept === deptFilter) && (semFilter === 'ALL' || Number(s.sem) === Number(semFilter)))
        .map(sub => {
            const c = stats.get(sub.code) || { pass: 0, fail: 0, wh: 0, ab: 0, ufm: 0 };
            const evaluated = c.pass + c.fail;
            return { sub, c, evaluated, pct: evaluated ? (c.pass * 100) / evaluated : 0 };
        });
}

// Student Management
function renderAdminStudents() { renderTable('students'); }

async function saveStudent(e) {
    e.preventDefault();
    if (!requirePerm('manageStudents')) return;
    const id = document.getElementById('student-edit-id').value;
    const roll = document.getElementById('m-st-roll').value.trim();
    const name = document.getElementById('m-st-name').value.trim();
    const fatherName = document.getElementById('m-st-father').value.trim();
    const dob = document.getElementById('m-st-dob').value;
    const gender = document.getElementById('m-st-gender').value;
    const course = document.getElementById('m-st-course').value.trim();
    const dept = document.getElementById('m-st-dept').value;
    const sem = Number(document.getElementById('m-st-sem').value);
    const admissionYear = Number(document.getElementById('m-st-session').value);
    const status = document.getElementById('m-st-status').value;

    if (db.students.some(s => s.roll.toLowerCase() === roll.toLowerCase() && s.id !== id)) {
        showToast('A student with this Roll Number already exists!', 'error');
        return;
    }

    let courseObj = db.courses.find(c => c.name.toLowerCase() === course.toLowerCase());
    const isNewCourse = !courseObj;
    if (isNewCourse) courseObj = { name: course, duration: TOTAL_SEMESTERS };

    if (sem > courseObj.duration) {
        showToast(`${esc(courseObj.name)} has only ${courseObj.duration} semesters. Choose a lower current semester.`, 'error');
        return;
    }

    const prevStudent = id ? db.students.find(s => s.id === id) : null;
    if (prevStudent && prevStudent.dept !== dept && db.results.some(r => r.studentRoll === prevStudent.roll)) {
        showToast('Cannot change the department of a student who already has results!', 'error');
        return;
    }
    if (isNewCourse && !confirm(`"${course}" is not in the course list. Add it as a new course (${TOTAL_SEMESTERS} semesters)?`)) return;

    const payload = { roll, name, fatherName, dob, gender, course: courseObj.name, courseDuration: courseObj.duration, dept, sem, admissionYear, status };
    const res = await mutate(async () => {
        if (id) {
            await api('PUT', `/students/${encodeURIComponent(id)}`, payload);
            if (activeSearchResultRoll === id && id !== roll) activeSearchResultRoll = roll;
        } else {
            await api('POST', '/students', payload);
        }
    }, ['students', 'courses', 'results', 'reexams', 'corrections', 'logs']);
    if (!res.ok) return;
    showToast(id ? 'Student updated successfully!' : 'New student added successfully!', 'success');
    closeModal('modal-add-student');
}

function editStudent(id) {
    const st = db.students.find(s => s.id === id);
    if (!st) return;

    openModal('modal-add-student'); // opens + resets first, values are filled afterwards
    document.getElementById('modal-student-title').innerText = 'Edit Student Details';
    document.getElementById('student-edit-id').value = st.id;
    document.getElementById('m-st-roll').value = st.roll;
    document.getElementById('m-st-name').value = st.name;
    document.getElementById('m-st-father').value = st.fatherName || '';
    document.getElementById('m-st-dob').value = st.dob;
    document.getElementById('m-st-gender').value = st.gender || 'Male';
    document.getElementById('m-st-course').value = st.course || 'B.Tech';
    document.getElementById('m-st-dept').value = st.dept;
    document.getElementById('m-st-sem').value = st.sem;
    populateSessionOptions(st.admissionYear);
    document.getElementById('m-st-status').value = st.status || 'Active';
}

async function deleteStudent(id) {
    if (!requirePerm('manageStudents')) return;
    const st = db.students.find(s => s.id === id);
    if (!st) return;
    if (db.results.some(r => r.studentRoll === st.roll) || db.reexams.some(x => x.studentRoll === st.roll)) {
        showToast('This student has result records, which must stay traceable. Set the status to Dropped instead of deleting.', 'error', 6000);
        return;
    }
    if (!confirm('Are you sure you want to delete this student?')) return;
    const res = await mutate(() => api('DELETE', `/students/${encodeURIComponent(id)}`), ['students', 'logs']);
    if (res.ok) showToast('Student deleted!', 'info');
}

// Department Management
function renderAdminDepartments() { renderTable('depts'); }

async function saveDepartment(e) {
    e.preventDefault();
    const id = document.getElementById('dept-edit-id').value;
    const code = document.getElementById('m-dept-code').value.trim().toUpperCase();
    const name = document.getElementById('m-dept-name').value.trim();

    if (db.departments.some(d => d.code === code && d.id !== id)) {
        showToast('A department with this code already exists!', 'error');
        return;
    }
    const res = await mutate(() => id
        ? api('PUT', `/departments/${encodeURIComponent(id)}`, { code, name })
        : api('POST', '/departments', { code, name }),
        ['departments', 'students', 'subjects', 'logs']);
    if (!res.ok) return;
    showToast(id ? 'Department updated!' : 'Department added!', 'success');
    closeModal('modal-add-dept');
}

function editDepartment(id) {
    const dept = db.departments.find(d => d.id === id);
    if (!dept) return;

    openModal('modal-add-dept'); // opens + resets first, values are filled afterwards
    document.getElementById('modal-dept-title').innerText = 'Edit Department';
    document.getElementById('dept-edit-id').value = dept.id;
    document.getElementById('m-dept-code').value = dept.code;
    document.getElementById('m-dept-name').value = dept.name;
}

async function deleteDepartment(id) {
    const dept = db.departments.find(d => d.id === id);
    if (!dept) return;
    if (db.students.some(s => s.dept === dept.code) || db.subjects.some(s => s.dept === dept.code)) {
        showToast('This department still has students or subjects. Move or remove them first.', 'error', 5000);
        return;
    }
    if (!confirm('Delete department?')) return;
    const res = await mutate(() => api('DELETE', `/departments/${encodeURIComponent(id)}`), ['departments', 'logs']);
    if (res.ok) showToast('Department removed');
}

// Subject Management
function renderAdminSubjects() { renderTable('subjects'); }

async function saveSubject(e) {
    e.preventDefault();
    if (!requirePerm('manageSubjects')) return;
    const id = document.getElementById('subject-edit-id').value;
    const code = document.getElementById('m-sub-code').value.trim().toUpperCase();
    const name = document.getElementById('m-sub-name').value.trim();
    const dept = document.getElementById('m-sub-dept').value;
    const sem = Number(document.getElementById('m-sub-sem').value);
    const credits = Number(document.getElementById('m-sub-credits').value);
    const maxInt = Number(document.getElementById('m-sub-max-int').value);
    const maxExt = Number(document.getElementById('m-sub-max-ext').value);
    const type = document.getElementById('m-sub-type').value;

    if (db.subjects.some(s => s.code === code && s.id !== id)) {
        showToast('This subject code is already used by another subject!', 'error');
        return;
    }
    const prev = id ? db.subjects.find(s => s.id === id) : null;
    if (prev) {
        const subjectResults = db.results.filter(r => r.subjectCode === prev.code);
        if (subjectResults.length && prev.dept !== dept) {
            showToast('Cannot move a subject to another department while results exist for it!', 'error');
            return;
        }
        if (subjectResults.some(r => Number(r.internal) > maxInt || Number(r.external) > maxExt)) {
            showToast('New maximum marks are lower than marks already recorded for this subject!', 'error');
            return;
        }
    }
    const payload = { code, name, dept, sem, credits, maxInt, maxExt, type };
    const res = await mutate(() => id ? api('PUT', `/subjects/${encodeURIComponent(id)}`, payload) : api('POST', '/subjects', payload),
        ['subjects', 'results', 'reexams', 'corrections', 'logs']);
    if (!res.ok) return;
    showToast(id ? 'Subject updated successfully!' : 'Subject saved successfully!', 'success');
    closeModal('modal-add-subject');
}

function editSubject(id) {
    const sub = db.subjects.find(s => s.id === id);
    if (!sub) return;

    openModal('modal-add-subject'); // opens + resets first, values are filled afterwards
    document.getElementById('modal-subject-title').innerText = 'Edit Subject';
    document.getElementById('subject-edit-id').value = sub.id;
    document.getElementById('m-sub-code').value = sub.code;
    document.getElementById('m-sub-name').value = sub.name;
    document.getElementById('m-sub-dept').value = sub.dept;
    document.getElementById('m-sub-sem').value = sub.sem;
    document.getElementById('m-sub-credits').value = sub.credits;
    document.getElementById('m-sub-max-int').value = sub.maxInt;
    document.getElementById('m-sub-max-ext').value = sub.maxExt;
    document.getElementById('m-sub-type').value = sub.type || 'Theory';
}

async function deleteSubject(id) {
    if (!requirePerm('manageSubjects')) return;
    const sub = db.subjects.find(s => s.id === id);
    if (!sub) return;
    if (db.results.some(r => r.subjectCode === sub.code) || db.reexams.some(x => x.subjectCode === sub.code)) {
        showToast('Results exist for this subject, so it cannot be deleted.', 'error', 5000);
        return;
    }
    if (!confirm('Delete subject?')) return;
    const res = await mutate(() => api('DELETE', `/subjects/${encodeURIComponent(id)}`), ['subjects', 'logs']);
    if (res.ok) showToast('Subject removed');
}

// Bulk Upload Process for Subjects CSV
function processSubjectCSVUpload() {
    if (!requirePerm('manageSubjects')) return;
    const fileInput = document.getElementById('csv-subject-file-input');
    if (!fileInput.files.length) {
        showToast('Please select a CSV file first!', 'error');
        return;
    }
    const reader = new FileReader();
    reader.onload = async function (e) {
        const lines = String(e.target.result).replace(/^\uFEFF/, '').split(/\r?\n/);
        const rows = [], lineNos = [], errors = [];
        lines.forEach((line, i) => {
            if (!line.trim()) return;
            const parts = line.split(',').map(p => p.trim());
            const lineNo = i + 1;
            if (i === 0 && parts.length >= 4 && isNaN(parts[3])) return; // header row
            if (parts.length < 7) { errors.push(`Line ${lineNo}: expected at least 7 columns`); return; }
            const [codeRaw, name, deptRaw, semRaw, creditsRaw, maxIntRaw, maxExtRaw, typeRaw] = parts;
            const code = codeRaw.toUpperCase(), dept = deptRaw.toUpperCase(), sem = Number(semRaw);
            if (!code || !name) { errors.push(`Line ${lineNo}: code and name are required`); return; }
            if (!db.departments.some(d => d.code === dept)) { errors.push(`Line ${lineNo}: unknown department ${deptRaw}`); return; }
            if (!Number.isInteger(sem) || sem < 1 || sem > TOTAL_SEMESTERS) { errors.push(`Line ${lineNo}: semester must be 1 to ${TOTAL_SEMESTERS}`); return; }
            rows.push({ code, name, dept, sem, credits: Number(creditsRaw) || 4, maxInt: Number(maxIntRaw) || 30, maxExt: Number(maxExtRaw) || 70,
                type: (typeRaw && typeRaw.toLowerCase() === 'practical') ? 'Practical' : 'Theory' });
            lineNos.push(lineNo);
        });
        if (!rows.length) {
            showToast(`No subjects were saved. ${esc(errors.slice(0, 3).join(' | '))}`, 'error', 8000);
            return;
        }
        let saved = 0;
        const res = await mutate(async () => {
            const out = await api('POST', '/subjects/bulk', { rows });
            saved = out.saved;
            out.errors.forEach(er => errors.push(`Line ${lineNos[er.index]}: ${er.message}`));
        }, ['subjects', 'logs']);
        if (!res.ok) return;
        closeModal('modal-bulk-subject-upload');
        fileInput.value = '';
        if (errors.length) showToast(`Saved ${saved} subject records. Skipped ${errors.length} row(s): ${esc(errors.slice(0, 3).join(' | '))}${errors.length > 3 ? ' ...' : ''}`, 'error', 8000);
        else showToast(`Successfully processed ${saved} subject records!`, 'success');
    };
    reader.readAsText(fileInput.files[0]);
}

// Result Entry
function searchStudentByRoll() {
    const roll = document.getElementById('entry-search-roll').value.trim();
    const infoBox = document.getElementById('search-student-info');

    if (!roll) {
        showToast('Please enter a roll number', 'error');
        return;
    }

    const student = db.students.find(s => s.roll.toLowerCase() === roll.toLowerCase());

    if (!student) {
        infoBox.classList.remove('hidden');
        infoBox.innerHTML = `<span class="text-red-600"><i class="fa-solid fa-triangle-exclamation mr-1"></i> No student found with Roll Number: ${esc(roll)}</span>`;
        document.getElementById('result-entry-form-container').classList.add('hidden');
        activeSearchResultRoll = null;
        saveSession();
        return;
    }

    if (activeSearchResultRoll !== student.roll) document.getElementById('entry-attempt-select').innerHTML = '';
    activeSearchResultRoll = student.roll;
    infoBox.classList.remove('hidden');
    infoBox.innerHTML = `<i class="fa-solid fa-user-check text-emerald-600 mr-1"></i> Found: <strong>${esc(student.name)}</strong> (${esc(student.roll)}) | Dept: <strong>${esc(student.dept)}</strong> | Course: <strong>${esc(student.course || 'B.Tech')}</strong>`;

    loadResultEntrySubjects();
}

function loadResultEntrySubjects() {
    if (!activeSearchResultRoll) return;

    const roll = activeSearchResultRoll;
    const sem = Number(document.getElementById('entry-sem-select').value);
    const container = document.getElementById('result-entry-form-container');
    const tbody = document.getElementById('entry-marks-tbody');

    const student = db.students.find(s => s.roll === roll);
    if (!student) {
        container.classList.add('hidden');
        return;
    }
    saveSession();

    const attSel = document.getElementById('entry-attempt-select');
    const attempts = attemptOptions(student, sem);
    const prev = Number(attSel.value) || 1;
    attSel.innerHTML = attempts.map(a => `<option value="${a}">${attemptLabel(a)}</option>`).join('');
    const attempt = attempts.includes(prev) ? prev : 1;
    attSel.value = String(attempt);

    const subs = subjectsForEntry(student, sem, attempt);
    tbody.innerHTML = '';

    if (subs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="p-4 text-center text-slate-400">${attempt > 1
            ? 'No re-exam registrations for this attempt.'
            : `No subjects configured for ${esc(student.dept)} - Semester ${sem}. Please add subjects first.`}</td></tr>`;
    } else {
        const inputCls = 'w-20 border border-slate-300 rounded p-1 text-sm disabled:bg-slate-100';
        subs.forEach(sub => {
            const ex = db.results.find(r => r.studentRoll === roll && r.subjectCode === sub.code && r.attempt === attempt);
            const locked = !!ex && ex.status === 'Published';
            const hasCode = !!(ex && ex.code);
            const numDis = (locked || hasCode) ? 'disabled' : '';
            const opts = ['<option value="">— (marks)</option>'].concat(Object.keys(SPECIAL_CODES).map(c =>
                `<option value="${c}" ${ex && ex.code === c ? 'selected' : ''}>${c} - ${SPECIAL_CODES[c]}</option>`)).join('');
            tbody.innerHTML += `
                <tr data-sub="${esc(sub.code)}" data-locked="${locked ? 1 : 0}" class="${locked ? 'bg-slate-50' : ''}">
                    <td class="p-2 font-mono text-xs">${esc(sub.code)}</td>
                    <td class="p-2 font-medium">${esc(sub.name)}</td>
                    <td class="p-2 text-slate-500">${sub.maxInt}</td>
                    <td class="p-2"><input type="number" data-type="internal" min="0" max="${sub.maxInt}" value="${ex && !hasCode ? ex.internal : ''}" ${numDis} class="${inputCls}"></td>
                    <td class="p-2 text-slate-500">${sub.maxExt}</td>
                    <td class="p-2"><input type="number" data-type="external" min="0" max="${sub.maxExt}" value="${ex && !hasCode ? ex.external : ''}" ${numDis} class="${inputCls}"></td>
                    <td class="p-2"><select data-type="code" onchange="entryCodeChanged(this)" ${locked ? 'disabled' : ''} class="border border-slate-300 rounded p-1 text-xs disabled:bg-slate-100">${opts}</select></td>
                    <td class="p-2">${statusPill(ex)}</td>
                    <td class="p-2">${locked ? `<button type="button" onclick="openCorrectionModal('${ex.id}')" class="act act-warn"><i class="fa-solid fa-pen"></i> ${can('directCorrection') ? 'Correct' : 'Request correction'}</button>` : ''}</td>
                </tr>`;
        });
    }
    container.classList.remove('hidden');
}

function entryCodeChanged(sel) {
    const row = sel.closest('tr');
    row.querySelectorAll('input[type=number]').forEach(i => { i.disabled = !!sel.value; if (sel.value) i.value = ''; });
}

async function saveMarksEntry(e) {
    e.preventDefault();
    if (!requirePerm('enterMarks')) return;
    if (!activeSearchResultRoll) return;
    const student = db.students.find(s => s.roll === activeSearchResultRoll);
    const attempt = Number(document.getElementById('entry-attempt-select').value) || 1;
    if (!student) return;

    const items = [], problems = [];
    document.querySelectorAll('#entry-marks-tbody tr[data-sub]').forEach(tr => {
        if (tr.dataset.locked === '1') return;
        const code = tr.dataset.sub;
        const sub = db.subjects.find(s => s.code === code && s.dept === student.dept);
        const codeVal = tr.querySelector('[data-type=code]').value;
        const iv = tr.querySelector('[data-type=internal]').value;
        const ev = tr.querySelector('[data-type=external]').value;
        if (!sub || (!codeVal && iv === '' && ev === '')) return;          // nothing entered for this subject
        const v = validateMarkInput(sub, { internal: iv, external: ev, code: codeVal });
        if (!v.ok) { problems.push(`${code}: ${v.msg}`); return; }
        const ex = db.results.find(r => r.studentRoll === student.roll && r.subjectCode === code && r.attempt === attempt);
        if (ex && dispVal(ex.internal) === dispVal(v.internal) && dispVal(ex.external) === dispVal(v.external) && dispVal(ex.code) === dispVal(v.code)) return;
        items.push({ roll: student.roll, subjectCode: code, attempt, internal: v.internal, external: v.external, code: v.code });
    });

    if (!items.length) {
        showToast(problems.length ? esc(problems.slice(0, 3).join(' | ')) : 'No changes to save.', problems.length ? 'error' : 'info', 6000);
        return;
    }
    let out = { saved: 0, errors: [] };
    const res = await mutate(async () => { out = await api('POST', '/results/draft', { items }); }, ['results', 'logs']);
    if (!res.ok) return;
    const failed = out.errors.map(er => `${items[er.index].subjectCode}: ${er.message}`).concat(problems);
    if (failed.length) showToast(`${out.saved} saved as draft. Not saved: ${esc(failed.slice(0, 3).join(' | '))}`, 'error', 8000);
    else showToast('Marks saved as DRAFT. A different admin must verify them; a Super Admin then publishes.', 'success', 5000);
}

// Bulk Upload Process for Results CSV
// CSV: RollNo, SubjectCode, Semester, Internal, External [, Attempt] [, Code]   (rows are saved as DRAFT)
// CSV: RollNo, SubjectCode, Semester, Internal, External [, Attempt] [, Code]   (rows are saved as DRAFT)
function processCSVUpload() {
    if (!requirePerm('enterMarks')) return;
    const fileInput = document.getElementById('csv-file-input');
    if (!fileInput.files.length) {
        showToast('Please select a CSV file first!', 'error');
        return;
    }
    const reader = new FileReader();
    reader.onload = async function (e) {
        const lines = String(e.target.result).replace(/^\uFEFF/, '').split(/\r?\n/);
        const items = [], lineNos = [], errors = [];

        lines.forEach((line, i) => {
            if (!line.trim()) return;
            const parts = line.split(',').map(p => p.trim());
            const lineNo = i + 1;
            if (i === 0 && parts.length >= 3 && isNaN(parts[2])) return; // header row
            if (parts.length < 5) { errors.push(`Line ${lineNo}: expected at least 5 columns`); return; }

            const [rollRaw, subRaw, semRaw, intRaw, extRaw, attRaw, codeRaw] = parts;
            const student = db.students.find(s => s.roll.toLowerCase() === rollRaw.toLowerCase());
            if (!student) { errors.push(`Line ${lineNo}: unknown roll number ${rollRaw}`); return; }
            const subject = db.subjects.find(s => s.code.toUpperCase() === subRaw.toUpperCase());
            if (!subject) { errors.push(`Line ${lineNo}: unknown subject code ${subRaw}`); return; }
            if (semRaw === '' || Number(semRaw) !== Number(subject.sem)) {
                errors.push(`Line ${lineNo}: semester ${semRaw} does not match ${subject.code} (Semester ${subject.sem})`);
                return;
            }
            const attempt = attRaw ? Number(attRaw) : 1;
            if (!Number.isInteger(attempt) || attempt < 1) { errors.push(`Line ${lineNo}: attempt must be 1 or more`); return; }

            let code = (codeRaw || '').toUpperCase();
            if (!code && SPECIAL_CODES[intRaw.toUpperCase()]) code = intRaw.toUpperCase();   // "AB" typed in the marks columns
            if (code && !SPECIAL_CODES[code]) { errors.push(`Line ${lineNo}: unknown code ${code} (use AB, WH or UFM)`); return; }

            const v = validateMarkInput(subject, { internal: intRaw, external: extRaw, code });
            if (!v.ok) { errors.push(`Line ${lineNo}: ${v.msg}`); return; }
            items.push({ roll: student.roll, subjectCode: subject.code, attempt, internal: v.internal, external: v.external, code: v.code });
            lineNos.push(lineNo);
        });

        if (!items.length) {
            showToast(`No rows were saved. ${esc(errors.slice(0, 3).join(' | '))}${errors.length > 3 ? ' ...' : ''}`, 'error', 8000);
            return;
        }
        let saved = 0;
        const res = await mutate(async () => {
            for (let start = 0; start < items.length; start += 1000) {        // send in chunks of 1000
                const out = await api('POST', '/results/draft', { items: items.slice(start, start + 1000) });
                saved += out.saved;
                out.errors.forEach(er => errors.push(`Line ${lineNos[start + er.index]}: ${er.message}`));
            }
        }, ['results', 'logs']);
        if (!res.ok) return;
        closeModal('modal-bulk-upload');
        fileInput.value = '';
        if (errors.length) showToast(`Saved ${saved} draft records. Skipped ${errors.length} row(s): ${esc(errors.slice(0, 3).join(' | '))}${errors.length > 3 ? ' ...' : ''}`, 'error', 8000);
        else showToast(`Saved ${saved} draft records. They now need verification.`, 'success');
    };
    reader.readAsText(fileInput.files[0]);
}

// Admin Users Management
function renderAdminUsers() { renderTable('users'); }

async function saveAdminUser(e) {
    e.preventDefault();
    if (!requirePerm('manageAdmins')) return;
    const username = document.getElementById('m-admin-username').value.trim();
    const fullName = document.getElementById('m-admin-fullname').value.trim();
    const email = document.getElementById('m-admin-email').value.trim();
    const password = document.getElementById('m-admin-password').value;
    if (db.admins.some(a => a.username.toLowerCase() === username.toLowerCase())) {
        showToast('Username already exists!', 'error');
        return;
    }
    const res = await mutate(() => api('POST', '/admins', { username, fullName, email, password }), ['admins', 'logs']);
    if (!res.ok) return;
    showToast('New Administrator account created!', 'success');
    closeModal('modal-add-admin');
}

function canDeleteAdmin(admin) {
    if (!can('manageAdmins')) return false;
    if (currentUser && admin.username === currentUser.username) return false;   // never delete yourself
    if (db.admins.length <= 1) return false;
    const isLastSuperAdmin = admin.role === 'Super Admin' &&
        db.admins.filter(a => a.role === 'Super Admin').length <= 1;
    return !isLastSuperAdmin;
}

async function deleteAdminUser(username) {
    if (!requirePerm('manageAdmins')) return;
    const admin = db.admins.find(a => a.username === username);
    if (!admin || !canDeleteAdmin(admin)) {
        showToast('This admin account cannot be deleted (last Super Admin or your own account).', 'error');
        return;
    }
    if (!confirm('Are you sure you want to remove this administrator account?')) return;
    const res = await mutate(() => api('DELETE', `/admins/${encodeURIComponent(username)}`), ['admins', 'logs']);
    if (res.ok) showToast('Admin account removed');
}

// Admin Audit Logs Display
function renderAdminLogs() { renderTable('logs'); }

function logTime(l) { return l.ts ? Date.parse(l.ts) : (Date.parse(l.timestamp) || 0); }
function logTimeText(l) { return l.ts ? new Date(l.ts).toLocaleString() : (l.timestamp || '---'); }

function csvCell(v) { return `"${String(v == null ? '' : v).replace(/"/g, '""')}"`; }

function exportAuditCsv() {
    const rows = TABLES.logs.filtered;
    const head = ['Time', 'User', 'Role', 'Action', 'Entity', 'Key', 'Field', 'Old Value', 'New Value', 'Reason'];
    const body = rows.map(l => [logTimeText(l), l.username || l.user, l.role, l.action, l.entity, l.key, l.field, l.oldValue, l.newValue, l.reason].map(csvCell).join(','));
    const blob = new Blob([[head.map(csvCell).join(',')].concat(body).join('\r\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `audit_log_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
}

// Add a single student result (one subject at a time)
function getSingleResultStudent() {
    const roll = document.getElementById('m-sr-roll').value.trim().toLowerCase();
    return roll ? db.students.find(s => s.roll.toLowerCase() === roll) : null;
}

function loadSingleResultSubjects() {
    const info = document.getElementById('m-sr-info');
    const subSelect = document.getElementById('m-sr-subject');
    const attSel = document.getElementById('m-sr-attempt');
    const sem = Number(document.getElementById('m-sr-sem').value);
    const student = getSingleResultStudent();

    subSelect.innerHTML = '';
    if (!document.getElementById('m-sr-roll').value.trim()) {
        info.innerHTML = '';
        attSel.innerHTML = `<option value="1">${attemptLabel(1)}</option>`;
        updateSingleResultMarks();
        return;
    }
    if (!student) {
        info.innerHTML = `<span class="text-red-600">No student found with this Roll Number</span>`;
        attSel.innerHTML = `<option value="1">${attemptLabel(1)}</option>`;
        updateSingleResultMarks();
        return;
    }

    info.innerHTML = `<span class="text-emerald-700">${esc(student.name)} | Dept: ${esc(student.dept)}</span>`;
    const attempts = attemptOptions(student, sem);
    const prev = Number(attSel.value) || 1;
    attSel.innerHTML = attempts.map(a => `<option value="${a}">${attemptLabel(a)}</option>`).join('');
    attSel.value = String(attempts.includes(prev) ? prev : 1);

    const subs = subjectsForEntry(student, sem, Number(attSel.value));
    subSelect.innerHTML = subs.length === 0
        ? `<option value="">No subjects for ${esc(student.dept)} - Sem ${sem}</option>`
        : subs.map(s => `<option value="${esc(s.code)}">${esc(s.code)} - ${esc(s.name)}</option>`).join('');
    updateSingleResultMarks();
}

function updateSingleResultMarks() {
    const student = getSingleResultStudent();
    const code = document.getElementById('m-sr-subject').value;
    const sem = Number(document.getElementById('m-sr-sem').value);
    const attempt = Number(document.getElementById('m-sr-attempt').value) || 1;
    const intInput = document.getElementById('m-sr-internal');
    const extInput = document.getElementById('m-sr-external');
    const codeSel = document.getElementById('m-sr-code');
    const note = document.getElementById('m-sr-note');
    const submit = document.getElementById('m-sr-submit');
    const sub = student ? db.subjects.find(s => s.code === code && s.dept === student.dept) : null;

    if (!sub) {
        intInput.value = ''; extInput.value = ''; codeSel.value = '';
        intInput.removeAttribute('max'); extInput.removeAttribute('max');
        document.getElementById('m-sr-max-int').innerText = '';
        document.getElementById('m-sr-max-ext').innerText = '';
        note.innerHTML = '';
        [intInput, extInput, codeSel, submit].forEach(el => el.disabled = false);
        return;
    }

    intInput.max = sub.maxInt;
    extInput.max = sub.maxExt;
    document.getElementById('m-sr-max-int').innerText = `(max ${sub.maxInt})`;
    document.getElementById('m-sr-max-ext').innerText = `(max ${sub.maxExt})`;

    const existing = db.results.find(r => r.studentRoll === student.roll && Number(r.sem) === sem && r.subjectCode === code && r.attempt === attempt);
    codeSel.value = existing && existing.code ? existing.code : '';
    intInput.value = existing && !existing.code ? existing.internal : '';
    extInput.value = existing && !existing.code ? existing.external : '';

    const locked = !!existing && existing.status === 'Published';
    note.innerHTML = existing ? `Current status: ${statusPill(existing)}${locked ? ' &mdash; locked. Use a correction request (Verify &amp; Publish tab).' : ''}` : '';
    [intInput, extInput, codeSel, submit].forEach(el => el.disabled = locked);
    if (!locked) singleCodeChanged();
}

function singleCodeChanged() {
    const hasCode = !!document.getElementById('m-sr-code').value;
    ['m-sr-internal', 'm-sr-external'].forEach(id => {
        const el = document.getElementById(id);
        el.disabled = hasCode;
        if (hasCode) el.value = '';
    });
}

async function saveSingleResult(e) {
    e.preventDefault();
    if (!requirePerm('enterMarks')) return;
    const student = getSingleResultStudent();
    const subjectCode = document.getElementById('m-sr-subject').value;
    const attempt = Number(document.getElementById('m-sr-attempt').value) || 1;

    if (!student) { showToast('No student found with this Roll Number!', 'error'); return; }
    const sub = db.subjects.find(s => s.code === subjectCode && s.dept === student.dept);
    if (!sub) { showToast('Please select a valid subject!', 'error'); return; }

    const v = validateMarkInput(sub, {
        internal: document.getElementById('m-sr-internal').value,
        external: document.getElementById('m-sr-external').value,
        code: document.getElementById('m-sr-code').value
    });
    if (!v.ok) { showToast(esc(v.msg), 'error', 5000); return; }

    let out = { saved: 0, errors: [] };
    const res = await mutate(async () => {
        out = await api('POST', '/results/draft', { items: [{ roll: student.roll, subjectCode, attempt, internal: v.internal, external: v.external, code: v.code }] });
    }, ['results', 'logs']);
    if (!res.ok) return;
    if (out.errors.length) { showToast(esc(out.errors[0].message), 'error', 6000); return; }
    showToast('Saved as DRAFT. A different admin must verify it.', 'success');
    closeModal('modal-single-result');
}

// Modal Utility Handlers
function populateDeptDropdowns() {
    const stDeptSelect = document.getElementById('m-st-dept');
    const subDeptSelect = document.getElementById('m-sub-dept');

    const options = db.departments.map(d => `<option value="${d.code}">${d.name} (${d.code})</option>`).join('');

    if (stDeptSelect) stDeptSelect.innerHTML = options;
    if (subDeptSelect) subDeptSelect.innerHTML = options;
}

function populateCourseOptions() {
    const list = document.getElementById('course-options');
    if (list) list.innerHTML = db.courses.map(c => `<option value="${escapeHtml(c.name)}"></option>`).join('');
}

function openModal(id) {
    const needs = { 'modal-add-admin': 'manageAdmins', 'modal-add-student': 'manageStudents', 'modal-add-subject': 'manageSubjects',
        'modal-single-result': 'enterMarks', 'modal-bulk-upload': 'enterMarks', 'modal-bulk-subject-upload': 'manageSubjects' };
    if (needs[id] && currentRole === 'admin' && !requirePerm(needs[id])) return;
    if (id === 'modal-correction') document.getElementById('form-correction').reset();
    if (id === 'modal-reason') document.getElementById('form-reason').reset();
    if (id === 'modal-add-student' || id === 'modal-add-subject') {
        populateDeptDropdowns();
    }
    if (id === 'modal-add-student') {
        populateCourseOptions();
        document.getElementById('form-student').reset();
        document.getElementById('student-edit-id').value = '';
        document.getElementById('modal-student-title').innerText = 'Add New Student';
        populateSessionOptions();
    }
    if (id === 'modal-add-subject') {
        document.getElementById('form-subject').reset();
        document.getElementById('subject-edit-id').value = '';
        document.getElementById('modal-subject-title').innerText = 'Add Subject';
    }
    if (id === 'modal-add-dept') {
        document.getElementById('form-dept').reset();
        document.getElementById('dept-edit-id').value = '';
        document.getElementById('modal-dept-title').innerText = 'Add Department';
    }
    if (id === 'modal-single-result') {
        document.getElementById('form-single-result').reset();
        if (activeSearchResultRoll) document.getElementById('m-sr-roll').value = activeSearchResultRoll;
        const entrySem = document.getElementById('entry-sem-select');
        if (entrySem) document.getElementById('m-sr-sem').value = entrySem.value;
        loadSingleResultSubjects();
    }
    if (id === 'modal-add-admin') {
        document.getElementById('form-admin-user').reset();
    }
    document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
}

// Initial Booting setup
window.onload = function () {
    restoreSession();
};


// ================= ADMISSION SESSION, STUDENT STATUS & TRANSCRIPT =================

// 2023 -> "2023-24"
function formatSession(year) {
    return year ? `${year}-${String(Number(year) + 1).slice(-2)}` : '---';
}

function statusBadge(status) {
    const colors = {
        Active: 'bg-emerald-100 text-emerald-700',
        Graduated: 'bg-blue-100 text-blue-700',
        Detained: 'bg-amber-100 text-amber-700',
        Dropped: 'bg-red-100 text-red-700'
    };
    return `<span class="px-2 py-0.5 rounded text-xs font-semibold ${colors[status] || 'bg-slate-100 text-slate-600'}">${status || '---'}</span>`;
}

// Fills the Admission Session dropdown; the current academic year is selected by default
function populateSessionOptions(selectedYear) {
    const select = document.getElementById('m-st-session');
    const now = new Date();
    const currentSession = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
    const oldest = Math.min(currentSession - 12, selectedYear || currentSession);
    let html = '';
    for (let y = currentSession + 1; y >= oldest; y--) {
        html += `<option value="${y}">${formatSession(y)}</option>`;
    }
    select.innerHTML = html;
    select.value = String(selectedYear || currentSession);
}

// Students saved before these two fields existed get sensible values
// Collects everything the transcript needs for one student
function buildTranscript(student) {
    const course = db.courses.find(c => c.name === student.course);
    const duration = course ? course.duration : TOTAL_SEMESTERS;
    const t = {
        duration, semesters: [], evaluated: 0, sgpaSum: 0, withheld: 0,
        totalCredits: 0, creditsEarned: 0, totalObtained: 0, totalMax: 0, backlogs: 0
    };

    for (let sem = 1; sem <= duration; sem++) {
        const metrics = calculateSemesterMetrics(student.roll, sem);
        t.semesters.push({ sem, metrics });
        if (!metrics.hasData) continue;
        if (metrics.isWithheld) t.withheld++;

        t.evaluated++;
        if (!metrics.isWithheld) t.sgpaSum += metrics.sgpa;
        t.totalCredits += metrics.totalCredits;
        t.totalObtained += metrics.totalObtained;
        t.totalMax += metrics.totalMax;
        metrics.subjects.forEach(sub => {
            if (sub.isFailed) t.backlogs++;
            else if (!sub.isWithheld) t.creditsEarned += Number(sub.credits);
        });
    }

    const counted = t.evaluated - t.withheld;
    t.cgpa = counted ? t.sgpaSum / counted : 0;
    t.percentage = t.totalMax ? (t.totalObtained * 100) / t.totalMax : 0;
    t.overall = t.evaluated === 0 ? 'NO RESULTS' : t.withheld ? 'RESULT WITHHELD' : (t.backlogs === 0 ? 'PASSED' : 'BACKLOG');
    return t;
}

// Draws the full transcript: consolidated summary first, then every semester
function renderStudentTranscript() {
    const st = currentUser;
    const t = buildTranscript(st);
    const cell = 'border border-slate-300 px-3 py-2';
    const head = 'border border-slate-300 px-3 py-2 text-center';

    const detailRows = [
        ['Roll Number', st.roll], ['Student Name', st.name],
        ["Father's Name", st.fatherName || '---'], ['Date of Birth', st.dob || '---'],
        ['Course', st.course || '---'], ['Department', st.dept],
        ['Admission Session', formatSession(st.admissionYear)], ['Status', st.status || 'Active']
    ].map(([label, value]) => `
        <div class="flex gap-2"><span class="text-slate-500 w-36 shrink-0">${label}:</span><strong>${escapeHtml(value)}</strong></div>
    `).join('');

    const summaryRows = t.semesters.filter(x => x.metrics.hasData).map(({ sem, metrics: m }) => `
        <tr>
            <td class="${cell}">Semester ${sem}</td>
            <td class="${cell} text-center">${m.totalCredits}</td>
            <td class="${cell} text-center">${m.totalObtained} / ${m.totalMax}</td>
            <td class="${cell} text-center">${m.totalMax ? (m.totalObtained * 100 / m.totalMax).toFixed(2) + '%' : '—'}</td>
            <td class="${cell} text-center font-semibold">${m.isWithheld ? '—' : m.sgpa.toFixed(2)}</td>
            <td class="${cell} text-center">${shortStatus(m)}</td>
        </tr>`).join('') || `<tr><td colspan="6" class="${cell} text-center text-slate-500">No results declared yet</td></tr>`;

    const semesterBlocks = t.semesters.map(({ sem, metrics: m }) => {
        if (!m.hasData) {
            const note = sem > st.sem ? 'Not yet reached' : 'Result not declared yet';
            return `
                <div class="mb-4">
                    <div class="bg-slate-100 border border-slate-300 px-3 py-2 font-semibold text-sm">Semester ${sem}</div>
                    <div class="border border-t-0 border-slate-300 px-3 py-2 text-xs text-slate-500">${note}</div>
                </div>`;
        }
        const rows = m.subjects.map(sub => `
            <tr class="${sub.isFailed ? 'bg-red-50 text-red-700' : ''}">
                <td class="${cell} font-mono">${escapeHtml(sub.code)}</td>
                <td class="${cell}">${escapeHtml(sub.name)}${attemptNote(sub)}</td>
                <td class="${cell} text-center">${sub.type}</td>
                <td class="${cell} text-center">${sub.credits}</td>
                <td class="${cell} text-center">${sub.internal}</td>
                <td class="${cell} text-center">${sub.external}</td>
                <td class="${cell} text-center font-semibold">${sub.isWithheld ? 'WH' : (sub.specialCode ? sub.specialCode : sub.total + ' / ' + sub.maxMarks)}</td>
                <td class="${cell} text-center font-bold">${sub.grade}</td>
                <td class="${cell} text-center">${sub.isWithheld ? 'WITHHELD' : (sub.isFailed ? 'BACK' : 'PASS')}</td>
            </tr>`).join('');
        return `
            <div class="mb-6">
                <div class="bg-slate-100 border border-slate-300 px-3 py-2 flex flex-wrap justify-between gap-2 text-sm">
                    <span class="font-semibold">Semester ${sem}</span>
                    <span>SGPA: <strong>${m.isWithheld ? '—' : m.sgpa.toFixed(2)}</strong> | Credits: <strong>${m.totalCredits}</strong> | Result: <strong>${shortStatus(m)}</strong></span>
                </div>
                <div class="overflow-x-auto">
                    <table class="w-full border-collapse text-xs">
                        <thead>
                            <tr class="bg-slate-50">
                                <th class="${head}">Code</th><th class="${head}">Subject</th><th class="${head}">Type</th>
                                <th class="${head}">Credits</th><th class="${head}">Internal</th><th class="${head}">External</th>
                                <th class="${head}">Total</th><th class="${head}">Grade</th><th class="${head}">Result</th>
                            </tr>
                        </thead>
                        <tbody>${rows}</tbody>
                    </table>
                </div>
            </div>`;
    }).join('');

    document.getElementById('transcript-content').innerHTML = `
        <div class="text-center pb-6 border-b border-slate-200 mb-6">
            <h2 class="text-2xl font-bold text-slate-900 uppercase tracking-wide">Institute of Engineering and Rural Technology</h2>
            <p class="text-sm text-slate-600">Prayagraj, Uttar Pradesh - 211002</p>
            <h3 class="text-lg font-semibold text-primary mt-2 uppercase tracking-wider underline">Academic Transcript</h3>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-y-1 gap-x-8 text-sm mb-6">${detailRows}</div>

        <h4 class="font-bold text-sm uppercase mb-2">Consolidated Summary</h4>
        <div class="overflow-x-auto mb-4">
            <table class="w-full border-collapse text-sm">
                <thead>
                    <tr class="bg-slate-50">
                        <th class="${head}">Semester</th><th class="${head}">Credits</th><th class="${head}">Marks</th>
                        <th class="${head}">Percentage</th><th class="${head}">SGPA</th><th class="${head}">Result</th>
                    </tr>
                </thead>
                <tbody>${summaryRows}</tbody>
            </table>
        </div>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm mb-8">
            <div class="border border-slate-300 p-3"><div class="text-xs text-slate-500 uppercase">CGPA</div><div class="text-xl font-bold text-primary">${t.cgpa.toFixed(2)}</div></div>
            <div class="border border-slate-300 p-3"><div class="text-xs text-slate-500 uppercase">Overall Percentage</div><div class="text-xl font-bold">${t.percentage.toFixed(2)}%</div></div>
            <div class="border border-slate-300 p-3"><div class="text-xs text-slate-500 uppercase">Credits Earned</div><div class="text-xl font-bold">${t.creditsEarned} / ${t.totalCredits}</div></div>
            <div class="border border-slate-300 p-3"><div class="text-xs text-slate-500 uppercase">Backlogs</div><div class="text-xl font-bold">${t.backlogs}</div></div>
            <div class="border border-slate-300 p-3 col-span-2 md:col-span-4"><span class="text-xs text-slate-500 uppercase">Final Result: </span><strong>${t.overall}</strong>
                <span class="text-xs text-slate-500 ml-3">(${t.evaluated} of ${t.duration} semesters declared)</span></div>
        </div>

        <h4 class="font-bold text-sm uppercase mb-2">Semester-wise Details</h4>
        ${semesterBlocks}
        ${yearBackNoticeHtml(currentUser)}
        ${transcriptHistoryHtml(t)}

        <div class="mt-10 pt-6 flex justify-between items-end text-xs text-slate-500">
            <span>Generated on ${new Date().toLocaleDateString()}</span>
            <div class="text-center">
                <div class="w-40 border-b border-slate-400 mb-1"></div>
                <p>Controller of Examinations</p>
            </div>
        </div>`;
}

function renderAdminTabContent(tab) {
    if (tab === 'dashboard') { refreshAdminStats(); setupAdminAnalyticsDropdowns(); renderAdminPassFailAnalytics(); }
    if (tab === 'students') renderAdminStudents();
    if (tab === 'departments') renderAdminDepartments();
    if (tab === 'subjects') renderAdminSubjects();
    if (tab === 'verify') renderVerifyTab();
    if (tab === 'reexam') renderReexamTab();
    if (tab === 'corrections') renderTable('corrections');
    if (tab === 'yearback') renderTable('yearback');
    if (tab === 'admins') renderAdminUsers();
    if (tab === 'logs') renderAdminLogs();
}

// ===================== YEAR BACK =====================
// Credits per academic year from PUBLISHED results (effective attempt). A year is judged only when both of
// its semesters are declared and nothing is withheld. A failed / absent / unfair-means subject earns 0 credits;
// clearing it later in a re-exam gives the credits back.
function yearBackRows(onlyRoll) {
    const stMap = new Map(db.students.map(s => [s.roll, s]));
    const subMap = new Map(db.subjects.map(s => [s.code, s]));
    const durations = new Map(db.courses.map(c => [c.name, c.duration]));
    const buckets = new Map();
    resultIndex(r => r.status === 'Published' && (!onlyRoll || r.studentRoll === onlyRoll)).forEach(list => {
        const eff = pickEffective(list);
        const st = stMap.get(eff.studentRoll), sub = subMap.get(eff.subjectCode);
        if (!st || !sub) return;
        if ((durations.get(st.course || 'B.Tech') || TOTAL_SEMESTERS) !== YEAR_BACK_COURSE_SEMESTERS) return;
        const year = Math.ceil(Number(eff.sem) / 2);
        const key = st.roll + '|' + year;
        if (!buckets.has(key)) buckets.set(key, { st, year, sems: new Set(), total: 0, earned: 0, failedCodes: [], withheld: 0 });
        const b = buckets.get(key);
        b.sems.add(Number(eff.sem));
        const o = outcomeOf(eff);
        if (o === 'WITHHELD') { b.withheld++; return; }
        b.total += Number(sub.credits);
        if (o === 'PASS') b.earned += Number(sub.credits); else b.failedCodes.push(sub.code);
    });
    const out = [];
    buckets.forEach(b => {
        if (b.sems.size < 2 || b.withheld > 0 || b.earned >= YEAR_BACK_MIN_CREDITS) return;
        out.push({ st: b.st, year: b.year, sems: [...b.sems].sort((a, c) => a - c), total: b.total, earned: b.earned,
            lost: b.total - b.earned, shortfall: YEAR_BACK_MIN_CREDITS - b.earned, failedCodes: b.failedCodes.sort() });
    });
    return out;
}

function yearBackNoticeHtml(student) {
    const rows = yearBackRows(student.roll);
    if (!rows.length) return '';
    return `<div class="mb-6 border border-red-300 bg-red-50 text-red-800 rounded p-4 text-sm">
        <strong><i class="fa-solid fa-triangle-exclamation"></i> Year Back</strong><br>
        ${rows.map(r => `Year ${r.year} (Semesters ${r.sems.join(' &amp; ')}): ${r.earned} credits earned, minimum ${YEAR_BACK_MIN_CREDITS} required. ${r.lost} credits lost in ${r.failedCodes.map(esc).join(', ')}.`).join('<br>')}
    </div>`;
}

function shortStatus(m) { return m.status === 'FAILED / BACKLOG' ? 'BACKLOG' : m.status; }

// Every attempt for subjects that were failed or re-appeared (original attempt always kept)
function transcriptHistoryHtml(t) {
    const cell = 'border border-slate-300 px-3 py-2';
    const label = o => o === 'PASS' ? 'Pass' : o === 'FAIL' ? 'Fail' : 'Withheld';
    const rows = [];
    t.semesters.forEach(({ sem, metrics }) => metrics.subjects.forEach(sub => {
        if (sub.attemptsCount < 2 && !sub.isFailed) return;
        const attempts = sub.history.map(h => `A${h.attempt}: <strong>${esc(h.label)}</strong> (${label(h.outcome)})`).join(' &rarr; ');
        rows.push(`<tr class="${sub.isFailed ? 'text-red-700' : ''}">
            <td class="${cell}">Sem ${sem}</td><td class="${cell} font-mono">${esc(sub.code)}</td><td class="${cell}">${esc(sub.name)}</td>
            <td class="${cell}">${attempts}</td><td class="${cell} text-center">Attempt ${sub.attempt}</td>
            <td class="${cell} text-center">${sub.isWithheld ? 'WITHHELD' : (sub.isFailed ? 'BACKLOG' : 'CLEARED')}</td></tr>`);
    }));
    if (!rows.length) return '';
    const head = 'border border-slate-300 px-3 py-2 text-center';
    return `<h4 class="font-bold text-sm uppercase mb-2">Backlog &amp; Re-exam Attempt History</h4>
        <div class="overflow-x-auto mb-6"><table class="w-full border-collapse text-xs">
            <thead><tr class="bg-slate-50"><th class="${head}">Semester</th><th class="${head}">Code</th><th class="${head}">Subject</th><th class="${head}">Attempts</th><th class="${head}">Counted</th><th class="${head}">Status</th></tr></thead>
            <tbody>${rows.join('')}</tbody></table></div>`;
}

// ===================== MIGRATIONS (older saved data -> attempt / workflow model) =====================
// ===================== RESULT ENTRY TABLE: Verify & Publish =====================
let selectedResultIds = new Set();

function renderVerifyTab() {
    selectedResultIds = new Set([...selectedResultIds].filter(id => db.results.some(r => r.id === id && r.status !== 'Published')));
    renderTable('results');
}

function verifyRows() {
    const stMap = new Map(db.students.map(s => [s.roll, s]));
    const subMap = new Map(db.subjects.map(s => [s.code, s]));
    return db.results.map(r => ({
        r,
        st: stMap.get(r.studentRoll) || { name: '(deleted)', dept: '' },
        sub: subMap.get(r.subjectCode) || { name: r.subjectCode, dept: '' }
    }));
}

function updateSelectionUI() {
    const el = document.getElementById('sel-count');
    if (el) el.innerText = selectedResultIds.size;
    const all = document.getElementById('chk-all-results');
    if (all) {
        const sel = TABLES.results.filtered.filter(x => x.r.status !== 'Published');
        all.checked = sel.length > 0 && sel.every(x => selectedResultIds.has(x.r.id));
    }
}

function toggleResultSel(id, on) { if (on) selectedResultIds.add(id); else selectedResultIds.delete(id); updateSelectionUI(); }

function toggleAllResults(on) {
    TABLES.results.filtered.forEach(x => { if (x.r.status !== 'Published') { if (on) selectedResultIds.add(x.r.id); else selectedResultIds.delete(x.r.id); } });
    renderTable('results');
}

function verifySelected() { verifyResults([...selectedResultIds]); }
function publishSelected() { publishResults([...selectedResultIds]); }

// A mark can never be verified by the person who entered it.
async function verifyResults(ids) {
    if (!requirePerm('verifyMarks')) return;
    if (!ids.length) { showToast('Select at least one Draft row first.', 'info'); return; }
    let out = { verified: 0, own: 0, errors: [] };
    const res = await mutate(async () => { out = await api('POST', '/results/verify', { ids }); }, ['results', 'logs']);
    if (!res.ok) return;
    if (out.verified) selectedResultIds.clear();
    if (out.own) showToast(`${out.own} mark(s) skipped: you entered them, so a different admin must verify.`, 'error', 6000);
    if (out.errors.length) showToast(esc(out.errors.slice(0, 2).map(x => x.message).join(' | ')), 'error', 6000);
    if (out.verified) showToast(`${out.verified} result(s) verified.`, 'success');
    else if (!out.own && !out.errors.length) showToast('Nothing to verify. Only Draft rows can be verified.', 'info');
}

function sendBackToDraft(id) {
    if (!requirePerm('verifyMarks')) return;
    const r = db.results.find(x => x.id === id);
    if (!r || r.status !== 'Verified') return;
    askReason('Send back to Draft', `Return <strong>${esc(resultKey(r))}</strong> for re-entry.`, 5, async reason => {
        const res = await mutate(() => api('POST', `/results/${encodeURIComponent(id)}/return`, { reason }), ['results', 'logs']);
        if (res.ok) showToast('Result returned to Draft.', 'info');
    });
}

// Publishing makes results visible to students and LOCKS them.
async function publishResults(ids) {
    if (!requirePerm('publishResults')) return;
    const ready = ids.map(id => db.results.find(r => r.id === id)).filter(r => r && r.status === 'Verified');
    if (!ready.length) { showToast('Select Verified rows to publish. Draft rows must be verified first.', 'error'); return; }
    if (!confirm(`Publish ${ready.length} verified result(s)?\n\nStudents will see them immediately and the rows become LOCKED. Later changes need a documented correction.`)) return;
    let out = { published: 0, errors: [] };
    const res = await mutate(async () => { out = await api('POST', '/results/publish', { ids: ready.map(r => r.id) }); }, ['results', 'logs']);
    if (!res.ok) return;
    selectedResultIds.clear();
    if (out.errors.length) showToast(esc(out.errors.slice(0, 2).map(x => x.message).join(' | ')), 'error', 6000);
    if (out.published) showToast(`${out.published} result(s) published and locked.`, 'success');
}

// ===================== REASON MODAL =====================
let reasonCallback = null;

function askReason(title, descriptionHtml, minLen, cb) {
    document.getElementById('reason-title').innerText = title;
    document.getElementById('reason-desc').innerHTML = descriptionHtml;
    document.getElementById('reason-min').innerText = minLen ? `Required, at least ${minLen} characters.` : 'Optional.';
    reasonCallback = { cb, minLen: minLen || 0 };
    openModal('modal-reason');
}

function submitReason(e) {
    e.preventDefault();
    const text = document.getElementById('reason-text').value.trim();
    if (!reasonCallback) return;
    if (text.length < reasonCallback.minLen) { showToast(`Please enter a reason of at least ${reasonCallback.minLen} characters.`, 'error'); return; }
    const cb = reasonCallback.cb;
    reasonCallback = null;
    closeModal('modal-reason');
    cb(text);
}

// ===================== CORRECTIONS AFTER PUBLISHING =====================
function valsText(v) { return v.code ? v.code : `${v.internal} + ${v.external} = ${Number(v.internal) + Number(v.external)}`; }

function openCorrectionModal(resultId) {
    if (!requirePerm('requestCorrection')) return;
    const r = db.results.find(x => x.id === resultId);
    if (!r || r.status !== 'Published') { showToast('Only published results need a correction.', 'error'); return; }
    if (db.corrections.some(c => c.resultId === r.id && c.status === 'Pending')) {
        showToast('A correction request is already pending for this result.', 'info'); return;
    }
    const st = db.students.find(s => s.roll === r.studentRoll) || { name: '' };
    const sub = db.subjects.find(s => s.code === r.subjectCode) || { name: r.subjectCode, maxInt: 100, maxExt: 100 };
    const direct = can('directCorrection');

    openModal('modal-correction');
    document.getElementById('corr-result-id').value = r.id;
    document.getElementById('corr-title').innerText = direct ? 'Correct Published Result' : 'Request Correction';
    document.getElementById('corr-submit').innerText = direct ? 'Apply Correction' : 'Submit for Approval';
    document.getElementById('corr-info').innerHTML = `<strong>${esc(st.name)}</strong> (${esc(r.studentRoll)}) &middot; ${esc(sub.code || r.subjectCode)} ${esc(sub.name)} &middot; ${attemptLabel(r.attempt)}<br>Published marks: <strong>${esc(valsText(r)) }</strong>`;
    document.getElementById('corr-mode-note').innerText = direct
        ? 'As Super Admin the change is applied immediately and recorded with your reason.'
        : 'A Super Admin must approve this request before the published result changes.';
    document.getElementById('corr-internal').max = sub.maxInt;
    document.getElementById('corr-external').max = sub.maxExt;
    document.getElementById('corr-internal').value = r.code ? '' : r.internal;
    document.getElementById('corr-external').value = r.code ? '' : r.external;
    document.getElementById('corr-code').value = r.code || '';
    corrCodeChanged();
}

function corrCodeChanged() {
    const has = !!document.getElementById('corr-code').value;
    ['corr-internal', 'corr-external'].forEach(id => { const el = document.getElementById(id); el.disabled = has; if (has) el.value = ''; });
}

async function submitCorrection(e) {
    e.preventDefault();
    if (!requirePerm('requestCorrection')) return;
    const r = db.results.find(x => x.id === document.getElementById('corr-result-id').value);
    if (!r || r.status !== 'Published') { showToast('Result not found or not published.', 'error'); return; }
    const sub = db.subjects.find(s => s.code === r.subjectCode);
    const v = validateMarkInput(sub || { maxInt: 1000, maxExt: 1000 }, {
        internal: document.getElementById('corr-internal').value,
        external: document.getElementById('corr-external').value,
        code: document.getElementById('corr-code').value
    });
    if (!v.ok) { showToast(esc(v.msg), 'error'); return; }
    const reason = document.getElementById('corr-reason').value.trim();
    if (reason.length < MIN_REASON_LENGTH) { showToast(`A documented reason of at least ${MIN_REASON_LENGTH} characters is required.`, 'error'); return; }
    if (dispVal(r.internal) === dispVal(v.internal) && dispVal(r.external) === dispVal(v.external) && dispVal(r.code) === dispVal(v.code)) {
        showToast('The new marks are the same as the published marks.', 'info'); return;
    }
    let out = { applied: false };
    const res = await mutate(async () => {
        out = await api('POST', '/corrections', { resultId: r.id, internal: v.internal, external: v.external, code: v.code, reason });
    }, ['corrections', 'results', 'logs']);
    if (!res.ok) return;
    showToast(out.applied ? 'Correction applied and logged.' : 'Correction request sent to a Super Admin.', 'success');
    closeModal('modal-correction');
}

async function approveCorrection(id) {
    if (!requirePerm('approveCorrection')) return;
    const c = db.corrections.find(x => x.id === id);
    if (!c || c.status !== 'Pending') return;
    if (!confirm(`Approve correction for ${c.studentRoll} / ${c.subjectCode}?\n${valsText(c.oldVals)}  ->  ${valsText(c.newVals)}`)) return;
    const res = await mutate(() => api('POST', `/corrections/${encodeURIComponent(id)}/decision`, { approve: true }), ['corrections', 'results', 'logs']);
    if (res.ok) showToast('Correction approved and applied.', 'success');
}

function rejectCorrection(id) {
    if (!requirePerm('approveCorrection')) return;
    const c = db.corrections.find(x => x.id === id);
    if (!c || c.status !== 'Pending') return;
    askReason('Reject Correction', `Reject the request for <strong>${esc(c.studentRoll)} / ${esc(c.subjectCode)}</strong>.`, 5, async note => {
        const res = await mutate(() => api('POST', `/corrections/${encodeURIComponent(id)}/decision`, { approve: false, note }), ['corrections', 'logs']);
        if (res.ok) showToast('Correction rejected.', 'info');
    });
}

// ===================== BACKLOGS & RE-EXAMS =====================
let reexamView = 'backlogs';

function switchReexamView(v) {
    reexamView = v;
    ['backlogs', 'registrations'].forEach(n => {
        document.getElementById(`reexam-section-${n}`).classList.toggle('hidden', n !== v);
        document.getElementById(`reexam-btn-${n}`).className = n === v
            ? 'px-4 py-2 text-sm font-medium border-b-2 border-primary text-primary'
            : 'px-4 py-2 text-sm font-medium border-b-2 border-transparent text-slate-500 hover:text-slate-700';
    });
    renderTable(v === 'backlogs' ? 'backlogs' : 'reexams');
}
function renderReexamTab() { switchReexamView(reexamView); }

// A backlog = the effective PUBLISHED attempt of a subject is a fail (<33, AB or UFM).
function backlogRows() {
    const stMap = new Map(db.students.map(s => [s.roll, s]));
    const subMap = new Map(db.subjects.map(s => [s.code, s]));
    const out = [];
    resultIndex().forEach(list => {
        const pub = list.filter(r => r.status === 'Published');
        if (!pub.length) return;
        const eff = pickEffective(pub);
        if (outcomeOf(eff) !== 'FAIL') return;
        const st = stMap.get(eff.studentRoll), sub = subMap.get(eff.subjectCode);
        if (!st || !sub) return;
        const inProgress = list.find(r => r.status !== 'Published');
        const nextAttempt = Math.max(...pub.map(r => r.attempt)) + 1;
        const reg = inProgress ? null : activeRegistration(st.roll, sub.code, nextAttempt);
        out.push({ st, sub, eff, attemptsMade: pub.length, nextAttempt, reg, inProgress,
            regState: inProgress ? 'progress' : (reg ? 'registered' : 'none') });
    });
    return out;
}

function registerReexam(stId, subId) {
    if (!requirePerm('manageReexam')) return;
    const row = backlogRows().find(b => b.st.id === stId && b.sub.id === subId);
    if (!row || row.regState !== 'none') { showToast('This backlog cannot be registered right now.', 'error'); return; }
    askReason('Register Re-exam', `<strong>${esc(row.st.name)}</strong> (${esc(row.st.roll)}) &middot; ${esc(row.sub.code)} ${esc(row.sub.name)}<br>This creates <strong>Attempt ${row.nextAttempt}</strong>. The original attempt and its marks are kept.`, 0, async remark => {
        const res = await mutate(() => api('POST', '/reexams', { roll: row.st.roll, subjectCode: row.sub.code, remark }), ['reexams', 'results', 'logs']);
        if (res.ok) showToast(`Registered for Attempt ${row.nextAttempt}. Enter marks in Result Entry.`, 'success');
    });
}

function cancelReexam(id) {
    if (!requirePerm('manageReexam')) return;
    const x = db.reexams.find(y => y.id === id);
    if (!x || reexamStatus(x) !== 'Registered') { showToast('Only registrations without marks can be cancelled.', 'error'); return; }
    askReason('Cancel Re-exam Registration', `Cancel Attempt ${x.attempt} for <strong>${esc(x.studentRoll)} / ${esc(x.subjectCode)}</strong>.`, 5, async reason => {
        await mutate(() => api('POST', `/reexams/${encodeURIComponent(id)}/cancel`, { reason }), ['reexams', 'logs']);
    });
}

// ===================== HISTORY VIEWER =====================
function showResultHistory(id) {
    const r = db.results.find(x => x.id === id);
    if (!r) return;
    const key = resultKey(r);
    const rows = db.logs.filter(l => l.key === key).slice(0, 200);
    document.getElementById('history-title').innerText = `History: ${key}`;
    document.getElementById('history-body').innerHTML = rows.length ? rows.map(l => `
        <tr class="border-b border-slate-100">
            <td class="p-2 text-xs font-mono text-slate-500">${esc(logTimeText(l))}</td>
            <td class="p-2 text-xs">${esc(l.user)} <span class="text-slate-400">(${esc(l.role)})</span></td>
            <td class="p-2 text-xs">${esc(l.action)}${l.field ? ` <span class="text-slate-400">[${esc(l.field)}]</span>` : ''}</td>
            <td class="p-2 text-xs">${l.field ? `${esc(l.oldValue)} &rarr; <strong>${esc(l.newValue)}</strong>` : ''}</td>
            <td class="p-2 text-xs text-slate-600">${esc(l.reason)}</td>
        </tr>`).join('') : '<tr><td colspan="5" class="p-4 text-center text-slate-400 text-sm">No history recorded for this result.</td></tr>';
    openModal('modal-history');
}

// ===================== TABLE DEFINITIONS =====================

defineTable('students', {
    tbody: 'table-admin-students', cols: 9, defaultSort: 'roll', empty: 'No students match your search.',
    rows: () => db.students,
    search: s => [s.roll, s.name, s.fatherName, s.dept, s.course, s.status].join(' '),
    filters: { dept: (s, v) => s.dept === v, status: (s, v) => (s.status || 'Active') === v },
    sorters: { roll: s => s.roll, name: s => s.name, father: s => s.fatherName || '', dob: s => s.dob || '', course: s => s.course || '',
        dept: s => s.dept, session: s => Number(s.admissionYear) || 0, status: s => s.status || '' },
    row: s => `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono font-medium text-slate-700">${esc(s.roll)}</td>
            <td class="p-3 font-medium">${esc(s.name)}</td>
            <td class="p-3">${esc(s.fatherName || '---')}</td>
            <td class="p-3 font-mono text-xs">${esc(s.dob || '---')}</td>
            <td class="p-3">${esc(s.course || 'B.Tech')}</td>
            <td class="p-3">${esc(s.dept)}</td>
            <td class="p-3">${formatSession(s.admissionYear)}</td>
            <td class="p-3">${statusBadge(s.status)}</td>
            <td class="p-3 text-right space-x-2">
                <button onclick="editStudent('${s.id}')" title="Edit Student" class="icon-btn icon-edit"><i class="fa-solid fa-pen-to-square"></i></button>
                <button onclick="deleteStudent('${s.id}')" title="Delete Student" class="icon-btn icon-del"><i class="fa-solid fa-trash"></i></button>
            </td>
        </tr>`
});

defineTable('depts', {
    tbody: 'table-admin-depts', cols: 3, defaultSort: 'code',
    rows: () => db.departments,
    search: d => d.code + ' ' + d.name,
    sorters: { code: d => d.code, name: d => d.name },
    row: d => `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono font-medium">${esc(d.code)}</td>
            <td class="p-3 font-medium">${esc(d.name)}</td>
            <td class="p-3 text-right space-x-2">
                <button onclick="editDepartment('${d.id}')" title="Edit Department" class="icon-btn icon-edit"><i class="fa-solid fa-pen-to-square"></i></button>
                <button onclick="deleteDepartment('${d.id}')" title="Delete Department" class="icon-btn icon-del"><i class="fa-solid fa-trash"></i></button>
            </td>
        </tr>`
});

defineTable('subjects', {
    tbody: 'table-admin-subjects', cols: 7, defaultSort: 'code',
    rows: () => db.subjects,
    search: s => [s.code, s.name, s.dept, s.type || 'Theory'].join(' '),
    filters: { dept: (s, v) => s.dept === v, sem: (s, v) => Number(s.sem) === Number(v), type: (s, v) => (s.type || 'Theory') === v },
    sorters: { code: s => s.code, name: s => s.name, dept: s => s.dept, type: s => s.type || 'Theory', sem: s => Number(s.sem), credits: s => Number(s.credits) },
    row: s => `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono font-medium">${esc(s.code)}</td>
            <td class="p-3 font-medium">${esc(s.name)}</td>
            <td class="p-3">${esc(s.dept)}</td>
            <td class="p-3"><span class="px-2 py-0.5 rounded text-xs font-semibold ${s.type === 'Practical' ? 'bg-purple-100 text-purple-800' : 'bg-sky-100 text-sky-800'}">${esc(s.type || 'Theory')}</span></td>
            <td class="p-3">Sem ${s.sem}</td>
            <td class="p-3">${s.credits}</td>
            <td class="p-3 text-right space-x-2">
                <button onclick="editSubject('${s.id}')" title="Edit Subject" class="icon-btn icon-edit"><i class="fa-solid fa-pen-to-square"></i></button>
                <button onclick="deleteSubject('${s.id}')" title="Delete Subject" class="icon-btn icon-del"><i class="fa-solid fa-trash"></i></button>
            </td>
        </tr>`
});

defineTable('analytics', {
    tbody: 'table-admin-analytics', cols: 8, defaultSort: 'dept', empty: 'No subjects matching the selected filters.',
    rows: analyticsRows,
    search: x => [x.sub.dept, x.sub.code, x.sub.name].join(' '),
    sorters: { dept: x => x.sub.dept, subject: x => x.sub.code, sem: x => Number(x.sub.sem), evaluated: x => x.evaluated,
        passed: x => x.c.pass, failed: x => x.c.fail, special: x => x.c.ab + x.c.wh + x.c.ufm, pct: x => x.pct },
    onFiltered: rows => {
        const sum = k => rows.reduce((a, x) => a + (k === 'ev' ? x.evaluated : k === 'p' ? x.c.pass : x.c.fail), 0);
        document.getElementById('analytics-total-evals').innerText = sum('ev');
        document.getElementById('analytics-total-passed').innerText = sum('p');
        document.getElementById('analytics-total-failed').innerText = sum('f');
    },
    row: ({ sub, c, evaluated, pct }) => `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono font-medium text-slate-700">${esc(sub.dept)}</td>
            <td class="p-3"><span class="font-mono text-xs font-bold text-primary mr-2">${esc(sub.code)}</span><span class="font-medium">${esc(sub.name)}</span></td>
            <td class="p-3 text-center">Sem ${sub.sem}</td>
            <td class="p-3 text-center font-bold text-slate-800">${evaluated}</td>
            <td class="p-3 text-center font-bold text-emerald-600">${c.pass}</td>
            <td class="p-3 text-center font-bold text-red-600">${c.fail}</td>
            <td class="p-3 text-center text-xs text-slate-600">AB ${c.ab} &middot; WH ${c.wh} &middot; UFM ${c.ufm}</td>
            <td class="p-3 text-center"><span class="px-2 py-1 rounded-full text-xs font-bold ${pct >= 60 ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}">${pct.toFixed(1)}%</span></td>
        </tr>`
});

defineTable('results', {
    tbody: 'table-admin-verify', cols: 12, defaultSort: 'entered', defaultDir: 'desc', empty: 'No result records match your filters.',
    rows: verifyRows,
    search: x => [x.r.studentRoll, x.st.name, x.r.subjectCode, x.sub.name, x.r.enteredBy, x.r.verifiedBy, x.r.publishedBy].join(' '),
    filters: {
        dept: (x, v) => x.st.dept === v, sem: (x, v) => Number(x.r.sem) === Number(v),
        status: (x, v) => x.r.status === v,
        code: (x, v) => v === 'NUM' ? !x.r.code : x.r.code === v,
        attempt: (x, v) => v === '1' ? x.r.attempt === 1 : x.r.attempt > 1
    },
    sorters: { roll: x => x.r.studentRoll, name: x => x.st.name, dept: x => x.st.dept, sem: x => Number(x.r.sem),
        subject: x => x.r.subjectCode, attempt: x => x.r.attempt, total: x => x.r.code ? -1 : Number(x.r.internal) + Number(x.r.external),
        status: x => x.r.status, entered: x => x.r.enteredAt || x.r.updatedAt || '', by: x => x.r.enteredBy || '', published: x => x.r.publishedAt || '' },
    after: updateSelectionUI,
    row: ({ r, st, sub }) => {
        const me = actor().username;
        const pending = db.corrections.some(c => c.resultId === r.id && c.status === 'Pending');
        let actions = '';
        if (r.status === 'Draft') {
            actions += r.enteredBy === me
                ? `<span title="You entered this mark. A different admin must verify it." class="text-xs text-slate-400"><i class="fa-solid fa-user-lock"></i> Own entry</span>`
                : `<button onclick="verifyResults(['${r.id}'])" class="act act-ok"><i class="fa-solid fa-check"></i> Verify</button>`;
        }
        if (r.status === 'Verified') {
            actions += `<button onclick="sendBackToDraft('${r.id}')" class="act act-warn"><i class="fa-solid fa-rotate-left"></i> Send back</button>`;
            if (can('publishResults')) actions += `<button onclick="publishResults(['${r.id}'])" class="act act-info"><i class="fa-solid fa-bullhorn"></i> Publish</button>`;
        }
        if (r.status === 'Published') {
            actions += pending ? `<span class="text-xs text-amber-700">Correction pending</span>`
                : `<button onclick="openCorrectionModal('${r.id}')" class="act act-warn"><i class="fa-solid fa-pen"></i> ${can('directCorrection') ? 'Correct' : 'Request correction'}</button>`;
        }
        actions += `<button onclick="showResultHistory('${r.id}')" title="Change history" class="icon-btn"><i class="fa-solid fa-clock-rotate-left"></i></button>`;
        return `
        <tr class="hover:bg-slate-50 ${r.status === 'Published' ? 'bg-slate-50/60' : ''}">
            <td class="p-2">${r.status === 'Published' ? '' : `<input type="checkbox" ${selectedResultIds.has(r.id) ? 'checked' : ''} onchange="toggleResultSel('${r.id}', this.checked)">`}</td>
            <td class="p-2 font-mono text-xs">${esc(r.studentRoll)}</td>
            <td class="p-2 font-medium">${esc(st.name)}<div class="text-[10px] text-slate-400">${esc(st.dept)} &middot; Sem ${r.sem}</div></td>
            <td class="p-2"><span class="font-mono text-xs font-bold text-primary">${esc(r.subjectCode)}</span><div class="text-[10px] text-slate-500">${esc(sub.name)}</div></td>
            <td class="p-2 text-center">${r.attempt}${r.attempt > 1 ? ' <span class="text-[10px] text-slate-400">re-exam</span>' : ''}</td>
            <td class="p-2 text-center">${r.code ? '—' : r.internal}</td>
            <td class="p-2 text-center">${r.code ? '—' : r.external}</td>
            <td class="p-2 text-center font-bold">${r.code ? codeBadge(r.code) : Number(r.internal) + Number(r.external)}</td>
            <td class="p-2">${statusPill(r)}${r.correctionCount ? `<div class="text-[10px] text-amber-700">Corrected &times;${r.correctionCount}</div>` : ''}</td>
            <td class="p-2 text-xs"><div>Entered: ${esc(r.enteredBy || '—')}</div><div class="text-slate-500">Verified: ${esc(r.verifiedBy || '—')}</div></td>
            <td class="p-2 text-xs text-slate-600">${r.publishedAt ? fmtDateTime(r.publishedAt) + `<div class="text-slate-400">by ${esc(r.publishedBy)}</div>` : '—'}</td>
            <td class="p-2"><div class="act-row">${actions}</div></td>
        </tr>`;
    }
});

const BACKLOG_STATE = { none: 'Not registered', registered: 'Registered', progress: 'Attempt in progress' };

defineTable('backlogs', {
    tbody: 'table-admin-backlogs', cols: 9, defaultSort: 'roll', empty: 'No open backlogs. Every published subject is passed.',
    rows: backlogRows,
    search: b => [b.st.roll, b.st.name, b.sub.code, b.sub.name, b.st.dept].join(' '),
    filters: { dept: (b, v) => b.st.dept === v, sem: (b, v) => Number(b.sub.sem) === Number(v), reg: (b, v) => b.regState === v },
    sorters: { roll: b => b.st.roll, name: b => b.st.name, dept: b => b.st.dept, sem: b => Number(b.sub.sem), subject: b => b.sub.code,
        marks: b => b.eff.code ? -1 : Number(b.eff.internal) + Number(b.eff.external), attempts: b => b.attemptsMade, reg: b => b.regState },
    row: b => `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono text-xs">${esc(b.st.roll)}</td>
            <td class="p-3 font-medium">${esc(b.st.name)}<div class="text-[10px] text-slate-400">${esc(b.st.dept)}</div></td>
            <td class="p-3 text-center">Sem ${b.sub.sem}</td>
            <td class="p-3"><span class="font-mono text-xs font-bold text-primary">${esc(b.sub.code)}</span> ${esc(b.sub.name)}</td>
            <td class="p-3 text-center font-bold text-red-600">${b.eff.code ? codeBadge(b.eff.code) : Number(b.eff.internal) + Number(b.eff.external)}</td>
            <td class="p-3 text-center">${b.attemptsMade}</td>
            <td class="p-3"><span class="px-2 py-0.5 rounded text-xs font-semibold ${b.regState === 'none' ? 'bg-red-100 text-red-700' : 'bg-blue-100 text-blue-800'}">${BACKLOG_STATE[b.regState]}${b.regState === 'registered' ? ` (A${b.nextAttempt})` : ''}</span></td>
            <td class="p-3 text-xs text-slate-500">${b.inProgress ? `Attempt ${b.inProgress.attempt}: ${esc(b.inProgress.status)}` : ''}</td>
            <td class="p-3"><div class="act-row">${b.regState === 'none' && can('manageReexam') ? `<button onclick="registerReexam('${b.st.id}','${b.sub.id}')" class="act act-info"><i class="fa-solid fa-plus"></i> Register re-exam</button>` : ''}</div></td>
        </tr>`
});

defineTable('reexams', {
    tbody: 'table-admin-reexams', cols: 9, defaultSort: 'on', defaultDir: 'desc', empty: 'No re-exam registrations yet.',
    rows: () => {
        const stMap = new Map(db.students.map(s => [s.roll, s]));
        const subMap = new Map(db.subjects.map(s => [s.code, s]));
        return db.reexams.map(x => ({ x, st: stMap.get(x.studentRoll) || { name: '(deleted)', dept: '' }, sub: subMap.get(x.subjectCode) || { name: x.subjectCode }, status: reexamStatus(x) }));
    },
    search: o => [o.x.studentRoll, o.st.name, o.x.subjectCode, o.sub.name, o.x.registeredBy, o.x.remark].join(' '),
    filters: { dept: (o, v) => o.st.dept === v, status: (o, v) => o.status === v },
    sorters: { roll: o => o.x.studentRoll, name: o => o.st.name, subject: o => o.x.subjectCode, attempt: o => Number(o.x.attempt),
        by: o => o.x.registeredBy, on: o => o.x.registeredAt, status: o => o.status },
    row: o => {
        const colors = { Registered: 'bg-blue-100 text-blue-800', 'Marks Entered': 'bg-amber-100 text-amber-800', Completed: 'bg-emerald-100 text-emerald-800', Cancelled: 'bg-slate-200 text-slate-600' };
        return `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono text-xs">${esc(o.x.studentRoll)}</td>
            <td class="p-3 font-medium">${esc(o.st.name)}<div class="text-[10px] text-slate-400">${esc(o.st.dept)}</div></td>
            <td class="p-3"><span class="font-mono text-xs font-bold text-primary">${esc(o.x.subjectCode)}</span> ${esc(o.sub.name)}</td>
            <td class="p-3 text-center">${o.x.attempt}</td>
            <td class="p-3 text-xs">${esc(o.x.registeredBy)}</td>
            <td class="p-3 text-xs text-slate-600">${fmtDateTime(o.x.registeredAt)}</td>
            <td class="p-3"><span class="px-2 py-0.5 rounded text-xs font-semibold ${colors[o.status]}">${o.status}</span></td>
            <td class="p-3 text-xs text-slate-500">${esc(o.x.remark || o.x.cancelReason || '')}</td>
            <td class="p-3"><div class="act-row">${o.status === 'Registered' && can('manageReexam') ? `<button onclick="cancelReexam('${o.x.id}')" class="act act-danger"><i class="fa-solid fa-xmark"></i> Cancel</button>` : ''}</div></td>
        </tr>`;
    }
});

defineTable('corrections', {
    tbody: 'table-admin-corrections', cols: 8, defaultSort: 'on', defaultDir: 'desc', empty: 'No correction requests.',
    rows: () => {
        const stMap = new Map(db.students.map(s => [s.roll, s]));
        return db.corrections.map(c => ({ c, st: stMap.get(c.studentRoll) || { name: '(deleted)' } }));
    },
    search: o => [o.c.studentRoll, o.st.name, o.c.subjectCode, o.c.reason, o.c.requestedBy, o.c.decidedBy].join(' '),
    filters: { status: (o, v) => o.c.status === v },
    sorters: { on: o => o.c.requestedAt, student: o => o.c.studentRoll, subject: o => o.c.subjectCode, by: o => o.c.requestedBy, status: o => o.c.status },
    row: ({ c, st }) => {
        const colors = { Pending: 'bg-amber-100 text-amber-800', Approved: 'bg-emerald-100 text-emerald-800', Rejected: 'bg-red-100 text-red-700' };
        return `
        <tr class="hover:bg-slate-50 align-top">
            <td class="p-3 text-xs text-slate-600">${fmtDateTime(c.requestedAt)}</td>
            <td class="p-3 font-medium">${esc(st.name)}<div class="font-mono text-[10px] text-slate-400">${esc(c.studentRoll)}</div></td>
            <td class="p-3"><span class="font-mono text-xs font-bold text-primary">${esc(c.subjectCode)}</span><div class="text-[10px] text-slate-400">Attempt ${c.attempt}</div></td>
            <td class="p-3 text-xs">${esc(valsText(c.oldVals))} &rarr; <strong>${esc(valsText(c.newVals))}</strong></td>
            <td class="p-3 text-xs text-slate-600 max-w-xs">${esc(c.reason)}${c.decisionNote ? `<div class="text-slate-400 mt-1">Decision: ${esc(c.decisionNote)}</div>` : ''}</td>
            <td class="p-3 text-xs">${esc(c.requestedBy)}</td>
            <td class="p-3"><span class="px-2 py-0.5 rounded text-xs font-semibold ${colors[c.status]}">${c.status}</span>${c.decidedBy ? `<div class="text-[10px] text-slate-400">${esc(c.decidedBy)}, ${fmtDate(c.decidedAt)}</div>` : ''}</td>
            <td class="p-3"><div class="act-row">${c.status === 'Pending' && can('approveCorrection')
                ? `<button onclick="approveCorrection('${c.id}')" class="act act-ok"><i class="fa-solid fa-check"></i> Approve</button><button onclick="rejectCorrection('${c.id}')" class="act act-danger"><i class="fa-solid fa-xmark"></i> Reject</button>` : ''}</div></td>
        </tr>`;
    }
});

defineTable('users', {
    tbody: 'table-admin-users', cols: 5, defaultSort: 'username',
    rows: () => db.admins,
    search: a => [a.username, a.fullName, a.email, a.role].join(' '),
    filters: { role: (a, v) => (a.role || 'Admin') === v },
    sorters: { username: a => a.username, name: a => a.fullName || a.username, email: a => a.email || '', role: a => a.role || 'Admin' },
    row: a => `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono font-medium">${esc(a.username)}</td>
            <td class="p-3 font-medium">${esc(a.fullName || a.username)}</td>
            <td class="p-3 font-mono text-xs text-slate-600">${esc(a.email || 'N/A')}</td>
            <td class="p-3"><span class="px-2 py-1 ${a.role === 'Super Admin' ? 'bg-purple-100 text-purple-800' : 'bg-blue-100 text-blue-800'} rounded-full text-xs font-semibold">${esc(a.role || 'Admin')}</span></td>
            <td class="p-3"><div class="act-row">
                <button onclick="resetAdminPassword('${esc(a.username)}')" class="act act-info" title="Set a new password"><i class="fa-solid fa-key"></i> Reset password</button>
                ${canDeleteAdmin(a) ? `<button onclick="deleteAdminUser('${esc(a.username)}')" class="icon-btn icon-del" title="Delete admin"><i class="fa-solid fa-trash"></i></button>` : `<span class="text-xs text-slate-400">${a.role === 'Super Admin' ? 'Protected' : ''}</span>`}
            </div></td>
        </tr>`
});

defineTable('logs', {
    tbody: 'table-admin-logs', cols: 8, defaultSort: 'time', defaultDir: 'desc', empty: 'No audit entries match your filters.',
    rows: () => db.logs,
    search: l => [l.user, l.username, l.role, l.action, l.entity, l.key, l.field, l.oldValue, l.newValue, l.reason].join(' '),
    filters: {
        user: (l, v) => (l.username || l.user) === v,
        entity: (l, v) => l.entity === v,
        from: (l, v) => logTime(l) >= Date.parse(v + 'T00:00:00'),
        to: (l, v) => logTime(l) <= Date.parse(v + 'T23:59:59')
    },
    sorters: { time: l => logTime(l), user: l => l.user || '', action: l => l.action || '', entity: l => (l.entity || '') + (l.key || ''), field: l => l.field || '' },
    row: l => `
        <tr class="hover:bg-slate-50 align-top">
            <td class="p-3 text-xs text-slate-500 font-mono whitespace-nowrap">${esc(logTimeText(l))}</td>
            <td class="p-3 font-medium text-slate-700">${esc(l.user)}${l.role ? `<div class="text-[10px] text-slate-400">${esc(l.role)}</div>` : ''}</td>
            <td class="p-3 text-slate-600">${esc(l.action)}</td>
            <td class="p-3 text-xs">${esc(l.entity)}${l.key ? `<div class="font-mono text-slate-400">${esc(l.key)}</div>` : ''}</td>
            <td class="p-3 text-xs">${esc(l.field)}</td>
            <td class="p-3 text-xs text-red-700">${esc(l.oldValue)}</td>
            <td class="p-3 text-xs text-emerald-700 font-semibold">${esc(l.newValue)}</td>
            <td class="p-3 text-xs text-slate-600 max-w-xs">${esc(l.reason)}</td>
        </tr>`
});

defineTable('yearback', {
    tbody: 'table-admin-yearback', cols: 9, defaultSort: 'shortfall', defaultDir: 'desc', empty: 'No year-back students. Every evaluated academic year has at least ' + YEAR_BACK_MIN_CREDITS + ' credits.',
    rows: () => yearBackRows(),
    search: x => [x.st.roll, x.st.name, x.st.dept, x.st.course, x.failedCodes.join(' ')].join(' '),
    filters: { dept: (x, v) => x.st.dept === v, year: (x, v) => x.year === Number(v) },
    sorters: { roll: x => x.st.roll, name: x => x.st.name, dept: x => x.st.dept, year: x => x.year, earned: x => x.earned,
        shortfall: x => x.shortfall, failed: x => x.failedCodes.length },
    row: x => `
        <tr class="hover:bg-slate-50">
            <td class="p-3 font-mono text-xs">${esc(x.st.roll)}</td>
            <td class="p-3 font-medium">${esc(x.st.name)}<div class="text-[10px] text-slate-400">${esc(x.st.course || 'B.Tech')}</div></td>
            <td class="p-3">${esc(x.st.dept)}</td>
            <td class="p-3 text-center">Year ${x.year}<div class="text-[10px] text-slate-400">Sem ${x.sems.join(' &amp; ')}</div></td>
            <td class="p-3 text-center"><strong class="text-red-600">${x.earned}</strong> / ${x.total}<div class="text-[10px] text-slate-400">${x.lost} lost</div></td>
            <td class="p-3 text-center font-bold text-red-600">${x.shortfall}</td>
            <td class="p-3 text-xs"><span class="font-mono">${x.failedCodes.map(esc).join(', ') || '—'}</span><div class="text-slate-400">${x.failedCodes.length} subject(s)</div></td>
            <td class="p-3"><span class="px-2 py-0.5 rounded text-xs font-semibold bg-red-100 text-red-700">YEAR BACK</span></td>
            <td class="p-3 text-xs text-slate-500">Now in Sem ${esc(x.st.sem)}</td>
        </tr>`
});

function resetAdminPassword(username) {
    if (!requirePerm('manageAdmins')) return;
    const password = window.prompt(`New password for "${username}" (at least 6 characters):`);
    if (password === null) return;
    if (password.length < 6) { showToast('Password must be at least 6 characters.', 'error'); return; }
    mutate(() => api('POST', `/admins/${encodeURIComponent(username)}/password`, { password }), ['logs'])
        .then(res => { if (res.ok) showToast(`Password changed for ${esc(username)}.`, 'success'); });
}
