'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { verify } = require('./token');
const { HttpError, mapDbError } = require('./util');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
const MAX_BODY = 10 * 1024 * 1024;

// ---------- router ----------
function createRouter() {
    const routes = [];
    return {
        add(method, pattern, options, handler) {
            const names = [];
            const regex = new RegExp('^' + pattern.replace(/:([A-Za-z]+)/g, (_, n) => { names.push(n); return '([^/]+)'; }) + '/?$');
            routes.push({ method, pattern, regex, names, options: options || {}, handler });
        },
        routes,
        find(method, pathname) {
            let pathMatched = false;
            for (const r of routes) {
                const m = r.regex.exec(pathname);
                if (!m) continue;
                pathMatched = true;
                if (r.method !== method) continue;
                const params = {};
                r.names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); });
                return { route: r, params, pathMatched };
            }
            return { route: null, params: {}, pathMatched };
        }
    };
}

// ---------- login rate limit: too many wrong passwords from one place = temporary block ----------
function createLimiter({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
    const hits = new Map();
    const fresh = (key) => {
        const now = Date.now();
        const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
        hits.set(key, list);
        return list;
    };
    return {
        blocked: (key) => fresh(key).length >= max,
        fail: (key) => { fresh(key).push(Date.now()); },
        clear: (key) => { hits.delete(key); }
    };
}

// ---------- request helpers ----------
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
            size += c.length;
            if (size > MAX_BODY) { reject(new HttpError(413, 'Request is too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            if (!chunks.length) return resolve({});
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch (err) { reject(new HttpError(400, 'Request body is not valid JSON')); }
        });
        req.on('error', reject);
    });
}

function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };

function serveStatic(req, res, publicDir) {
    let pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (pathname === '/') pathname = '/front.html';
    const file = path.normalize(path.join(publicDir, pathname));
    if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
}

// ---------- the server ----------
function createServer({ router, config }) {
    return http.createServer(async (req, res) => {
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
        try {
            const url = new URL(req.url, 'http://x');
            if (!url.pathname.startsWith('/api/')) {
                if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
                return serveStatic(req, res, config.publicDir);
            }

            const { route, params, pathMatched } = router.find(req.method, url.pathname);
            if (!route) throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'Method not allowed' : 'Unknown API route');

            // --- who is calling? ---
            let user = null;
            const auth = route.options.auth;                                  // undefined = public, 'admin', 'student', 'any'
            if (auth) {
                const header = req.headers.authorization || '';
                user = verify(header.startsWith('Bearer ') ? header.slice(7) : '', config.jwtSecret);
                if (!user) throw new HttpError(401, 'Please log in again.');
                if (auth !== 'any' && user.role !== auth) throw new HttpError(403, 'You do not have access to this.');
                if (route.options.superOnly && user.adminRole !== 'Super Admin') throw new HttpError(403, 'Only a Super Admin can do this.');
            }

            const body = (req.method === 'GET' || req.method === 'HEAD') ? {} : await readBody(req);
            const ip = req.socket.remoteAddress || 'unknown';
            const result = await route.handler({ body, params, query: Object.fromEntries(url.searchParams), user, ip });
            sendJson(res, 200, result === undefined ? { ok: true } : result);
        } catch (err) {
            const mapped = err instanceof HttpError ? err : mapDbError(err);
            if (mapped) return sendJson(res, mapped.status, { error: mapped.message });
            console.error('Unexpected error:', err);
            sendJson(res, 500, { error: 'Something went wrong on the server.' });
        }
    });
}

module.exports = { createRouter, createLimiter, createServer, sendJson };
