'use strict';
// Creates .env from .env.example with a freshly generated random JWT_SECRET.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const target = path.join(root, '.env');
if (fs.existsSync(target)) {
    console.log('.env already exists, leaving it alone.');
    process.exit(0);
}
const secret = crypto.randomBytes(32).toString('hex');
const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8').replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret}`);
fs.writeFileSync(target, text);
console.log('Created .env with a random JWT_SECRET.');
console.log('Now open .env and put your MySQL password in DB_PASSWORD.');
