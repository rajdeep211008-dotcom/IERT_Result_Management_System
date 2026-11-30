'use strict';

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}
const bad = (message) => new HttpError(400, message);

// ---------- input validation (the browser is never trusted) ----------
function str(value, name, { max = 255, optional = false } = {}) {
    if (value === undefined || value === null || String(value).trim() === '') {
        if (optional) return null;
        throw bad(`${name} is required`);
    }
    const s = String(value).trim();
    if (s.length > max) throw bad(`${name} is too long (max ${max} characters)`);
    return s;
}

function int(value, name, { min = -Infinity, max = Infinity, optional = false } = {}) {
    if (value === undefined || value === null || value === '') {
        if (optional) return null;
        throw bad(`${name} is required`);
    }
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${name} must be a whole number between ${min} and ${max}`);
    return n;
}

function oneOf(value, name, list, { optional = false } = {}) {
    if ((value === undefined || value === null || value === '') && optional) return null;
    if (!list.includes(value)) throw bad(`${name} must be one of: ${list.join(', ')}`);
    return value;
}

function dateStr(value, name) {
    const s = str(value, name, { max: 10 });
    const d = new Date(s + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
        throw bad(`${name} must be a valid date (YYYY-MM-DD)`);
    }
    return s;
}

function idList(value, name, { max = 5000 } = {}) {
    if (!Array.isArray(value) || value.length === 0) throw bad(`${name} must be a non-empty list`);
    if (value.length > max) throw bad(`${name} can hold at most ${max} items per request`);
    return value.map((v) => {
        if (!/^\d{1,12}$/.test(String(v))) throw bad(`${name} contains an invalid id`);
        return Number(v);
    });
}

const RESULT_CODES = ['AB', 'WH', 'UFM'];

// Marks / special code for one result row. '' and null both mean "no value".
function marksPart(item) {
    const code = item.code === undefined || item.code === null || item.code === '' ? null : oneOf(item.code, 'Code', RESULT_CODES);
    if (code) return { internal: null, external: null, code };
    return {
        internal: int(item.internal, 'Internal marks', { min: 0, max: 1000 }),
        external: int(item.external, 'External marks', { min: 0, max: 1000 }),
        code: null
    };
}

// ---------- translate MySQL errors into messages a user can act on ----------
function mapDbError(err) {
    const errno = err && err.errno;
    if (errno === 1644) return new HttpError(400, err.sqlMessage || err.message);        // our SIGNAL messages (workflow / role rules)
    if (errno === 1062) return new HttpError(409, 'This record already exists (duplicate value).');
    if (errno === 1451) return new HttpError(409, 'This record is still used by other records, so it cannot be deleted or changed.');
    if (errno === 1452) return new HttpError(400, 'A related record does not exist (check the department, course or subject).');
    if (errno === 3819 || errno === 4025) return new HttpError(400, 'The values break a database rule (check marks, codes and numbers).');
    if (errno === 1264 || errno === 1265 || errno === 1292 || errno === 1366 || errno === 1406) return new HttpError(400, 'A value is out of range or in the wrong format.');
    return null;
}

module.exports = { HttpError, bad, str, int, oneOf, dateStr, idList, marksPart, mapDbError, RESULT_CODES };
