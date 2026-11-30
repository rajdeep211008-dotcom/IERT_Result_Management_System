'use strict';
// Signed login tokens in the standard JWT (HS256) format, built on Node's own crypto module.
const crypto = require('crypto');

const b64 = (v) => Buffer.from(v).toString('base64url');
const hmac = (data, secret) => crypto.createHmac('sha256', secret).update(data).digest();

function sign(payload, secret, ttlSeconds) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = b64(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
    return `${header}.${body}.${hmac(`${header}.${body}`, secret).toString('base64url')}`;
}

// Returns the payload, or null when the token is malformed, tampered with, or expired.
function verify(token, secret) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const [header, body, signature] = parts;
    try {
        if (JSON.parse(Buffer.from(header, 'base64url').toString()).alg !== 'HS256') return null;
        const expected = hmac(`${header}.${body}`, secret);
        const given = Buffer.from(signature, 'base64url');
        if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
        if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
        return payload;
    } catch (err) {
        return null;
    }
}

module.exports = { sign, verify };
