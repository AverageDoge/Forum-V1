const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const rateLimit = require('express-rate-limit');

// ---------------------------------------------------------
// SETTINGS - set these in Render -> your service -> Environment
// (never write passwords in this file)
//   DB_USER, DB_PASSWORD, ADMIN_PASSWORD   (required)
//   ALLOWED_ORIGIN  e.g. https://yourname.github.io  (optional, comma separated)
//   DB_HOST, DB_PORT, DB_NAME               (optional, defaults below)
// ---------------------------------------------------------
const {
    DB_HOST = 'gateway01.us-west-2.prod.aws.tidbcloud.com',
    DB_PORT = '4000',
    DB_NAME = 'forum_db',
    DB_USER,
    DB_PASSWORD,
    ADMIN_PASSWORD,
    ALLOWED_ORIGIN
} = process.env;

const missing = ['DB_USER', 'DB_PASSWORD', 'ADMIN_PASSWORD'].filter(k => !process.env[k]);
if (missing.length) {
    throw new Error(`Missing environment variables: ${missing.join(', ')}. Add them in Render -> Environment.`);
}

const CATEGORIES = ['Tips', 'Games Sites', 'How To'];
const MAX_TITLE = 100;
const MAX_CONTENT = 2000;

const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy; needed so rate limits see the real visitor IP

// Only let your own website call the API (if ALLOWED_ORIGIN is set)
const allowedOrigins = (ALLOWED_ORIGIN || '')
    .split(',')
    .map(s => s.trim().replace(/\/$/, ''))
    .filter(Boolean);

app.use(cors({
    origin: allowedOrigins.length ? allowedOrigins : '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-admin-password']
}));
app.use(express.json({ limit: '20kb' }));

// ---------------------------------------------------------
// DATABASE (TiDB Cloud)
// ---------------------------------------------------------
const pool = mysql.createPool({
    host: DB_HOST,
    port: Number(DB_PORT),
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    ssl: {
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true
    },
    waitForConnections: true,
    connectionLimit: 5,
    connectTimeout: 15000,
    enableKeepAlive: true,       // stops idle connections from silently dying
    keepAliveInitialDelay: 10000
});

// ---------------------------------------------------------
// ADMIN CHECK
// ---------------------------------------------------------
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const adminHash = sha(ADMIN_PASSWORD);

function requireAdmin(req, res, next) {
    const supplied = req.get('x-admin-password') || '';
    // timingSafeEqual on fixed-size hashes so the password can't be guessed by timing
    if (crypto.timingSafeEqual(sha(supplied), adminHash)) return next();
    res.status(401).json({ error: 'Incorrect admin password.' });
}

// Only WRONG attempts count towards the limit, so you never lock yourself out by using it normally
const adminLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many wrong attempts. Try again in 15 minutes.' }
});

const postLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'You are posting too fast. Please wait a few minutes.' }
});

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parseId(value) {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
}

// ---------------------------------------------------------
// ROUTES
// ---------------------------------------------------------

// Health check / wake-up ping
app.get('/', (req, res) => res.send('Forum API is running'));

// Public: approved posts only
app.get('/posts', wrap(async (req, res) => {
    const [rows] = await pool.query(
        'SELECT id, title, category, content, date, status FROM forum_posts WHERE status = ? ORDER BY id DESC',
        ['approved']
    );
    res.json(rows);
}));

// Public: submit a new post (always starts as pending)
app.post('/posts', postLimiter, wrap(async (req, res) => {
    const body = req.body || {};
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const category = typeof body.category === 'string' ? body.category.trim() : '';
    const content = typeof body.content === 'string' ? body.content.trim() : '';

    if (!title || title.length > MAX_TITLE) {
        return res.status(400).json({ error: `Title must be 1-${MAX_TITLE} characters.` });
    }
    if (!CATEGORIES.includes(category)) {
        return res.status(400).json({ error: 'Please choose a valid category.' });
    }
    if (!content || content.length > MAX_CONTENT) {
        return res.status(400).json({ error: `Post must be 1-${MAX_CONTENT} characters.` });
    }

    const date = new Date().toISOString().slice(0, 10); // set by the server, can't be faked

    await pool.query(
        'INSERT INTO forum_posts (title, category, content, date, status) VALUES (?, ?, ?, ?, ?)',
        [title, category, content, date, 'pending']
    );
    res.json({ success: true });
}));

// Admin: list pending posts (also used by the website to check the password at login)
app.get('/admin/posts', adminLimiter, requireAdmin, wrap(async (req, res) => {
    const [rows] = await pool.query(
        'SELECT id, title, category, content, date, status FROM forum_posts WHERE status = ? ORDER BY id DESC',
        ['pending']
    );
    res.json(rows);
}));

// Admin: approve
app.post('/approve', adminLimiter, requireAdmin, wrap(async (req, res) => {
    const id = parseId((req.body || {}).id);
    if (!id) return res.status(400).json({ error: 'Invalid post id.' });

    const [result] = await pool.query('UPDATE forum_posts SET status = ? WHERE id = ?', ['approved', id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Post not found.' });
    res.json({ success: true });
}));

// Admin: delete / reject
app.post('/delete', adminLimiter, requireAdmin, wrap(async (req, res) => {
    const id = parseId((req.body || {}).id);
    if (!id) return res.status(400).json({ error: 'Invalid post id.' });

    const [result] = await pool.query('DELETE FROM forum_posts WHERE id = ?', [id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Post not found.' });
    res.json({ success: true });
}));

app.use((req, res) => res.status(404).json({ error: 'Not found.' }));

// Never send raw database errors to visitors; log them for yourself in Render -> Logs
app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    console.error(err);
    res.status(500).json({ error: 'Server error. Please try again.' });
});

// ---------------------------------------------------------
// START
// ---------------------------------------------------------
module.exports = app;

if (require.main === module) {
    const port = process.env.PORT || 3000;
    app.listen(port, () => {
        console.log(`Server is running on port ${port}`);
    });
}
