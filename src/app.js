'use strict';
const { createRouter, createLimiter, createServer } = require('./http');
const { registerRoutes } = require('./routes');

// Builds the server without starting it (tests start it on a random port with a fake database).
function createApp({ config, db, hasher, limiter }) {
    const router = createRouter();
    registerRoutes({ router, db, config, hasher, limiter: limiter || createLimiter() });
    return { server: createServer({ router, config }), router };
}

module.exports = { createApp };
