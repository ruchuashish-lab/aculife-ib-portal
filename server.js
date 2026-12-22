'use strict';
/*
 * Aculife-IB Portal – server
 * Node.js + Express + PostgreSQL. Region access is enforced here, on the server.
 *
 * Environment variables:
 *   DATABASE_URL     PostgreSQL connection string (required in production)
 *   ADMIN_LOGIN      Login ID of the first super-admin (default: ADMIN)
 *   ADMIN_PASSWORD   Password of the first super-admin (used only on first start)
 *   PORT             Port to listen on (set automatically by most hosts)
 *   NODE_ENV         "production" on the host
 */
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const sanitizeHtml = require('sanitize-html');

const PROD = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;
const SESSION_DAYS = 7;

/* ------------------------------------------------------------------ */
/* Database                                                            */
/* ------------------------------------------------------------------ */
let pool;
async function connectPg() {
  const { Pool } = require('pg');
  const url = process.env.DATABASE_URL;
  const tries = process.env.PGSSL === 'off' ? [false] : process.env.PGSSL === 'on' ? [{ rejectUnauthorized: false }] : [{ rejectUnauthorized: false }, false];
  let last;
  for (const ssl of tries) {
    const p = new Pool({ connectionString: url, ssl, max: 5 });
    try { await p.query('SELECT 1'); console.log('Database connected' + (ssl ? ' (SSL)' : '')); return p; }
    catch (e) { last = e; await p.end().catch(() => {}); }
  }
  throw last;
}
if (process.env.DATABASE_URL) {
  pool = null; // connected at startup
} else {
  if (PROD) { console.error('DATABASE_URL is not set. Refusing to start in production without a database.'); process.exit(1); }
  console.warn('\n*** No DATABASE_URL: using a temporary in-memory database (data is lost on restart). For testing only. ***\n');
  const { newDb } = require('pg-mem');
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  pool = new Pool();
}
const q = (text, params) => pool.query(text, params);

async function migrate() {
  await q(`CREATE TABLE IF NOT EXISTS users(
    id SERIAL PRIMARY KEY, login_id TEXT UNIQUE NOT NULL, name TEXT, role TEXT NOT NULL,
    region TEXT, password_hash TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  // a region login can cover several regions: the full list is kept in users.regions (JSON); users.region is the first one
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS regions TEXT');
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS modules TEXT');
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS ws_all BOOLEAN NOT NULL DEFAULT FALSE'); // sees and fills every region's rows in Working Sheets // pages a region login may use (empty = all pages)
  await q(`CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value JSONB NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS notes(
    id SERIAL PRIMARY KEY, region TEXT NOT NULL, status TEXT NOT NULL, data JSONB NOT NULL,
    created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS priority(
    id SERIAL PRIMARY KEY, region TEXT NOT NULL, data JSONB NOT NULL, sort INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS prio_tasks(
    id SERIAL PRIMARY KEY, partner_id INTEGER NOT NULL, region TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0,
    data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS sales_sets(src TEXT PRIMARY KEY, meta JSONB NOT NULL, data BYTEA NOT NULL, uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS worksheets(
    id SERIAL PRIMARY KEY, title TEXT NOT NULL, meta JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS ws_rows(
    id SERIAL PRIMARY KEY, ws_id INTEGER NOT NULL REFERENCES worksheets(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
    region TEXT NOT NULL, country TEXT, data JSONB NOT NULL, updated_by TEXT, updated_at TIMESTAMPTZ)`);
  await q('CREATE INDEX IF NOT EXISTS ws_rows_ws ON ws_rows(ws_id, region)');
  await q('ALTER TABLE ws_rows ADD COLUMN IF NOT EXISTS added_by TEXT'); // rows the team added at the end of a sheet
  // Monthly Planner: one sheet per month, rows filled by the IB team, PPC, Finance and Logistics
  await q(`CREATE TABLE IF NOT EXISTS mp_months(ym TEXT PRIMARY KEY, fx NUMERIC NOT NULL DEFAULT 93, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS mp_rows(id SERIAL PRIMARY KEY, ym TEXT NOT NULL REFERENCES mp_months(ym) ON DELETE CASCADE, seq INTEGER NOT NULL, region TEXT NOT NULL, country TEXT NOT NULL,
    data JSONB NOT NULL DEFAULT '{}', hist JSONB NOT NULL DEFAULT '{}', carried TEXT, src_id INTEGER, created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_by TEXT, updated_at TIMESTAMPTZ)`);
  await q('CREATE INDEX IF NOT EXISTS mp_rows_ym ON mp_rows(ym, region)');
  // a month can be opened to the IB team for every column (December 2026: the IB team fills all columns)
  await q('ALTER TABLE mp_months ADD COLUMN IF NOT EXISTS ib_all BOOLEAN');
  // rows start as a draft with the IB user (Save) and reach admin and the other teams when submitted (Submit)
  await q('ALTER TABLE mp_rows ADD COLUMN IF NOT EXISTS status TEXT');
  await q('ALTER TABLE mp_rows ADD COLUMN IF NOT EXISTS submitted_by TEXT');
  await q('ALTER TABLE mp_rows ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ');
  await q("UPDATE mp_rows SET status='submitted' WHERE status IS NULL");
  await q("UPDATE mp_months SET ib_all = (ym <= '2026-12') WHERE ib_all IS NULL");
  await q('ALTER TABLE ws_rows ADD COLUMN IF NOT EXISTS fx JSONB');
  await q('ALTER TABLE ws_rows ADD COLUMN IF NOT EXISTS orow INTEGER');
  // other tabs of the uploaded workbook that the sheet's formulas use (e.g. Base, Settings) – kept so the formulas still work
  // phone reminders: one row per phone/browser that turned reminders on; push_log makes daily reminders go once a day
  await q(`CREATE TABLE IF NOT EXISTS push_subs(id SERIAL PRIMARY KEY, login_id TEXT NOT NULL, endpoint TEXT UNIQUE NOT NULL, data JSONB NOT NULL, device TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS push_log(day TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(day, kind))`);
  await q(`CREATE TABLE IF NOT EXISTS app_kv(k TEXT PRIMARY KEY, v JSONB NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS ws_ext(id SERIAL PRIMARY KEY, ws_id INTEGER NOT NULL REFERENCES worksheets(id) ON DELETE CASCADE, ord INTEGER NOT NULL, name TEXT NOT NULL, state TEXT, data JSONB)`);
  await q('CREATE INDEX IF NOT EXISTS ws_ext_ws ON ws_ext(ws_id)');
  await q(`CREATE TABLE IF NOT EXISTS fieldwork(
    id SERIAL PRIMARY KEY, region TEXT NOT NULL, data JSONB NOT NULL, created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS note_files(
    id SERIAL PRIMARY KEY, note_id INTEGER NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
    data BYTEA NOT NULL, uploaded_by TEXT, uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS price_approvals(
    id SERIAL PRIMARY KEY, kind TEXT NOT NULL, region TEXT NOT NULL, status TEXT NOT NULL, data JSONB NOT NULL,
    created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS pa_files(
    id SERIAL PRIMARY KEY, pa_id INTEGER NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
    data BYTEA NOT NULL, uploaded_by TEXT, uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
}

// Turn an old one-row-per-partner priority row (task/status in the row) into a partner + task line.
async function upgradePriority() {
  const rows = (await q('SELECT * FROM priority')).rows;
  for (const r of rows) {
    const d = parse(r.data);
    if (d.task === undefined && d.status === undefined) continue;
    const ups = [];
    if (d.prevStatus) ups.push({ on: d.prevOn || '2026-09-15', at: d.prevOn ? d.prevOn + 'T12:00:00.000Z' : '2026-09-15T12:00:00.000Z', text: d.prevStatus, by: d.updatedBy || 'Imported' });
    if (d.status) ups.push({ on: d.statusOn || '2026-10-29', at: d.statusOn ? d.statusOn + 'T12:00:00.000Z' : '2026-10-29T12:00:00.000Z', text: d.status, by: d.updatedBy || 'Imported' });
    const t = { task: d.task || 'General follow-up', tcd: /^\d{4}-\d{2}-\d{2}$/.test(d.tcd || '') ? d.tcd : '', tcdHistory: [], updates: ups, status: 'Open', createdAt: new Date().toISOString(), createdBy: 'Imported', updatedAt: ups.length ? ups[ups.length - 1].at : new Date().toISOString(), updatedBy: d.updatedBy || 'Imported' };
    const has = (await q('SELECT COUNT(*)::int AS n FROM prio_tasks WHERE partner_id=$1', [r.id])).rows[0].n;
    if (!has) await q('INSERT INTO prio_tasks(partner_id,region,sort,data) VALUES($1,$2,1,$3)', [r.id, r.region, JSON.stringify(t)]);
    const p = { country: d.country, priority: d.priority, type: d.type, partner: d.partner, value: d.value || '', createdAt: d.createdAt || new Date().toISOString(), createdBy: d.createdBy || 'Imported' };
    await q('UPDATE priority SET data=$1 WHERE id=$2', [JSON.stringify(p), r.id]);
  }
}

const newPassword = () => {
  const up = 'ABCDEFGHJKLMNPQRSTUVWXYZ', dg = '23456789', lo = 'abcdefghjkmnpqrstuvwxyz';
  const pick = (s, n) => Array.from(crypto.randomBytes(n), b => s[b % s.length]).join('');
  return pick(up, 4) + pick(dg, 4) + '@' + pick(lo, 2);
};

async function seed() {
  const u = await q('SELECT COUNT(*)::int AS n FROM users');
  if (u.rows[0].n === 0) {
    const login = (process.env.ADMIN_LOGIN || 'ADMIN').toUpperCase();
    let pw = process.env.ADMIN_PASSWORD;
    if (!pw) { pw = newPassword(); console.log(`\n*** First super-admin created. Login ID: ${login}  Password: ${pw}  (change it after signing in) ***\n`); }
    await q('INSERT INTO users(login_id,name,role,region,password_hash) VALUES($1,$2,$3,$4,$5)',
      [login, 'Super Admin', 'super', '', bcrypt.hashSync(pw, 11)]);
    console.log(`Super-admin "${login}" created.`);
  }
  const s = await q("SELECT key FROM settings WHERE key='regions'");
  if (!s.rows.length) {
    const reg = findSeed('regions.json') || { regions: [], countries: {}, classes: {} };
    await q("INSERT INTO settings(key,value) VALUES('regions',$1)", [JSON.stringify(reg)]);
    console.log('Region master loaded:', reg.regions.length, 'regions,', Object.keys(reg.countries).length, 'countries.');
  }
  const p = await q('SELECT COUNT(*)::int AS n FROM priority');
  const flag = await q("SELECT key FROM settings WHERE key='priority_seeded'");
  if (p.rows[0].n === 0 && !flag.rows.length) {
    const rows = findSeed('priority.json') || [];
    let i = 0;
    for (const r of rows) { i++; await q('INSERT INTO priority(region,data,sort) VALUES($1,$2,$3)', [r.region, JSON.stringify(r), i]); }
    await q("INSERT INTO settings(key,value) VALUES('priority_seeded','true')");
    console.log('Task sheet loaded:', rows.length, 'rows.');
  }
  await upgradePriority();
}

async function getSettings() {
  const r = await q("SELECT value FROM settings WHERE key='regions'");
  const v = r.rows[0] ? r.rows[0].value : { regions: [], countries: {}, classes: {} };
  return typeof v === 'string' ? JSON.parse(v) : v;
}
const parse = v => (typeof v === 'string' ? JSON.parse(v) : v);

// Find a seed file wherever it was uploaded (seed/, Seed/, top level, or one folder deeper).
const fs = require('fs');
function findSeed(name) {
  const tried = [];
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
    for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return path.join(dir, e.name);
    if (depth >= 3) return null;
    for (const e of entries) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const hit = walk(path.join(dir, e.name), depth + 1); if (hit) return hit;
    }
    return null;
  };
  const found = walk(__dirname, 0);
  if (!found) { console.error(`Seed file ${name} not found anywhere in ${__dirname}. Upload the seed folder to GitHub.`); return null; }
  console.log(`Using ${path.relative(__dirname, found)}`);
  tried.push(found);
  return JSON.parse(fs.readFileSync(found, 'utf8'));
}

/* ------------------------------------------------------------------ */
/* App & security                                                      */
/* ------------------------------------------------------------------ */
const app = express();
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      'script-src': ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com'],
      'script-src-attr': ["'unsafe-inline'"],
      'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      'font-src': ["'self'", 'https://fonts.gstatic.com', 'data:'],
      'img-src': ["'self'", 'data:', 'blob:'],
      'connect-src': ["'self'"],
      'manifest-src': ["'self'"],
      'worker-src': ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: '4mb' }));
app.use(cookieParser());

// Mutating API calls must come from our own page (custom header + same-site cookie).
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.get('X-Requested-With') !== 'aculife-ib') return res.status(403).json({ error: 'Forbidden' });
  next();
});
// Version of the web page files: an open browser tab compares it and reloads itself after a new deploy,
// so nobody keeps running an old page against the new server.
let APP_VER = '';
function appVer() {
  if (APP_VER) return APP_VER;
  try {
    const h = require('crypto').createHash('sha1');
    for (const f of [PAGE, WSE_FILE, FW_FILE, ENGINE_FILE]) if (f) h.update(fs.readFileSync(f));
    APP_VER = h.digest('hex').slice(0, 12);
  } catch (e) { APP_VER = 'x'; }
  return APP_VER;
}
app.use('/api', (req, res, next) => { res.setHeader('X-App-Ver', appVer()); next(); });

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' } });

const COOKIE = 'aib_sess';
async function auth(req, res, next) {
  const tok = req.cookies[COOKIE];
  if (!tok) return res.status(401).json({ error: 'Please sign in' });
  const r = await q(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=$1 AND s.expires_at>NOW()`, [hash(tok)]);
  const u = r.rows[0];
  if (!u || !u.active) return res.status(401).json({ error: 'Please sign in' });
  req.user = u;
  // "Stericon" login: only the pages ticked for it (Stericon sales data, its own notes, tasks, price approvals, field work)
  if (u.role === 'stericon') {
    const p = req.baseUrl + req.path; const mods = userMods(u); const hit = MOD_API.find(([re]) => re.test(p));
    const base = ['/api/me', '/api/me/password', '/api/logout', '/api/settings'].includes(p) || /^\/api\/push(\/|$)/.test(p);
    const ok = base || (hit && mods.includes(hit[1]) && (hit[1] !== 'sales-data' || ['/api/sales/meta', '/api/sales/view', '/api/sales/export.xlsx'].includes(p)));
    if (!ok && req.method === 'GET' && ['/api/notes', '/api/priority', '/api/fieldwork', '/api/pa', '/api/worksheets'].includes(p)) return res.json([]);
    if (!ok || (p === '/api/settings' && req.method !== 'GET')) return res.status(403).json({ error: 'This login does not have access to ' + (hit ? MOD_NAME[hit[1]] : 'this page') });
  }
  // PPC / Finance / Logistics logins use only the Monthly Planner
  if (MP_TEAMS.includes(u.role)) {
    const p = req.baseUrl + req.path;
    const ok = ['/api/me', '/api/me/password', '/api/logout', '/api/settings'].includes(p) || /^\/api\/(mp|push)(\/|$)/.test(p);
    if (req.method === 'GET' && ['/api/notes', '/api/priority', '/api/fieldwork', '/api/pa', '/api/worksheets'].includes(p)) return res.json([]);
    if (!ok || (p === '/api/settings' && req.method !== 'GET')) return res.status(403).json({ error: 'This login can only use the Monthly Planner' });
  }
  // a region login limited to some pages (e.g. "Working Sheets only") cannot use the others
  if (u.role === 'region' && ownMods(u) && ownMods(u).length) {
    const p = req.baseUrl + req.path; const mods = ownMods(u); let hit = MOD_API.find(([re]) => re.test(p));
    if (hit && hit[1] === 'working-sheets' && wsBook(req)) hit = null; // Review Sheet – open to every IB team login
    if (hit && !mods.includes(hit[1])) {
      if (req.method === 'GET' && ['/api/notes', '/api/priority', '/api/fieldwork', '/api/pa'].includes(p)) return res.json([]);
      return res.status(403).json({ error: `This login does not have access to ${MOD_NAME[hit[1]]}` });
    }
  }
  next();
}
const hash = t => crypto.createHash('sha256').update(t).digest('hex');
// pages of the portal, and the server addresses that belong to each
const MODS = ['approval-notes', 'priority-sheet', 'price-approval', 'sales-data', 'prt-data', 'field-work', 'working-sheets', 'monthly-planner', 'review-sheet'];
// Review Sheet: four books of Excel sheets that work like Working Sheets; the browser names the book in the X-WS-Book header
const WS_BOOKS = { sales: 'Sales Projections', ipd: 'IPD NPD', grid: 'Grid', dossier: 'Priority Dossier' };
const wsBook = req => { const b = String(req.get('X-WS-Book') || '').trim(); return WS_BOOKS[b] ? b : ''; };
const MP_TEAMS = ['ppc', 'finance', 'impexp', 'logistics']; // login types that work only in the Monthly Planner
const MOD_NAME = { 'approval-notes': 'Approval Notes', 'priority-sheet': 'Task Sheet', 'price-approval': 'Price Approval', 'sales-data': 'Sales Data', 'prt-data': 'PRT Data', 'field-work': 'Field Work', 'working-sheets': 'Working Sheets', 'monthly-planner': 'Monthly Planner', 'review-sheet': 'Review Sheet' };
const MOD_API = [[/^\/api\/notes(\/|$)/, 'approval-notes'], [/^\/api\/(priority|tasks)(\/|$)/, 'priority-sheet'], [/^\/api\/pa(\/|$)/, 'price-approval'], [/^\/api\/sales(\/|$)/, 'sales-data'], [/^\/api\/prt(\/|$)/, 'prt-data'], [/^\/api\/fieldwork(\/|$)/, 'field-work'], [/^\/api\/worksheets(\/|$)/, 'working-sheets'], [/^\/api\/mp(\/|$)/, 'monthly-planner']];
// pages a Stericon login can be given (each shows Stericon data / its own entries only); default = the first three
const STERI_MODS = ['approval-notes', 'priority-sheet', 'sales-data', 'price-approval', 'field-work'];
const STERI_DEF = ['approval-notes', 'priority-sheet', 'sales-data'];
const ownMods = u => { let m = null; try { m = JSON.parse(u.modules || 'null'); } catch (e) {} return Array.isArray(m) ? m.filter(x => MODS.includes(x)) : null; };
function userMods(u) {
  if (u.role === 'stericon') { const m = (ownMods(u) || []).filter(x => STERI_MODS.includes(x)); return m.length ? m : STERI_DEF.slice(); }
  if (MP_TEAMS.includes(u.role)) return ['monthly-planner'];
  if (u.role === 'region') { const m = ownMods(u); if (m && m.length) return [...m.filter(x => x !== 'review-sheet'), 'review-sheet']; }
  return MODS.slice();
}
const isAdmin = u => u.role === 'admin' || u.role === 'super';
const isSuper = u => u.role === 'super';
const wsAll = u => isAdmin(u) || (u.role === 'region' && !!u.ws_all); // full working sheet (all regions)
const userRegions = u => { let r = []; try { r = JSON.parse(u.regions || '[]'); } catch (e) {} if (!Array.isArray(r) || !r.length) r = u.region ? [u.region] : []; return r.map(String); };
async function regionsFor(u) {
  const all = (await getSettings()).regions;
  if (isAdmin(u) || u.role === 'stericon' || MP_TEAMS.includes(u.role)) return all;
  return userRegions(u).filter(r => all.includes(r));
}
// Record visibility for Approval Notes and Task Sheet:
// a Stericon login sees only what it created; region users never see Stericon logins' records; admins see all.
async function recordGate(u) {
  const regs = await regionsFor(u);
  const steri = isAdmin(u) || u.role === 'stericon' ? new Set() : new Set((await q("SELECT login_id FROM users WHERE role='stericon'")).rows.map(r => r.login_id));
  return (region, createdBy) => regs.includes(region) && (u.role === 'stericon' ? createdBy === u.login_id : isAdmin(u) || !steri.has(createdBy || ''));
}
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const str = (v, max = 2000) => String(v == null ? '' : v).slice(0, max).trim();

const RICH = {
  allowedTags: ['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
    'h1', 'h2', 'h3', 'h4', 'div', 'span', 'img', 'a', 'sub', 'sup', 'hr'],
  allowedAttributes: { td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'], img: ['src'], a: ['href', 'target', 'rel'] },
  allowedSchemes: ['http', 'https'],
  allowedSchemesByTag: { img: ['data'] },
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  transformTags: { a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }) },
  exclusiveFilter: f => f.tag === 'img' && !/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(f.attribs.src || '')
};
const rich = h => sanitizeHtml(String(h || ''), RICH).slice(0, 1500000);

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */
app.post('/api/login', loginLimiter, wrap(async (req, res) => {
  const login = str(req.body.loginId, 60).toUpperCase(), pw = String(req.body.password || '');
  const r = await q('SELECT * FROM users WHERE login_id=$1', [login]);
  const u = r.rows[0];
  const ok = u && bcrypt.compareSync(pw, u.password_hash);
  if (!ok) return bad(res, 'Wrong Login ID or password.', 401);
  if (!u.active) return bad(res, 'This Login ID is disabled. Contact the IB admin.', 403);
  const tok = crypto.randomBytes(32).toString('hex');
  await q("DELETE FROM sessions WHERE expires_at<NOW()");
  await q(`INSERT INTO sessions(token,user_id,expires_at) VALUES($1,$2,NOW() + INTERVAL '${SESSION_DAYS} days')`, [hash(tok), u.id]);
  res.cookie(COOKIE, tok, { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: SESSION_DAYS * 864e5 });
  res.json({ ok: true });
}));
app.post('/api/logout', wrap(async (req, res) => {
  const tok = req.cookies[COOKIE];
  if (tok) await q('DELETE FROM sessions WHERE token=$1', [hash(tok)]);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
}));
app.get('/api/me', auth, wrap(async (req, res) => {
  const u = req.user;
  res.json({ loginId: u.login_id, name: u.name, role: u.role, region: u.region, regions: await regionsFor(u), modules: userMods(u), wsAll: wsAll(u) });
}));
app.post('/api/me/password', auth, wrap(async (req, res) => {
  const cur = String(req.body.current || ''), nw = String(req.body.next || '');
  if (!bcrypt.compareSync(cur, req.user.password_hash)) return bad(res, 'Current password is wrong.');
  if (nw.length < 8) return bad(res, 'New password must be at least 8 characters.');
  await q('UPDATE users SET password_hash=$1 WHERE id=$2', [bcrypt.hashSync(nw, 11), req.user.id]);
  await q('DELETE FROM sessions WHERE user_id=$1 AND token<>$2', [req.user.id, hash(req.cookies[COOKIE])]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ */
/* Settings (regions & countries)                                      */
/* ------------------------------------------------------------------ */
app.get('/api/settings', auth, wrap(async (req, res) => res.json(await getSettings())));
app.put('/api/settings', auth, wrap(async (req, res) => {
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin can change regions.', 403);
  const b = req.body || {};
  const regions = (Array.isArray(b.regions) ? b.regions : []).map(x => str(x, 80)).filter(Boolean);
  const countries = {}, classes = {};
  for (const [c, r] of Object.entries(b.countries || {})) { const k = str(c, 80); if (k && regions.includes(r)) countries[k] = r; }
  for (const [c, v] of Object.entries(b.classes || {})) { const k = str(c, 80); if (countries[k]) classes[k] = str(v, 4); }
  await q("UPDATE settings SET value=$1 WHERE key='regions'", [JSON.stringify({ regions, countries, classes })]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ */
/* Approval notes                                                      */
/* ------------------------------------------------------------------ */
const NOTE_TEXT = ['subject', 'no', 'date', 'territory', 'preparedBy', 'department', 'claimValue', 'reviewer1', 'reviewer2', 'approver'];
const NOTE_RICH = ['objective', 'background', 'proposal'];
const noteOut = (r, files) => ({ ...parse(r.data), id: String(r.id), region: r.region, status: r.status, createdBy: r.created_by, files: files || [] });

async function nextNoteNo() {
  const y = new Date().getFullYear();
  const r = await q('SELECT data FROM notes');
  let max = 0;
  for (const row of r.rows) { const no = String(parse(row.data).no || ''); const m = /(\d+)$/.exec(no); if (m && no.includes(String(y))) max = Math.max(max, +m[1]); }
  return `AN/IB/${y}/${String(max + 1).padStart(3, '0')}`;
}

app.get('/api/notes', auth, wrap(async (req, res) => {
  const see = await recordGate(req.user);
  const r = await q('SELECT * FROM notes ORDER BY created_at DESC');
  const fs = (await q('SELECT id,note_id,filename,mime,size,uploaded_by,uploaded_at FROM note_files ORDER BY id')).rows;
  const by = {};
  for (const f of fs) (by[f.note_id] = by[f.note_id] || []).push({ id: String(f.id), filename: f.filename, mime: f.mime, size: f.size, by: f.uploaded_by, at: f.uploaded_at });
  res.json(r.rows.filter(x => see(x.region, x.created_by)).map(x => noteOut(x, by[x.id])));
}));

async function loadNote(req, res) {
  const r = await q('SELECT * FROM notes WHERE id=$1', [parseInt(req.params.id, 10) || 0]);
  const n = r.rows[0];
  if (!n || !(await recordGate(req.user))(n.region, n.created_by)) { bad(res, 'Note not found', 404); return null; }
  return n;
}
function cleanNote(body) {
  const o = {};
  for (const k of NOTE_TEXT) o[k] = str(body[k], k === 'subject' ? 300 : 200);
  for (const k of NOTE_RICH) o[k] = rich(body[k]);
  return o;
}

app.post('/api/notes', auth, wrap(async (req, res) => {
  const o = cleanNote(req.body || {});
  const settings = await getSettings();
  const region = settings.countries[o.territory];
  if (!o.subject) return bad(res, 'Subject is required');
  if (!region) return bad(res, 'Select a valid country');
  if (!(await regionsFor(req.user)).includes(region)) return bad(res, 'You cannot raise notes for that region', 403);
  const submit = !!req.body.submit;
  if (submit && !o.objective.replace(/<[^>]*>/g, '').trim()) return bad(res, 'Please fill in the Objective before submitting');
  if (!o.no) o.no = await nextNoteNo();
  const now = new Date().toISOString();
  o.trail = [{ action: submit ? 'Submitted for approval' : 'Created draft', by: req.user.login_id, at: now }];
  o.createdAt = now; o.updatedAt = now; o.updatedBy = req.user.login_id;
  const r = await q('INSERT INTO notes(region,status,data,created_by) VALUES($1,$2,$3,$4) RETURNING *',
    [region, submit ? 'Submitted' : 'Draft', JSON.stringify(o), req.user.login_id]);
  if (submit) pushEvent('noteSubmitted', r.rows[0], req.user);
  res.json(noteOut(r.rows[0]));
}));

app.put('/api/notes/:id', auth, wrap(async (req, res) => {
  const n = await loadNote(req, res); if (!n) return;
  if (!['Draft', 'Returned'].includes(n.status)) return bad(res, 'Only drafts or returned notes can be edited');
  if (n.created_by !== req.user.login_id && !isAdmin(req.user)) return bad(res, 'Only the person who raised this note can edit it', 403);
  const o = cleanNote(req.body || {});
  const settings = await getSettings();
  const region = settings.countries[o.territory];
  if (!o.subject) return bad(res, 'Subject is required');
  if (!region || !(await regionsFor(req.user)).includes(region)) return bad(res, 'Select a valid country in your region');
  const submit = !!req.body.submit;
  if (submit && !o.objective.replace(/<[^>]*>/g, '').trim()) return bad(res, 'Please fill in the Objective before submitting');
  const old = parse(n.data);
  const now = new Date().toISOString();
  const trail = [...(old.trail || [])];
  if (submit) trail.push({ action: 'Submitted for approval', by: req.user.login_id, at: now });
  const data = { ...old, ...o, no: o.no || old.no, trail, updatedAt: now, updatedBy: req.user.login_id };
  const status = submit ? 'Submitted' : n.status;
  const r = await q('UPDATE notes SET region=$1,status=$2,data=$3,updated_at=NOW() WHERE id=$4 RETURNING *', [region, status, JSON.stringify(data), n.id]);
  if (submit) pushEvent('noteSubmitted', r.rows[0], req.user);
  res.json(noteOut(r.rows[0]));
}));

app.delete('/api/notes/:id', auth, wrap(async (req, res) => {
  const n = await loadNote(req, res); if (!n) return;
  const own = n.created_by === req.user.login_id && ['Draft', 'Returned'].includes(n.status);
  if (!own && !isSuper(req.user)) return bad(res, 'You cannot delete this note', 403);
  await q('DELETE FROM note_files WHERE note_id=$1', [n.id]);
  await q('DELETE FROM notes WHERE id=$1', [n.id]);
  res.json({ ok: true });
}));

app.post('/api/notes/:id/action', auth, wrap(async (req, res) => {
  const n = await loadNote(req, res); if (!n) return;
  const a = str(req.body.action, 20), comment = str(req.body.comment, 2000);
  const data = parse(n.data); const now = new Date().toISOString(); let status, label;
  if (['approve', 'return', 'reject'].includes(a)) {
    if (!isAdmin(req.user)) return bad(res, 'Only an admin can approve', 403);
    if (n.status !== 'Submitted') return bad(res, 'This note is not waiting for approval');
    if (a !== 'approve' && !comment) return bad(res, 'Please add a comment');
    status = { approve: 'Approved', return: 'Returned', reject: 'Rejected' }[a];
    label = { approve: 'Approved', return: 'Returned for changes', reject: 'Rejected' }[a];
  } else if (a === 'final') {
    if (!isAdmin(req.user)) return bad(res, 'Only an admin can record final approval', 403);
    if (n.status !== 'Approved') return bad(res, 'Approve the note first');
    const cd = str(req.body.ceoDate, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cd)) return bad(res, 'Enter the CEO approval date');
    status = 'Final';
    const [y, m, d] = cd.split('-');
    label = `Finally approved (CEO paper approval dated ${d}-${m}-${y})`;
    data.ceoDate = cd; data.ceoRef = str(req.body.ceoRef, 100); data.ceoRemarks = comment;
  } else return bad(res, 'Unknown action');
  data.trail = [...(data.trail || []), { action: label, by: req.user.login_id, at: now, comment, step: status }];
  data.updatedAt = now; data.updatedBy = req.user.login_id;
  const r = await q('UPDATE notes SET status=$1,data=$2,updated_at=NOW() WHERE id=$3 RETURNING *', [status, JSON.stringify(data), n.id]);
  pushEvent('noteDecided', r.rows[0], req.user, { status, comment });
  res.json(noteOut(r.rows[0]));
}));

/* Signed scans on approval notes (stored in the database) */
const FILE_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
app.post('/api/notes/:id/files', auth, express.raw({ type: Object.keys(FILE_TYPES), limit: '15mb' }), wrap(async (req, res) => {
  const n = await loadNote(req, res); if (!n) return;
  // Any user who can see the note (its region, or an admin) may upload the signed scan.
  if (!['Approved', 'Final'].includes(n.status)) return bad(res, 'Upload the signed copy after the note is approved');
  const mime = (req.get('Content-Type') || '').split(';')[0].trim();
  if (!FILE_TYPES[mime] || !Buffer.isBuffer(req.body) || !req.body.length) return bad(res, 'Upload a PDF, JPG or PNG file');
  let fname = 'signed-copy.' + FILE_TYPES[mime];
  try { fname = decodeURIComponent(req.get('X-Filename') || fname); } catch (e) {}
  fname = fname.replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'signed-copy.' + FILE_TYPES[mime];
  await q('INSERT INTO note_files(note_id,filename,mime,size,data,uploaded_by) VALUES($1,$2,$3,$4,$5,$6)', [n.id, fname, mime, req.body.length, req.body, req.user.login_id]);
  const data = parse(n.data); const now = new Date().toISOString();
  data.trail = [...(data.trail || []), { action: `Signed copy uploaded: ${fname}`, by: req.user.login_id, at: now }];
  await q('UPDATE notes SET data=$1,updated_at=NOW() WHERE id=$2', [JSON.stringify(data), n.id]);
  pushEvent('noteScan', { ...n, data }, req.user, { fname });
  res.json({ ok: true });
}));
app.get('/api/notes/:id/files/:fid', auth, wrap(async (req, res) => {
  const n = await loadNote(req, res); if (!n) return;
  const f = (await q('SELECT * FROM note_files WHERE id=$1 AND note_id=$2', [parseInt(req.params.fid, 10) || 0, n.id])).rows[0];
  if (!f) return bad(res, 'File not found', 404);
  res.setHeader('Content-Type', FILE_TYPES[f.mime] ? f.mime : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${f.filename.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(f.data);
}));
app.delete('/api/notes/:id/files/:fid', auth, wrap(async (req, res) => {
  const n = await loadNote(req, res); if (!n) return;
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin can remove a signed copy', 403);
  const f = (await q('SELECT filename FROM note_files WHERE id=$1 AND note_id=$2', [parseInt(req.params.fid, 10) || 0, n.id])).rows[0];
  if (!f) return bad(res, 'File not found', 404);
  await q('DELETE FROM note_files WHERE id=$1', [parseInt(req.params.fid, 10)]);
  const data = parse(n.data);
  data.trail = [...(data.trail || []), { action: `Signed copy removed: ${f.filename}`, by: req.user.login_id, at: new Date().toISOString() }];
  await q('UPDATE notes SET data=$1 WHERE id=$2', [JSON.stringify(data), n.id]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ */
/* Price approvals: Trade (live), Price Changes and Tender (to come)   */
/* Same sign-off as approval notes: Submitted -> Approved (admin) -> Final (CEO, recorded by super-admin) */
/* ------------------------------------------------------------------ */
const PAE = require(findFile('pa-engine.js') || './pa-engine.js');
const paOut = (r, files) => ({ ...parse(r.data), id: String(r.id), kind: r.kind, region: r.region, status: r.status, createdBy: r.created_by, files: files || [] });
async function nextPaNo(kind) {
  const y = new Date().getFullYear(); const pre = `${PAE.KINDS[kind].prefix}/${y}/`;
  const r = await q('SELECT data FROM price_approvals WHERE kind=$1', [kind]); let max = 0;
  for (const row of r.rows) { const no = String(parse(row.data).no || ''); const m = /(\d+)$/.exec(no); if (m && no.startsWith(pre)) max = Math.max(max, +m[1]); }
  return pre + String(max + 1).padStart(3, '0');
}
function cleanPa(body, kind) {
  const o = { kind: ['change', 'tender', 'tenderc'].includes(kind) ? kind : 'trade' };
  const FIELDS = PAE.fieldsOf(o.kind), NUM = PAE.numOf(o.kind);
  for (const k of PAE.TEXT) o[k] = str(body[k], k === 'remarks' || k === 'termRemarks' ? 2000 : 300);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date)) o.date = '';
  for (const [k, list] of Object.entries(PAE.LISTS)) if (!list.includes(o[k])) o[k] = '';
  const nn = v => { const x = PAE.n(v); return x === null ? '' : x; };
  o.fx = nn(body.fx); o.freight = nn(body.freight);
  if (PAE.isTender(o.kind)) { o.dealType = 'Tender'; for (const k of PAE.pctOf(o.kind)) o[k] = nn(body[k]); }
  o.lines = (Array.isArray(body.lines) ? body.lines : []).slice(0, PAE.MAX_LINES).map(l => {
    const x = {}; l = l || {};
    for (const k of FIELDS) x[k] = NUM.includes(k) ? nn(l[k]) : str(l[k], k === 'generic' ? 250 : 80);
    for (const [k, list] of Object.entries(PAE.LINE_LISTS)) if (!list.includes(x[k])) x[k] = '';
    if (x.generic && PA_GEN.has(x.generic.toLowerCase())) { const g = PA_GEN.get(x.generic.toLowerCase()); x.generic = g[0]; if (g[1]) x.mfg = g[1]; if (g[2]) x.volume = g[2]; }
    return x;
  }).filter(PAE.lineUsed);
  return o;
}
// generic names with Mfg unit and volume (from the "Generic Name" sheet) – pa-generics.json
const PA_GEN = new Map();
try { for (const g of JSON.parse(fs.readFileSync(findFile('pa-generics.json'), 'utf8'))) PA_GEN.set(String(g[0]).toLowerCase(), g); } catch (e) { console.warn('pa-generics.json not found – generic list is empty'); }
function paCheck(o, submit) {
  if (!o.country) return 'Select the country';
  if (!o.distributor) return 'Enter the name of the distributor';
  if (submit) {
    const m = PAE.missing(o); if (m) return `Please fill: ${m}`;
    const bad_ = o.lines.findIndex(l => !PA_GEN.has(String(l.generic).toLowerCase()));
    if (PA_GEN.size && bad_ >= 0) return `Product ${bad_ + 1}: choose the generic name from the list`;
  }
  return '';
}
async function loadPa(req, res) {
  const r = await q('SELECT * FROM price_approvals WHERE id=$1', [parseInt(req.params.id, 10) || 0]);
  const n = r.rows[0];
  if (!n || !(await recordGate(req.user))(n.region, n.created_by)) { bad(res, 'Price approval not found', 404); return null; }
  return n;
}
app.get('/api/pa/generics', auth, (req, res) => { res.setHeader('Cache-Control', 'private, max-age=3600'); res.json([...PA_GEN.values()]); });
app.get('/api/pa', auth, wrap(async (req, res) => {
  const see = await recordGate(req.user);
  const r = await q('SELECT * FROM price_approvals ORDER BY created_at DESC');
  const fl = (await q('SELECT id,pa_id,filename,mime,size,uploaded_by,uploaded_at FROM pa_files ORDER BY id')).rows;
  const by = {}; for (const f of fl) (by[f.pa_id] = by[f.pa_id] || []).push({ id: String(f.id), filename: f.filename, mime: f.mime, size: f.size, by: f.uploaded_by, at: f.uploaded_at });
  res.json(r.rows.filter(x => see(x.region, x.created_by)).map(x => paOut(x, by[x.id])));
}));
app.post('/api/pa', auth, wrap(async (req, res) => {
  const kind = str(req.body.kind, 10);
  if (!PAE.KINDS[kind] || !PAE.KINDS[kind].ready) return bad(res, 'This price approval type is not available yet');
  const o = cleanPa(req.body || {}, kind); const submit = !!req.body.submit;
  const region = (await getSettings()).countries[o.country];
  if (!region) return bad(res, 'Select a valid country');
  if (!(await regionsFor(req.user)).includes(region)) return bad(res, 'You cannot raise price approvals for that country', 403);
  const err = paCheck(o, submit); if (err) return bad(res, err);
  o.no = await nextPaNo(kind);
  const now = new Date().toISOString();
  o.trail = [{ action: submit ? 'Submitted for approval' : 'Created draft', by: req.user.login_id, at: now }];
  o.createdAt = now; o.updatedAt = now; o.updatedBy = req.user.login_id;
  const r = await q('INSERT INTO price_approvals(kind,region,status,data,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *',
    [kind, region, submit ? 'Submitted' : 'Draft', JSON.stringify(o), req.user.login_id]);
  if (submit) pushEvent('paSubmitted', r.rows[0], req.user);
  res.json(paOut(r.rows[0]));
}));
app.put('/api/pa/:id', auth, wrap(async (req, res) => {
  const n = await loadPa(req, res); if (!n) return;
  if (!['Draft', 'Returned'].includes(n.status)) return bad(res, 'Only drafts or returned requests can be edited');
  if (n.created_by !== req.user.login_id && !isAdmin(req.user)) return bad(res, 'Only the person who raised this request can edit it', 403);
  const o = cleanPa(req.body || {}, n.kind); const submit = !!req.body.submit;
  const region = (await getSettings()).countries[o.country];
  if (!region || !(await regionsFor(req.user)).includes(region)) return bad(res, 'Select a valid country in your region');
  const err = paCheck(o, submit); if (err) return bad(res, err);
  const old = parse(n.data); const now = new Date().toISOString(); const trail = [...(old.trail || [])];
  if (submit) trail.push({ action: 'Submitted for approval', by: req.user.login_id, at: now });
  const data = { ...old, ...o, no: old.no, trail, updatedAt: now, updatedBy: req.user.login_id };
  const r = await q('UPDATE price_approvals SET region=$1,status=$2,data=$3,updated_at=NOW() WHERE id=$4 RETURNING *', [region, submit ? 'Submitted' : n.status, JSON.stringify(data), n.id]);
  if (submit) pushEvent('paSubmitted', r.rows[0], req.user);
  res.json(paOut(r.rows[0]));
}));
app.delete('/api/pa/:id', auth, wrap(async (req, res) => {
  const n = await loadPa(req, res); if (!n) return;
  const own = n.created_by === req.user.login_id && ['Draft', 'Returned'].includes(n.status);
  if (!own && !isSuper(req.user)) return bad(res, 'You cannot delete this request', 403);
  await q('DELETE FROM pa_files WHERE pa_id=$1', [n.id]); await q('DELETE FROM price_approvals WHERE id=$1', [n.id]);
  res.json({ ok: true });
}));
app.post('/api/pa/:id/action', auth, wrap(async (req, res) => {
  const n = await loadPa(req, res); if (!n) return;
  const a = str(req.body.action, 20), comment = str(req.body.comment, 2000);
  const data = parse(n.data); const now = new Date().toISOString(); let status, label;
  if (['approve', 'return', 'reject'].includes(a)) {
    if (!isAdmin(req.user)) return bad(res, 'Only an admin can approve', 403);
    if (n.status !== 'Submitted') return bad(res, 'This request is not waiting for approval');
    if (a !== 'approve' && !comment) return bad(res, 'Please add a comment');
    status = { approve: 'Approved', return: 'Returned', reject: 'Rejected' }[a];
    label = { approve: 'Approved', return: 'Returned for changes', reject: 'Rejected' }[a];
  } else if (a === 'final') {
    if (!isAdmin(req.user)) return bad(res, 'Only an admin can record final approval', 403);
    if (n.status !== 'Approved') return bad(res, 'Approve the request first');
    const cd = str(req.body.ceoDate, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cd)) return bad(res, 'Enter the CEO approval date');
    const [y, m, d] = cd.split('-'); status = 'Final';
    label = `Finally approved (CEO approval dated ${d}-${m}-${y})`;
    data.ceoDate = cd; data.ceoRef = str(req.body.ceoRef, 100); data.ceoRemarks = comment;
  } else return bad(res, 'Unknown action');
  data.trail = [...(data.trail || []), { action: label, by: req.user.login_id, at: now, comment, step: status }];
  data.updatedAt = now; data.updatedBy = req.user.login_id;
  const r = await q('UPDATE price_approvals SET status=$1,data=$2,updated_at=NOW() WHERE id=$3 RETURNING *', [status, JSON.stringify(data), n.id]);
  pushEvent('paDecided', r.rows[0], req.user, { status, comment });
  res.json(paOut(r.rows[0]));
}));
// Print: the request filled into the Excel format (pa-trade-template.xlsx)
const PA_STATUS = { Draft: 'Draft', Submitted: 'Pending approval', Approved: 'Approved', Final: 'Finally approved (CEO)', Returned: 'Returned for changes', Rejected: 'Rejected' };
app.get('/api/pa/:id/xlsx', auth, wrap(async (req, res) => {
  const n = await loadPa(req, res); if (!n) return;
  const tpl = findFile(`pa-${n.kind}-template.xlsx`);
  if (!tpl) return bad(res, `The Excel format pa-${n.kind}-template.xlsx is missing on the server – upload it with the other portal files`, 500);
  const d = parse(n.data);
  const ap = [...(d.trail || [])].reverse().find(t => t.step === 'Final' || t.step === 'Approved');
  const buf = await PAE.toXlsx(require('exceljs'), fs.readFileSync(tpl), d, { no: d.no, status: PA_STATUS[n.status] || n.status, approved: ap ? `${ap.action} by ${ap.by} on ${String(ap.at).slice(0, 10).split('-').reverse().join('-')}` : '' });
  const name = `${String(d.no || 'Price-Approval').replace(/[^\w-]+/g, '-')}_${String(d.distributor || '').replace(/[^\w-]+/g, '-').slice(0, 40)}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(Buffer.from(buf));
}));
// Signed copies (any user who can see the request may upload once it is approved)
app.post('/api/pa/:id/files', auth, express.raw({ type: Object.keys(FILE_TYPES), limit: '15mb' }), wrap(async (req, res) => {
  const n = await loadPa(req, res); if (!n) return;
  if (!['Approved', 'Final'].includes(n.status)) return bad(res, 'Upload the signed copy after the request is approved');
  const mime = (req.get('Content-Type') || '').split(';')[0].trim();
  if (!FILE_TYPES[mime] || !Buffer.isBuffer(req.body) || !req.body.length) return bad(res, 'Upload a PDF, JPG or PNG file');
  let fname = 'signed-copy.' + FILE_TYPES[mime];
  try { fname = decodeURIComponent(req.get('X-Filename') || fname); } catch (e) {}
  fname = fname.replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'signed-copy.' + FILE_TYPES[mime];
  await q('INSERT INTO pa_files(pa_id,filename,mime,size,data,uploaded_by) VALUES($1,$2,$3,$4,$5,$6)', [n.id, fname, mime, req.body.length, req.body, req.user.login_id]);
  const data = parse(n.data);
  data.trail = [...(data.trail || []), { action: `Signed copy uploaded: ${fname}`, by: req.user.login_id, at: new Date().toISOString() }];
  await q('UPDATE price_approvals SET data=$1,updated_at=NOW() WHERE id=$2', [JSON.stringify(data), n.id]);
  pushEvent('paScan', { ...n, data }, req.user, { fname });
  res.json({ ok: true });
}));
app.get('/api/pa/:id/files/:fid', auth, wrap(async (req, res) => {
  const n = await loadPa(req, res); if (!n) return;
  const f = (await q('SELECT * FROM pa_files WHERE id=$1 AND pa_id=$2', [parseInt(req.params.fid, 10) || 0, n.id])).rows[0];
  if (!f) return bad(res, 'File not found', 404);
  res.setHeader('Content-Type', FILE_TYPES[f.mime] ? f.mime : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${f.filename.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(f.data);
}));
app.delete('/api/pa/:id/files/:fid', auth, wrap(async (req, res) => {
  const n = await loadPa(req, res); if (!n) return;
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin can remove a signed copy', 403);
  const f = (await q('SELECT filename FROM pa_files WHERE id=$1 AND pa_id=$2', [parseInt(req.params.fid, 10) || 0, n.id])).rows[0];
  if (!f) return bad(res, 'File not found', 404);
  await q('DELETE FROM pa_files WHERE id=$1', [parseInt(req.params.fid, 10)]);
  const data = parse(n.data);
  data.trail = [...(data.trail || []), { action: `Signed copy removed: ${f.filename}`, by: req.user.login_id, at: new Date().toISOString() }];
  await q('UPDATE price_approvals SET data=$1 WHERE id=$2', [JSON.stringify(data), n.id]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ */
/* Task sheet (formerly Priority sheet): partners (distributor / RA) with task lines         */
/* ------------------------------------------------------------------ */
const PARTNER = ['country', 'priority', 'type', 'partner', 'value'];
const istDate = (d = new Date()) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const taskOut = r => ({ ...parse(r.data), id: String(r.id), partnerId: String(r.partner_id), sort: r.sort });

async function partnersFor(user, regionFilter) {
  const see = await recordGate(user);
  const ps = (await q('SELECT * FROM priority ORDER BY sort, id')).rows.filter(x => see(x.region, parse(x.data).createdBy) && (!regionFilter || x.region === regionFilter));
  const ts = (await q('SELECT * FROM prio_tasks ORDER BY sort, id')).rows;
  const by = {};
  for (const t of ts) (by[t.partner_id] = by[t.partner_id] || []).push(taskOut(t));
  return ps.map(p => ({ ...parse(p.data), id: String(p.id), region: p.region, order: p.sort, tasks: by[p.id] || [] }));
}
app.get('/api/priority', auth, wrap(async (req, res) => res.json(await partnersFor(req.user))));

async function partnerBody(req, res) {
  const b = req.body || {}; const o = {};
  for (const k of PARTNER) o[k] = str(b[k], 200);
  if (!['VH', 'H', 'M'].includes(o.priority)) o.priority = 'M';
  if (!['Distributor', 'RA'].includes(o.type)) o.type = 'Distributor';
  const region = (await getSettings()).countries[o.country];
  if (!o.partner || !region) { bad(res, 'Country and distributor / RA name are required'); return null; }
  if (!(await regionsFor(req.user)).includes(region)) { bad(res, 'You cannot add rows in that region', 403); return null; }
  return { region, o };
}
function newTask(b, user) {
  const now = new Date().toISOString();
  const t = { task: str(b.task, 3000), tcd: isDate(b.tcd) ? b.tcd : '', tcdHistory: [], updates: [], status: 'Open', createdAt: now, createdBy: user.login_id, updatedAt: now, updatedBy: user.login_id };
  const up = str(b.update, 5000);
  if (up) t.updates.push({ on: istDate(), at: now, text: up, by: user.login_id });
  return t;
}
app.post('/api/priority', auth, wrap(async (req, res) => {
  const x = await partnerBody(req, res); if (!x) return;
  const data = { ...x.o, createdAt: new Date().toISOString(), createdBy: req.user.login_id };
  const r = await q('INSERT INTO priority(region,data,sort) VALUES($1,$2,(SELECT COALESCE(MAX(sort),0)+1 FROM priority)) RETURNING id', [x.region, JSON.stringify(data)]);
  const pid = r.rows[0].id; let i = 0;
  for (const t of (Array.isArray(req.body.tasks) ? req.body.tasks : []).slice(0, 50)) {
    if (!str(t.task)) continue;
    await q('INSERT INTO prio_tasks(partner_id,region,sort,data) VALUES($1,$2,$3,$4)', [pid, x.region, ++i, JSON.stringify(newTask(t, req.user))]);
  }
  res.json({ ok: true, id: String(pid) });
}));
async function loadPartner(req, res, id) {
  const r = await q('SELECT * FROM priority WHERE id=$1', [parseInt(id, 10) || 0]);
  const p = r.rows[0];
  if (!p || !(await recordGate(req.user))(p.region, parse(p.data).createdBy)) { bad(res, 'Distributor / RA not found', 404); return null; }
  return p;
}
app.put('/api/priority/:id', auth, wrap(async (req, res) => {
  const p = await loadPartner(req, res, req.params.id); if (!p) return;
  const x = await partnerBody(req, res); if (!x) return;
  const data = { ...parse(p.data), ...x.o, updatedAt: new Date().toISOString(), updatedBy: req.user.login_id };
  await q('UPDATE priority SET region=$1,data=$2,updated_at=NOW() WHERE id=$3', [x.region, JSON.stringify(data), p.id]);
  await q('UPDATE prio_tasks SET region=$1 WHERE partner_id=$2', [x.region, p.id]);
  res.json({ ok: true });
}));
app.delete('/api/priority/:id', auth, wrap(async (req, res) => {
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can delete a distributor / RA', 403);
  const p = await loadPartner(req, res, req.params.id); if (!p) return;
  await q('DELETE FROM prio_tasks WHERE partner_id=$1', [p.id]);
  await q('DELETE FROM priority WHERE id=$1', [p.id]);
  res.json({ ok: true });
}));
app.post('/api/priority/:id/tasks', auth, wrap(async (req, res) => {
  const p = await loadPartner(req, res, req.params.id); if (!p) return;
  if (!str(req.body.task)) return bad(res, 'Enter the task');
  await q('INSERT INTO prio_tasks(partner_id,region,sort,data) VALUES($1,$2,(SELECT COALESCE(MAX(sort),0)+1 FROM prio_tasks WHERE partner_id=$1),$3)',
    [p.id, p.region, JSON.stringify(newTask(req.body, req.user))]);
  res.json({ ok: true });
}));
async function loadTask(req, res, id) {
  const r = await q('SELECT * FROM prio_tasks WHERE id=$1', [parseInt(id, 10) || 0]);
  const t = r.rows[0];
  const tp = t && (await q('SELECT data FROM priority WHERE id=$1', [t.partner_id])).rows[0];
  if (!t || !tp || !(await recordGate(req.user))(t.region, parse(tp.data).createdBy)) { bad(res, 'Task not found', 404); return null; }
  return t;
}
// Apply an edit / daily update to a task. Old TCD is kept in tcdHistory.
function applyTask(old, b, user) {
  const now = new Date().toISOString(); const t = { ...old, tcdHistory: [...(old.tcdHistory || [])], updates: [...(old.updates || [])] };
  if (b.task !== undefined && str(b.task)) t.task = str(b.task, 3000);
  if (b.tcd !== undefined && isDate(b.tcd) && b.tcd !== old.tcd) {
    if (old.tcd) t.tcdHistory.push({ tcd: old.tcd, changedOn: istDate(), at: now, by: user.login_id, reason: str(b.tcdReason, 500) });
    t.tcd = b.tcd;
  }
  if (b.status !== undefined && ['Open', 'Done', 'On hold'].includes(b.status) && b.status !== old.status) {
    t.status = b.status;
    t.updates.push({ on: istDate(), at: now, text: `Status changed to ${b.status}`, by: user.login_id, system: true });
  }
  const up = str(b.update, 5000);
  if (up) t.updates.push({ on: istDate(), at: now, text: up, by: user.login_id });
  if (t.updates.length > 400) t.updates = t.updates.slice(-400);
  t.updatedAt = now; t.updatedBy = user.login_id;
  return t;
}
app.put('/api/tasks/:id', auth, wrap(async (req, res) => {
  const t = await loadTask(req, res, req.params.id); if (!t) return;
  const nt = applyTask(parse(t.data), req.body || {}, req.user);
  await q('UPDATE prio_tasks SET data=$1,updated_at=NOW() WHERE id=$2', [JSON.stringify(nt), t.id]);
  res.json({ ok: true });
}));
app.delete('/api/tasks/:id', auth, wrap(async (req, res) => {
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can delete a task', 403);
  const t = await loadTask(req, res, req.params.id); if (!t) return;
  await q('DELETE FROM prio_tasks WHERE id=$1', [t.id]);
  res.json({ ok: true });
}));
// Daily update: many tasks in one save.
app.post('/api/tasks/daily', auth, wrap(async (req, res) => {
  const items = (Array.isArray(req.body.items) ? req.body.items : []).slice(0, 500);
  const gate = await recordGate(req.user);
  let n = 0;
  for (const it of items) {
    const r = await q('SELECT * FROM prio_tasks WHERE id=$1', [parseInt(it.id, 10) || 0]);
    const t = r.rows[0];
    const tp = t && (await q('SELECT data FROM priority WHERE id=$1', [t.partner_id])).rows[0];
    if (!t || !tp || !gate(t.region, parse(tp.data).createdBy)) continue;
    const b = { update: it.update, tcd: it.tcd, tcdReason: it.tcdReason, status: it.status };
    if (!str(b.update) && !(isDate(b.tcd) && b.tcd !== parse(t.data).tcd) && !(b.status && b.status !== parse(t.data).status)) continue;
    await q('UPDATE prio_tasks SET data=$1,updated_at=NOW() WHERE id=$2', [JSON.stringify(applyTask(parse(t.data), b, req.user)), t.id]);
    n++;
  }
  res.json({ ok: true, saved: n });
}));

/* Excel export – one sheet per region, plus a summary */
app.get('/api/priority/export.xlsx', auth, wrap(async (req, res) => {
  const ExcelJS = require('exceljs');
  const want = str(req.query.region, 80);
  const regs = await regionsFor(req.user);
  if (want && want !== 'ALL' && !regs.includes(want)) return bad(res, 'Not allowed', 403);
  const partners = await partnersFor(req.user, want && want !== 'ALL' ? want : null);
  const settings = await getSettings();
  const today = istDate();
  const dmy = s => (isDate(s) ? `${s.slice(8, 10)}-${s.slice(5, 7)}-${s.slice(0, 4)}` : '');
  const wb = new ExcelJS.Workbook(); wb.creator = 'Aculife-IB Portal'; wb.created = new Date();
  const NAVY = 'FF0B2A4A', PR = { VH: 'FFC0392B', H: 'FFD68910', M: 'FF2E86C1' };
  const head = (ws, cols) => {
    ws.columns = cols.map(([header, key, width]) => ({ header, key, width }));
    const r = ws.getRow(1);
    r.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; c.alignment = { vertical: 'middle', wrapText: true }; });
    r.height = 30; ws.views = [{ state: 'frozen', ySplit: 1 }];
  };
  const regionList = [...new Set(partners.map(p => p.region))].sort();
  // Summary
  const sum = wb.addWorksheet('Summary');
  head(sum, [['Region', 'region', 22], ['Distributors / RA', 'p', 16], ['Open tasks', 'open', 12], ['Done', 'done', 10], ['Updated today', 'upd', 15], ['Not updated today', 'notupd', 18], ['TCD overdue', 'over', 13]]);
  for (const rg of regionList) {
    const ps = partners.filter(p => p.region === rg); const ts = ps.flatMap(p => p.tasks); const open = ts.filter(t => t.status !== 'Done');
    const upd = open.filter(t => (t.updates || []).some(u => u.on === today && !u.system)).length;
    sum.addRow({ region: rg, p: ps.length, open: open.length, done: ts.length - open.length, upd, notupd: open.length - upd, over: open.filter(t => t.tcd && t.tcd < today).length });
  }
  sum.addRow({}); sum.addRow({ region: `Downloaded ${dmy(today)} by ${req.user.login_id}` }).font = { italic: true, color: { argb: 'FF777777' } };
  sum.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  for (const rg of regionList) {
    const ws = wb.addWorksheet(rg.replace(/[\\\/\?\*\[\]:]/g, ' ').slice(0, 31));
    head(ws, [['Country', 'country', 14], ['Class', 'cls', 7], ['Priority', 'priority', 9], ['Distributor / RA', 'type', 12], ['Name', 'partner', 22], ['Business value (USD Lac)', 'value', 12],
      ['#', 'n', 5], ['Task', 'task', 40], ['Current TCD', 'tcd', 13], ['Previous TCD(s)', 'prevTcd', 22], ['Latest update on', 'lastOn', 13], ['Latest update', 'last', 50],
      ['Previous update on', 'prevOn', 13], ['Previous update', 'prev', 40], ['Status', 'status', 10], ['Updated today', 'today', 10], ['Last updated by', 'by', 16]]);
    for (const p of partners.filter(x => x.region === rg)) {
      const tasks = p.tasks.length ? p.tasks : [{ task: '', updates: [], tcdHistory: [] }];
      const first = ws.rowCount + 1;
      tasks.forEach((t, i) => {
        const ups = (t.updates || []).filter(u => !u.system); const last = ups[ups.length - 1], prev = ups[ups.length - 2];
        const row = ws.addRow({ country: p.country, cls: settings.classes?.[p.country] || '', priority: p.priority, type: p.type, partner: p.partner, value: p.value, n: t.task ? i + 1 : '',
          task: t.task, tcd: dmy(t.tcd), prevTcd: (t.tcdHistory || []).map(h => dmy(h.tcd) + (h.reason ? ` (${h.reason})` : '')).reverse().join('\n'),
          lastOn: last ? dmy(last.on) : '', last: last ? last.text : '', prevOn: prev ? dmy(prev.on) : '', prev: prev ? prev.text : '',
          status: t.task ? (t.status || 'Open') : '', today: t.task && t.status !== 'Done' ? (ups.some(u => u.on === today) ? 'Yes' : 'No') : '', by: t.updatedBy || '' });
        row.alignment = { vertical: 'top', wrapText: true };
        row.eachCell({ includeEmpty: true }, c => { c.border = { top: { style: 'thin', color: { argb: 'FFBFC7D1' } }, bottom: { style: 'thin', color: { argb: 'FFBFC7D1' } }, left: { style: 'thin', color: { argb: 'FFBFC7D1' } }, right: { style: 'thin', color: { argb: 'FFBFC7D1' } } }; });
        if (t.tcd && t.tcd < today && t.status !== 'Done') row.getCell('tcd').font = { bold: true, color: { argb: 'FFC0392B' } };
        if (row.getCell('today').value === 'No') row.getCell('today').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDEBD0' } };
        if (row.getCell('today').value === 'Yes') row.getCell('today').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD5F5E3' } };
        row.getCell('prevTcd').font = { color: { argb: 'FF7F8C8D' }, strike: false };
      });
      const lastRow = ws.rowCount;
      const pc = ws.getRow(first).getCell('priority');
      pc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PR[p.priority] || PR.M } }; pc.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      ws.getRow(first).getCell('partner').font = { bold: true };
      if (lastRow > first) for (const k of ['country', 'cls', 'priority', 'type', 'partner', 'value']) {
        const col = ws.getColumn(k).number; ws.mergeCells(first, col, lastRow, col);
      }
    }
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 17 } };
    ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  }
  if (!regionList.length) wb.addWorksheet('No data').addRow(['No priority rows for this selection.']);
  const name = `Aculife-IB_Task_Sheet_${want && want !== 'ALL' ? want.replace(/\s+/g, '_') : 'All_Regions'}_${today}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  await wb.xlsx.write(res); res.end();
}));

/* ------------------------------------------------------------------ */
/* Working Sheets – admin uploads any Excel; each region fills its rows */
/* ------------------------------------------------------------------ */
const WS_PARSED = new Map(); // token -> { at, file, sheets:[{name, rows:[[...]]}] }
const wsCell = v => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return isNaN(v) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') { if ('result' in v) return wsCell(v.result); if (v.richText) return v.richText.map(t => t.text).join(''); if ('text' in v) return String(v.text); if (v.error) return ''; return ''; }
  if (typeof v === 'number') return Math.round(v * 1e6) / 1e6;
  return String(v).slice(0, 2000);
};
const wnorm = s => String(s == null ? '' : s).toUpperCase().replace(/\s+/g, ' ').trim();
function wsGuessHeader(rows) { if (WSE) return WSE.guessHeader(rows); for (let i = 0; i < Math.min(rows.length, 15); i++) { if ((rows[i] || []).filter(x => x !== '' && x !== null).length >= 2) return i; } return 0; }
const wsFilled = v => v !== '' && v !== null && v !== undefined;
// Formulas are handled by the shared Working Sheets engine (public/worksheet-engine.js)
const WSE_FILE = findFile('worksheet-engine.js');
let WSE = null; try { WSE = WSE_FILE ? require(WSE_FILE) : null; } catch (e) { console.error('worksheet-engine.js could not be loaded', e.message); }
if (!WSE) console.error('worksheet-engine.js not found – upload public/worksheet-engine.js to GitHub. Working Sheets will not keep formulas.');
// tolerant name key: accents, case, punctuation, "&"/"and", "Republic"/"Rep." and "The" ignored
const wsKey = s => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/&/g, ' AND ')
  .replace(/\bREPUBLICA?\b|\bREP\b\.?/g, 'REP').replace(/\bTHE\b/g, '').replace(/[^A-Z0-9]/g, '');
function wsMapper(st) {
  const regs = {}; st.regions.forEach(r => { regs[wsKey(r)] = r; });
  const ctys = {}; Object.entries(st.countries).forEach(([c, r]) => { ctys[wsKey(c)] = r; });
  const ck = Object.keys(ctys);
  const ALIAS = { REPDOMINICANA: 'DOMINICANREP', DOMINICANA: 'DOMINICANREP', TRINIDADTOBAGO: 'TRINIDADANDTOBAGO', BRASIL: 'BRAZIL', COTEDIVOIRE: 'IVORYCOAST', IVORYCOAST: 'COTEDIVOIRE',
    PAPUANEWGUINEA: 'PNG', DRC: 'DRCONGO', USA: 'UNITEDSTATES', UK: 'UNITEDKINGDOM', UAE: 'UNITEDARABEMIRATES', KSA: 'SAUDIARABIA' };
  const country = v => { const k = wsKey(v); if (!k) return ''; if (ctys[k]) return ctys[k]; if (ALIAS[k] && ctys[ALIAS[k]]) return ctys[ALIAS[k]];
    if (k.length >= 5) { const hits = ck.filter(x => x.length >= 5 && (x.startsWith(k) || k.startsWith(x))); const rs = [...new Set(hits.map(x => ctys[x]))]; if (rs.length === 1) return rs[0]; }
    return ''; };
  const RALIAS = { GLOBALINSTITUTION: 'GLOBALAID', GI: 'GLOBALAID', FWA: 'FRENCHWESTAFRICA', SEA: 'SOUTHEASTASIA' };
  const region = v => { const k = wsKey(v); return regs[k] || (RALIAS[k] && regs[RALIAS[k]]) || ''; };
  return { country, region };
}
// every tab of a workbook (hidden ones too, as formulas may use them): values, formulas, number formats, widths
async function wsReadBook(buffer) {
  const ExcelJS = require('exceljs'); const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheets = [];
  wb.eachSheet(ws => {
    const rows = []; const fx = {}; const fmt = {}; const maxC = Math.min(ws.columnCount || 0, 200);
    ws.eachRow({ includeEmpty: true }, (row, n) => { if (n > 20001) return; const a = [];
      for (let c = 1; c <= maxC; c++) {
        const cell = row.getCell(c); const v = cell.value;
        // ExcelJS drops a formula's saved result when it is 0 – read it from the cell's own data instead
        let shown = wsCell(v);
        if (cell.type === ExcelJS.ValueType.Formula && shown === '' && cell.model && cell.model.result !== undefined && cell.model.result !== null) shown = wsCell(cell.model.result);
        a.push(shown);
        let f = null; try { f = cell.formula || (v && typeof v === 'object' && v.formula) || null; } catch (e) { f = null; }
        if (f) { (fx[n - 1] = fx[n - 1] || {})[c - 1] = String(f).slice(0, 1000); }
        if (n <= 60 && cell.numFmt && cell.numFmt !== 'General') (fmt[n - 1] = fmt[n - 1] || {})[c - 1] = cell.numFmt;
      }
      while (a.length && a[a.length - 1] === '' && !(fx[n - 1] && fx[n - 1][a.length - 1])) a.pop();
      rows[n - 1] = a; });
    for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
    const widths = []; for (let c = 1; c <= maxC; c++) { const w = ws.getColumn(c).width; widths.push(w ? Math.min(60, Math.round(w)) : null); }
    sheets.push({ name: ws.name, state: ws.state || 'visible', rows, fx, fmt, widths });
  });
  return sheets;
}
// names of the other tabs a formula points to (upper case)
function wsSheetRefs(f) {
  const out = new Set(); const s = String(f).replace(/"(?:[^"]|"")*"/g, ''); const re = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!/g; let m;
  while ((m = re.exec(s))) out.add((m[1] ? m[1].replace(/''/g, "'") : m[2]).toUpperCase());
  return out;
}
// the tabs the main sheet's formulas use, directly or through each other
function wsPickTabs(sheets, mainName, formulas) {
  const byName = new Map(sheets.map(x => [x.name.toUpperCase(), x])); const main = String(mainName || '').toUpperCase();
  const want = new Set(); const queue = []; const missing = new Set();
  const add = f => { for (const n of wsSheetRefs(f)) { if (n === main || want.has(n)) continue; if (byName.has(n)) { want.add(n); queue.push(byName.get(n)); } else missing.add(n); } };
  for (const f of formulas) add(f);
  while (queue.length) { const x = queue.shift(); for (const r of Object.values(x.fx || {})) for (const f of Object.values(r)) add(f); }
  return { tabs: sheets.filter(x => want.has(x.name.toUpperCase())), missing: [...missing] };
}
async function wsSaveTabs(wsId, tabs) {
  await q('DELETE FROM ws_ext WHERE ws_id=$1', [wsId]); let cells = 0; const kept = [];
  for (const [k, t] of tabs.entries()) {
    const n = t.rows.reduce((a, r) => a + r.length, 0); if (cells + n > 1500000) continue; cells += n;
    await q('INSERT INTO ws_ext(ws_id,ord,name,state,data) VALUES($1,$2,$3,$4,$5)', [wsId, k, t.name, t.state || 'visible', JSON.stringify({ rows: t.rows, fx: t.fx, fmt: t.fmt, widths: t.widths })]);
    kept.push(t.name);
  }
  return kept;
}
async function wsLoadTabs(wsId) { return (await q('SELECT name,state,data FROM ws_ext WHERE ws_id=$1 ORDER BY ord', [wsId])).rows.map(r => ({ name: r.name, state: r.state, ...parse(r.data) })); }
// values of single cells on other tabs used by the formulas (e.g. Settings!$B$4), so the portal can calculate live
async function wsExtVals(wsId, formulas) {
  const want = new Map(); const re = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!\$?([A-Z]{1,3})\$?(\d+)(?![A-Za-z0-9_(:])/g;
  for (const f of formulas) { const s = String(f).split(/("(?:[^"]|"")*")/).filter((_, i) => i % 2 === 0).join(' '); let m; re.lastIndex = 0;
    while ((m = re.exec(s))) { if (m.index > 0 && s[m.index - 1] === ':') continue; const sh = (m[1] ? m[1].replace(/''/g, "'") : m[2]).toUpperCase(); want.set(`${sh}!${m[3]}${m[4]}`, { sh, c: m[3], r: +m[4] }); if (want.size > 500) break; } }
  if (!want.size) return null;
  const tabs = (await q('SELECT name,data FROM ws_ext WHERE ws_id=$1 AND UPPER(name) = ANY($2)', [wsId, [...new Set([...want.values()].map(x => x.sh))]])).rows;
  if (!tabs.length) return null;
  const by = new Map(tabs.map(t => [t.name.toUpperCase(), parse(t.data)])); const out = {};
  for (const [k, x] of want) { const t = by.get(x.sh); if (!t) continue; const row = t.rows[x.r - 1] || []; const v = row[WSE ? WSE.colN(x.c) : 0]; out[k] = v === undefined ? '' : v; }
  return out;
}
function wsFormulas(meta, rows) {
  const out = new Set();
  for (const r of rows) { const fx = r.fx ? parse(r.fx) : null; if (fx) for (const f of Object.values(fx)) if (/!/.test(f)) out.add(f); }
  for (const t of [...(meta.top || []), ...(meta.bottom || [])]) for (const c of Object.values(t.cells || {})) if (c.f && /!/.test(c.f)) out.add(c.f);
  return [...out];
}
app.post('/api/worksheets/parse', auth, express.raw({ type: () => true, limit: '30mb' }), wrap(async (req, res) => {
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can upload working sheets', 403);
  if (!req.body || !req.body.length) return bad(res, 'No file received');
  let sheets; try { sheets = await wsReadBook(req.body); } catch (e) { return bad(res, 'Could not read the file – please upload an Excel .xlsx file'); }
  if (!sheets.some(x => x.state === 'visible')) return bad(res, 'The workbook has no data');

  const token = crypto.randomBytes(12).toString('hex');
  let fname = ''; try { fname = decodeURIComponent(req.get('X-Filename') || ''); } catch (e) { fname = req.get('X-Filename') || ''; }
  fname = str(fname.replace(/\.xlsx?$/i, ''), 200);
  WS_PARSED.set(token, { at: Date.now(), file: fname, sheets });
  for (const [k, v] of WS_PARSED) if (Date.now() - v.at > 3600e3) WS_PARSED.delete(k);
  res.json({ token, file: fname,  sheets: sheets.filter(x => x.state === 'visible').map(sh => { const h = wsGuessHeader(sh.rows); const w = Math.max(0, ...sh.rows.slice(0, h + 1).map(r => r.length)); const filled = Array.from({ length: w }, (_, i) => sh.rows.slice(h + 1).filter(r => wsFilled(r[i])).length);
    return { name: sh.name, nrows: sh.rows.length, headerRow: h, filled, preview: sh.rows.slice(0, Math.min(sh.rows.length, h + 8)) }; }) });
}));
app.post('/api/worksheets', auth, wrap(async (req, res) => {
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can upload working sheets', 403);
  const b = req.body || {}; const P = WS_PARSED.get(String(b.token || ''));
  if (!P) return bad(res, 'The upload has expired – please choose the file again');
  const sh = P.sheets.find(x => x.name === b.sheet && x.state === 'visible') || P.sheets.find(x => x.state === 'visible');
  const hr = Math.max(0, Math.min(sh.rows.length - 1, parseInt(b.headerRow, 10) || 0));
  let head = (sh.rows[hr] || []).map((x, i) => str(x, 120) || `Column ${i + 1}`);
  let width = head.length; while (width > 0 && /^Column \d+$/.test(head[width - 1]) && !sh.rows.slice(hr + 1).some(r => wsFilled(r[width - 1]))) width--;
  head = head.slice(0, width);
  const extra = (Array.isArray(b.addCols) ? b.addCols : []).map(x => str(x, 120)).filter(Boolean).slice(0, 20);
  const cols = [...head.map((n, i) => ({ n, e: (b.editable || []).map(Number).includes(i) })), ...extra.map(n => ({ n, e: true, added: true }))];
  // formulas, number formats and widths from the uploaded sheet
  head.forEach((_, i) => {
    for (let k = hr + 1; k < Math.min(sh.rows.length, hr + 6); k++) { const f = sh.fmt && sh.fmt[k] && sh.fmt[k][i]; if (f) { cols[i].fmt = f; break; } }
    if (sh.widths && sh.widths[i]) cols[i].w = sh.widths[i];
  });
  // rows above the header (e.g. SUBTOTAL totals) are kept with their formulas
  const top = []; for (let k = 0; k < hr; k++) { const cells = {}; (sh.rows[k] || []).slice(0, head.length).forEach((v, i) => { const f = sh.fx[k] && sh.fx[k][i]; if (f || wsFilled(v)) cells[i] = f ? { f, v } : { v }; }); top.push({ cells }); }
  if (!cols.some(c => c.e)) return bad(res, 'Tick at least one column the team must fill (or add a new column)');
  const ci = Number.isInteger(+b.countryCol) && +b.countryCol >= 0 ? +b.countryCol : -1, ri = Number.isInteger(+b.regionCol) && +b.regionCol >= 0 ? +b.regionCol : -1;
  if (ci < 0 && ri < 0) return bad(res, 'Choose the Country (or Region) column so each region sees its own rows');
  const MAP = wsMapper(await getSettings());
  const out = []; let seq = 0; const unm = new Set(); const bottom = [];
  for (let k = hr + 1; k < sh.rows.length; k++) {
    const r = sh.rows[k];
    const vals = head.map((_, i) => (r[i] === undefined ? '' : r[i]));
    if (!vals.some(wsFilled)) continue;
    const cv = ci >= 0 ? str(vals[ci], 80) : ''; const rv = ri >= 0 ? str(vals[ri], 80) : '';
    if (!cv && vals.some(x => /^\s*(grand\s+)?total\b/i.test(String(x)))) { // TOTAL line: kept (with its formulas) for the totals in the portal and the download
      if (bottom.length < 5) { const cells = {}; vals.forEach((v, i) => { const f = sh.fx[k] && sh.fx[k][i]; if (f || wsFilled(v)) cells[i] = f ? { f, v } : { v }; }); bottom.push({ cells, or: k + 1 }); }
      continue; }
    let region = (rv && MAP.region(rv)) || (cv && MAP.country(cv)) || '';
    if (!region) { region = 'Unmapped'; unm.add(cv || '(blank)'); }
    const fxAll = {}; if (sh.fx[k]) for (const [ci2, f] of Object.entries(sh.fx[k])) if (+ci2 < head.length) fxAll[ci2] = f;
    // a total row inside the data (e.g. "Total" under each country) keeps all its formulas, also in the fill-in columns
    const isTot = WSE && WSE.isTotalRow(cols, { d: vals, fx: fxAll }, { countryCol: ci, regionCol: ri });
    const fxr = {}; for (const [ci2, f] of Object.entries(fxAll)) if (isTot || !cols[+ci2].e) fxr[ci2] = f;
    if (isTot && region === 'Unmapped' && cv && WSE.isSummaryRow(cols, { d: vals, fx: fxAll }, { countryCol: ci, regionCol: ri })) unm.delete(cv); // summary lines belong to everybody
    out.push({ s: seq++, r: region, c: cv || '', d: [...vals, ...extra.map(() => '')], f: Object.keys(fxr).length ? fxr : null, o: k + 1 });
  }
  if (!out.length) return bad(res, 'No data rows found under the header row');
  // a column is "calculated" only when its data rows hold formulas (not just the TOTAL line)
  head.forEach((_, i) => { if (!cols[i].e && out.some(o => o.f && o.f[i] !== undefined)) cols[i].f = true; });
  if (out.length > 20000) return bad(res, 'Too many rows (max 20,000 per working sheet)');
  const meta = { book: wsBook(req) || undefined, cols, top, bottom, countryCol: ci, regionCol: ri, file: P.file, sheet: sh.name, instructions: str(b.instructions, 3000), due: isDate(b.due) ? b.due : '', unmapped: [...unm].slice(0, 50) };
  const w = await q('INSERT INTO worksheets(title,meta,created_by) VALUES($1,$2,$3) RETURNING id', [str(b.title, 160) || P.file || 'Working sheet', JSON.stringify(meta), req.user.login_id]);
  const id = w.rows[0].id;
  for (let i = 0; i < out.length; i += 1000) {
    await q(`INSERT INTO ws_rows(ws_id,seq,region,country,data,fx,orow) SELECT $1,(e->>'s')::int,e->>'r',e->>'c',e->'d',NULLIF(e->'f','null'::jsonb),(e->>'o')::int FROM jsonb_array_elements($2::jsonb) e`, [id, JSON.stringify(out.slice(i, i + 1000))]);
  }
  // other tabs the formulas use (Base, Settings …) are kept so the formulas still work in the download
  const allF = []; for (const r of Object.values(sh.fx || {})) for (const f of Object.values(r)) allF.push(f);
  const pick = wsPickTabs(P.sheets, sh.name, allF); const kept = pick.tabs.length ? await wsSaveTabs(id, pick.tabs) : [];
  if (kept.length || b.extTeam) { meta.tabs = kept; meta.extTeam = !!b.extTeam; await q('UPDATE worksheets SET meta=$1 WHERE id=$2', [JSON.stringify(meta), id]); }
  WS_PARSED.delete(String(b.token));
  pushNewSheet(String(b.title ? str(b.title, 160) : '') || (meta.sheet || 'Working sheet'), [...new Set(out.map(o => o.r))], meta);
  res.json({ ok: true, id: String(id), rows: out.length, unmapped: meta.unmapped, tabs: kept });
}));
const wsOut = w => ({ id: String(w.id), title: w.title, status: w.status, createdBy: w.created_by, createdAt: w.created_at, updatedAt: w.updated_at, ...parse(w.meta) });
async function wsLoad(req, res) {
  const w = (await q('SELECT * FROM worksheets WHERE id=$1', [parseInt(req.params.id, 10) || 0])).rows[0];
  if (!w || (parse(w.meta).book || '') !== wsBook(req)) { bad(res, 'Sheet not found', 404); return null; }
  return w;
}
// rows visible to this user: admins all; region users only their region
// (summary total lines such as "SELECTED TOTAL" are shown to everybody; they add up only the rows each person sees)
async function wsRows(u, id, meta) {
  const all = (await q('SELECT * FROM ws_rows WHERE ws_id=$1 ORDER BY seq', [id])).rows;
  if (wsAll(u)) return all;
  const regs = await regionsFor(u);
  const mine = all.filter(r => regs.includes(r.region));
  if (!mine.length || !WSE || !meta) return mine;
  return all.filter(r => regs.includes(r.region) || WSE.isSummaryRow(meta.cols, { d: parse(r.data), fx: r.fx ? parse(r.fx) : null }, meta));
}
const wsIsTot = (meta, r) => !!WSE && WSE.isTotalRow(meta.cols, { d: parse(r.data), fx: r.fx ? parse(r.fx) : null }, meta);
const wsDone = (meta, d) => meta.cols.every((c, i) => !c.e || wsFilled(d[i]));
app.get('/api/worksheets', auth, wrap(async (req, res) => {
  const regs = await regionsFor(req.user); const admin = wsAll(req.user);
  const ws = (await q('SELECT * FROM worksheets ORDER BY id DESC')).rows;
  const out = [];
  const book = wsBook(req);
  for (const w of ws) {
    const meta = parse(w.meta);
    if ((meta.book || '') !== book) continue;
    const rows = (await q(admin ? 'SELECT region, data, fx FROM ws_rows WHERE ws_id=$1' : 'SELECT region, data, fx FROM ws_rows WHERE ws_id=$1 AND region = ANY($2)', admin ? [w.id] : [w.id, regs])).rows.filter(r => !wsIsTot(meta, r));
    if (!admin && !rows.length) continue;
    const by = {};
    for (const r of rows) { const k = r.region; by[k] = by[k] || { region: k, rows: 0, done: 0 }; by[k].rows++; if (wsDone(meta, parse(r.data))) by[k].done++; }
    const prog = Object.values(by).sort((a, b) => a.region.localeCompare(b.region));
    out.push({ ...wsOut(w), cols: undefined, unmapped: isAdmin(req.user) ? meta.unmapped : undefined, ncols: meta.cols.length, nedit: meta.cols.filter(c => c.e).length, rows: rows.length, done: prog.reduce((a, x) => a + x.done, 0), progress: prog });
  }
  res.json(out);
}));
app.get('/api/worksheets/:id', auth, wrap(async (req, res) => {
  const w = await wsLoad(req, res); if (!w) return;
  const rows = await wsRows(req.user, w.id, parse(w.meta));
  if (!isAdmin(req.user) && !rows.length) return bad(res, 'Working sheet not found', 404);
  const o = wsOut(w); // sheets uploaded earlier: a column counts as calculated only if its rows hold formulas
  if (Array.isArray(o.cols) && rows.some(r => r.fx)) o.cols = o.cols.map((c, i) => (c.f === true && !rows.some(r => r.fx && parse(r.fx)[i] !== undefined) ? { ...c, f: undefined } : c));
  o.extVals = (o.tabs && o.tabs.length) ? await wsExtVals(w.id, wsFormulas(parse(w.meta), rows)) : null;
  const out = rows.map(r => ({ id: String(r.id), region: r.region, country: r.country, d: parse(r.data), fx: r.fx ? parse(r.fx) : undefined, or: r.orow || undefined, by: r.updated_by, at: r.updated_at, added: r.added_by || undefined }));
  res.json({ ...o, rows: WSE ? WSE.sortRows(o.cols, out, parse(w.meta)) : out });
}));
app.put('/api/worksheets/:id/rows', auth, wrap(async (req, res) => {
  const w = await wsLoad(req, res); if (!w) return;
  const meta = parse(w.meta);
  if (w.status !== 'open' && !isAdmin(req.user)) return bad(res, 'This working sheet is closed', 403);
  const regs = await regionsFor(req.user); const admin = wsAll(req.user);
  const items = (Array.isArray(req.body.items) ? req.body.items : []).slice(0, 2000); let n = 0;
  for (const it of items) {
    const r = (await q('SELECT * FROM ws_rows WHERE id=$1 AND ws_id=$2', [parseInt(it.id, 10) || 0, w.id])).rows[0];
    if (!r || (!admin && !regs.includes(r.region)) || wsIsTot(meta, r)) continue;
    const d = parse(r.data); let ch = false;
    const rfx = r.fx ? parse(r.fx) || {} : {};
    for (const [k, v] of Object.entries(it.v || {})) { const i = parseInt(k, 10); if (!(meta.cols[i] && (meta.cols[i].e || (r.added_by && wsFreeCol(meta, rfx, i))))) continue; const nv = str(v, 2000); if (d[i] !== nv) { d[i] = nv; ch = true; } }
    if (ch) { await q('UPDATE ws_rows SET data=$1, updated_by=$2, updated_at=NOW() WHERE id=$3', [JSON.stringify(d), req.user.login_id, r.id]); n++; }
  }
  if (n) await q('UPDATE worksheets SET updated_at=NOW() WHERE id=$1', [w.id]);
  res.json({ ok: true, saved: n });
}));
// in a row the team added, every column without a formula can be filled (except Country / Region, set when adding)
const wsFreeCol = (meta, fx, i) => fx[i] === undefined && i !== meta.countryCol && i !== meta.regionCol && !(meta.cols[i] && meta.cols[i].f);
// "+ Add row": a row added at the end of the sheet, with the formulas of the sheet's last data row
app.post('/api/worksheets/:id/rows', auth, wrap(async (req, res) => {
  const w = await wsLoad(req, res); if (!w) return;
  const meta = parse(w.meta); const b = req.body || {};
  if (w.status !== 'open' && !isAdmin(req.user)) return bad(res, 'This working sheet is closed', 403);
  const st = await getSettings(); let region = '', country = '';
  if (meta.countryCol >= 0) {
    const key = Object.keys(st.countries || {}).find(c => wnorm(c) === wnorm(b.country)); if (!key) return bad(res, 'Choose the country of the new row');
    country = key; region = st.countries[key];
  } else region = str(b.region, 80);
  if (!wsAll(req.user) && !(await regionsFor(req.user)).includes(region)) return bad(res, 'You can add rows only for your own regions', 403);
  if (!isAdmin(req.user) && region && !(st.regions || []).includes(region)) return bad(res, 'Unknown region');
  const all = (await q('SELECT * FROM ws_rows WHERE ws_id=$1 AND added_by IS NULL ORDER BY orow DESC NULLS LAST, seq DESC', [w.id])).rows;
  const tpl = all.find(r => !wsIsTot(meta, r) && !(WSE && WSE.isSummaryRow(meta.cols, { d: parse(r.data), fx: r.fx ? parse(r.fx) : null }, meta))) || all[0];
  const fx = tpl && tpl.fx ? parse(tpl.fx) || {} : {};
  const d = meta.cols.map(() => '');
  for (const [k, v] of Object.entries(b.v || {})) { const i = parseInt(k, 10); if (meta.cols[i] && (meta.cols[i].e || wsFreeCol(meta, fx, i))) d[i] = str(v, 2000); }
  if (meta.countryCol >= 0) { const tv = tpl ? String((parse(tpl.data) || [])[meta.countryCol] || '') : ''; d[meta.countryCol] = tv && /[a-z]/.test(tv) ? country : country.toUpperCase() === country ? country : (tv && tv === tv.toUpperCase() ? country.toUpperCase() : country); }
  if (meta.regionCol >= 0) { const tv = tpl ? String((parse(tpl.data) || [])[meta.regionCol] || '') : ''; d[meta.regionCol] = tv && tv === tv.toUpperCase() ? region.toUpperCase() : region; } // same style as the sheet (e.g. BRAZIL)
  if (!d.some((x, i) => x !== '' && i !== meta.countryCol && i !== meta.regionCol)) return bad(res, 'Fill at least one box of the new row');
  const seq = ((await q('SELECT MAX(seq) m FROM ws_rows WHERE ws_id=$1', [w.id])).rows[0].m || 0) + 1;
  const r = await q('INSERT INTO ws_rows(ws_id,seq,region,country,data,fx,orow,updated_by,updated_at,added_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$8) RETURNING id',
    [w.id, seq, region || 'Unmapped', country || null, JSON.stringify(d), Object.keys(fx).length ? JSON.stringify(fx) : null, tpl ? tpl.orow : null, req.user.login_id]);
  await q('UPDATE worksheets SET updated_at=NOW() WHERE id=$1', [w.id]);
  res.json({ ok: true, id: String(r.rows[0].id) });
}));
// Admin: give a whole column a formula, e.g. "=N+O+P" (letters = the same row) for a Q4 = Jan + Feb + Mar column.
// Total rows (and the total lines above / below the data) copy the formula of the column on the left, pointed at this column.
const WS_REF = /((?:'[^']+'|[A-Za-z_][A-Za-z0-9_.]*)!)?(\$?)([A-Z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_(])/g;
const wsColN = L => L.split('').reduce((a, c) => a * 26 + c.charCodeAt(0) - 64, 0) - 1;
function wsColShift(f, from, to) { // references to column `from` now point at column `to` (other columns / tabs untouched)
  return String(f).split(/("(?:[^"]|"")*")/).map((part, k) => (k % 2 ? part : part.replace(WS_REF, (m, sh, d1, c, d2, r, off, str) => {
    if (sh || (off > 0 && /[A-Za-z0-9_]/.test(str[off - 1]))) return m; return wsColN(c) === from ? d1 + WSE.colL(to) + d2 + r : m; }))).join('');
}
function wsRowFormula(tpl, row) { // "=N+O+P" -> "=N12+O12+P12"; "=N5+O5" (written for row 5) is not used here
  return '=' + String(tpl).replace(/^=/, '').split(/("(?:[^"]|"")*")/).map((part, k) => (k % 2 ? part : part.replace(/(^|[^A-Za-z0-9_$!.'])(\$?)([A-Z]{1,3})(?![A-Za-z0-9_(!.]|\$?\d)/g, (m, pre, d, c) => pre + d + c + row))).join('');
}
app.put('/api/worksheets/:id/formula', auth, wrap(async (req, res) => {
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can set column formulas', 403);
  const w = await wsLoad(req, res); if (!w) return;
  const meta = parse(w.meta); const b = req.body || {};
  // a new column at the end (e.g. "Total FY 26-27 Target", "Ach %")
  const newName = str(b.newCol, 120);
  if (newName && meta.cols.length >= 200) return bad(res, 'This sheet already has the most columns allowed');
  const col = newName ? meta.cols.length : parseInt(b.col, 10);
  if (!newName && !meta.cols[col]) return bad(res, 'Choose the column');
  // total rows: 'same' = the same formula on the total row's own numbers (right for %, gap, sums across a row);
  // 'left' (or true) = copy the column on the left's total, pointed at this column; false = leave them
  const totMode = b.totals === 'same' ? 'same' : (b.totals === false || b.totals === 'none') ? 'none' : 'left';
  const tpl = String(b.formula || '').trim(); if (!/^=?[\s\S]+$/.test(tpl) || tpl.length > 500) return bad(res, 'Type the formula, e.g. =N+O+P');
  if (/\$?[A-Z]{1,3}\$?\d/.test(tpl.replace(/"(?:[^"]|"")*"/g, '').replace(/[A-Za-z_][A-Za-z0-9_.]*!\$?[A-Z]{1,3}\$?\d+/g, ''))) return bad(res, 'Write only the column letters, without row numbers – e.g. =N+O+P');
  const rows = (await q('SELECT * FROM ws_rows WHERE ws_id=$1 ORDER BY seq', [w.id])).rows;
  let nData = 0, nTot = 0, nSkip = 0;
  for (const r of rows) {
    const fx = parse(r.fx) || {}; const R = r.orow;
    if (wsIsTot(meta, r) && totMode !== 'same') {
      if (totMode === 'none') continue;
      const left = fx[col - 1]; if (left) { fx[col] = '=' + wsColShift(String(left).replace(/^=/, ''), col - 1, col); nTot++; } else { nSkip++; continue; }
    } else { if (!R) { nSkip++; continue; } fx[col] = wsRowFormula(tpl, R); if (wsIsTot(meta, r)) nTot++; else nData++; }
    await q('UPDATE ws_rows SET fx=$1 WHERE id=$2', [JSON.stringify(fx), r.id]);
  }
  // the total lines above / below the data
  for (const k of ['top', 'bottom']) for (const line of meta[k] || []) {
    const c = line.cells || {}; const left = c[col - 1];
    const R = k === 'top' ? (meta.top.indexOf(line) + 1) : line.or;
    if (totMode === 'same' && R) { c[col] = { f: wsRowFormula(tpl, R), v: '' }; line.cells = c; nTot++; continue; }
    if (totMode === 'left' && left && left.f) { c[col] = { f: '=' + wsColShift(String(left.f).replace(/^=/, ''), col - 1, col), v: '' }; line.cells = c; nTot++; }
  }
  meta.cols[col] = { ...(meta.cols[col] || { n: newName, nw: true }), e: false, f: true };
  if (b.fmt === 'pct') meta.cols[col].fmt = '0.0%';
  else if (b.fmt === 'num') { const nb = [col - 1, col - 2, col - 3].map(i => meta.cols[i] && meta.cols[i].fmt).find(f => f && !/%/.test(f)); meta.cols[col].fmt = nb || '#,##0.00'; }
  else if (!meta.cols[col].fmt && meta.cols[col - 1] && meta.cols[col - 1].fmt) meta.cols[col].fmt = meta.cols[col - 1].fmt;
  if (newName && meta.cols[col - 1] && meta.cols[col - 1].w) meta.cols[col].w = Math.min(18, meta.cols[col - 1].w);
  await q('UPDATE worksheets SET meta=$1, updated_at=NOW() WHERE id=$2', [JSON.stringify(meta), w.id]);
  res.json({ ok: true, col, letter: WSE.colL(col), rows: nData, totals: nTot, skipped: nSkip });
}));
app.delete('/api/worksheets/:id/rows/:rid', auth, wrap(async (req, res) => {
  const w = await wsLoad(req, res); if (!w) return;
  const r = (await q('SELECT * FROM ws_rows WHERE id=$1 AND ws_id=$2', [parseInt(req.params.rid, 10) || 0, w.id])).rows[0];
  if (!r || !r.added_by) return bad(res, 'Only rows added in the portal can be removed', 400);
  if (!isAdmin(req.user) && r.added_by !== req.user.login_id) return bad(res, 'Only the person who added this row (or an admin) can remove it', 403);
  await q('DELETE FROM ws_rows WHERE id=$1', [r.id]);
  res.json({ ok: true });
}));
app.put('/api/worksheets/:id', auth, wrap(async (req, res) => {
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can change a working sheet', 403);
  const w = await wsLoad(req, res); if (!w) return;
  const b = req.body || {}; const meta = parse(w.meta);
  if (b.instructions !== undefined) meta.instructions = str(b.instructions, 3000);
  if (b.due !== undefined) meta.due = isDate(b.due) ? b.due : '';
  if (b.extTeam !== undefined) meta.extTeam = !!b.extTeam;
  const status = b.status === 'closed' ? 'closed' : b.status === 'open' ? 'open' : w.status;
  await q('UPDATE worksheets SET title=$1, meta=$2, status=$3, updated_at=NOW() WHERE id=$4', [str(b.title, 160) || w.title, JSON.stringify(meta), status, w.id]);
  res.json({ ok: true });
}));
app.put('/api/worksheets/:id/map', auth, wrap(async (req, res) => {
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can assign regions', 403);
  const w = await wsLoad(req, res); if (!w) return;
  const st = await getSettings(); const meta = parse(w.meta); const map = req.body && req.body.map || {}; let n = 0;
  for (const [val, reg] of Object.entries(map)) {
    if (!st.regions.includes(reg)) continue;
    const r = await q("UPDATE ws_rows SET region=$1 WHERE ws_id=$2 AND region='Unmapped' AND COALESCE(NULLIF(country,''),'(blank)')=$3", [reg, w.id, val]);
    n += r.rowCount; meta.unmapped = (meta.unmapped || []).filter(x => x !== val);
  }
  await q('UPDATE worksheets SET meta=$1, updated_at=NOW() WHERE id=$2', [JSON.stringify(meta), w.id]);
  res.json({ ok: true, moved: n });
}));
// attach the other tabs to a sheet that is already with the team (upload the same workbook again – the team's entries stay)
app.post('/api/worksheets/:id/tabs', auth, express.raw({ type: () => true, limit: '30mb' }), wrap(async (req, res) => {
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can change a working sheet', 403);
  const w = await wsLoad(req, res); if (!w) return;
  if (!req.body || !req.body.length) return bad(res, 'No file received');
  let sheets; try { sheets = await wsReadBook(req.body); } catch (e) { return bad(res, 'Could not read the file – please upload an Excel .xlsx file'); }
  const meta = parse(w.meta); const rows = (await q('SELECT fx FROM ws_rows WHERE ws_id=$1 AND fx IS NOT NULL', [w.id])).rows;
  const pick = wsPickTabs(sheets, meta.sheet, wsFormulas(meta, rows));
  if (pick.missing.length) return bad(res, `This file does not have all the tabs the sheet needs (missing: ${pick.missing.join(', ')}). Please choose the same Excel file you uploaded – nothing was changed.`);
  if (!pick.tabs.length) return bad(res, 'The sheet\'s formulas do not use any other tab – nothing to attach');
  const kept = await wsSaveTabs(w.id, pick.tabs);
  meta.tabs = kept; if (req.query.team !== undefined) meta.extTeam = req.query.team === '1';
  await q('UPDATE worksheets SET meta=$1, updated_at=NOW() WHERE id=$2', [JSON.stringify(meta), w.id]);
  res.json({ ok: true, tabs: kept, missing: pick.missing });
}));
app.delete('/api/worksheets/:id', auth, wrap(async (req, res) => {
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can delete a working sheet', 403);
  const w = await wsLoad(req, res); if (!w) return;
  await q('DELETE FROM worksheets WHERE id=$1', [w.id]); res.json({ ok: true });
}));
app.get('/api/worksheets/:id/export.xlsx', auth, wrap(async (req, res) => {
  const w = await wsLoad(req, res); if (!w) return;
  const meta = parse(w.meta); let rows = await wsRows(req.user, w.id, meta);
  const reg = str(req.query.region, 80), cty = str(req.query.country, 80);
  const summ = r => !!WSE && WSE.isSummaryRow(meta.cols, { d: parse(r.data), fx: r.fx ? parse(r.fx) : null }, meta);
  if (reg && reg !== 'ALL') rows = rows.filter(r => r.region === reg || summ(r));
  if (cty && cty !== 'ALL') rows = rows.filter(r => wnorm(r.country) === wnorm(cty) || summ(r));
  if (!isAdmin(req.user) && !rows.length) return bad(res, 'Working sheet not found', 404);
  if (!WSE) return bad(res, 'Working Sheets Excel is not available – worksheet-engine.js is missing on the server', 500);
  const ExcelJS = require('exceljs');
  // the other tabs (Base, Settings …) go into the download for admins, and for the team when the sheet allows it
  const withTabs = (meta.tabs && meta.tabs.length) && (isAdmin(req.user) || meta.extTeam);
  const ext = withTabs ? await wsLoadTabs(w.id) : null;
  const xrows = rows.map(r => ({ region: r.region, d: parse(r.data), fx: r.fx ? parse(r.fx) : null, or: r.orow, by: r.updated_by, at: r.updated_at, added: r.added_by || undefined }));
  const extVals = (meta.tabs && meta.tabs.length) ? await wsExtVals(w.id, wsFormulas(meta, rows)) : null;
  const wb = await WSE.toXlsx(ExcelJS, { title: w.title, meta }, xrows, { ext, extVals });
  const name = `Aculife-IB_${w.title.replace(/[^A-Za-z0-9]+/g, '_').slice(0, 50)}_${(reg && reg !== 'ALL' ? reg : wsAll(req.user) ? 'All' : (await regionsFor(req.user))[0]).replace(/\s+/g, '_')}_${istDate()}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  await wb.xlsx.write(res); res.end();
}));

/* ------------------------------------------------------------------ */
/* Field Work – field visit / meeting log                               */
/* ------------------------------------------------------------------ */
const FW_FILE = findFile('fieldwork-engine.js');
let FieldWork = null; try { FieldWork = FW_FILE ? require(FW_FILE) : null; } catch (e) { console.error('fieldwork-engine.js could not be loaded', e.message); }
if (!FieldWork) console.error('fieldwork-engine.js not found – upload public/fieldwork-engine.js to GitHub. Field Work Excel will be unavailable.');
const FW_TYPES = ['Partner', 'Distributor', 'RA', 'MOH', 'Hospital', 'Pharmacy', 'Other'];
const fwOut = r => ({ ...parse(r.data), id: String(r.id), region: r.region, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at });
async function fieldworkFor(u, region) {
  const regs = await regionsFor(u);
  const want = region && region !== 'ALL' ? [region].filter(r => regs.includes(r)) : regs;
  if (!want.length) return [];
  if (u.role === 'stericon') return (await q("SELECT * FROM fieldwork WHERE region = ANY($1) AND created_by=$2 ORDER BY id DESC", [want, u.login_id])).rows.map(fwOut);
  // Entries made by an admin are admin-only: region users never see them.
  const sql = isAdmin(u) ? 'SELECT * FROM fieldwork WHERE region = ANY($1) ORDER BY id DESC'
    : "SELECT * FROM fieldwork WHERE region = ANY($1) AND COALESCE(data->>'adminOnly','false') <> 'true' AND COALESCE(created_by,'') NOT IN (SELECT login_id FROM users WHERE role IN ('admin','super')) ORDER BY id DESC";
  return (await q(sql, [want])).rows.map(fwOut);
}
async function fwBody(req, res) {
  const b = req.body || {}; const o = {};
  o.country = str(b.country, 80); o.date = isDate(b.date) ? b.date : '';
  o.meetingNo = Math.max(1, Math.min(99, parseInt(b.meetingNo, 10) || 1));
  o.time = /^\d{1,2}:\d{2}$/.test(str(b.time, 5)) ? str(b.time, 5) : '';
  o.type = FW_TYPES.includes(b.type) ? b.type : '';
  o.partner = str(b.partner, 200); o.attendees = str(b.attendees, 1000); o.objective = str(b.objective, 2000);
  o.discussion = str(b.discussion, 10000); o.actions = str(b.actions, 5000); o.tcd = isDate(b.tcd) ? b.tcd : '';
  const region = (await getSettings()).countries[o.country];
  if (!region || !o.date) { bad(res, 'Country and date are required'); return null; }
  if (!o.partner && !o.type) { bad(res, 'Enter who you met (partner / distributor / RA / MOH / hospital / pharmacy)'); return null; }
  if (!(await regionsFor(req.user)).includes(region)) { bad(res, 'You cannot add field work for that country', 403); return null; }
  return { region, o };
}
async function loadFw(req, res) {
  const r = (await q('SELECT * FROM fieldwork WHERE id=$1', [parseInt(req.params.id, 10) || 0])).rows[0];
  if (!r || !(await regionsFor(req.user)).includes(r.region) || (!isAdmin(req.user) && parse(r.data).adminOnly)) { bad(res, 'Entry not found', 404); return null; }
  if (!isAdmin(req.user) && r.created_by !== req.user.login_id) { bad(res, 'Only the person who entered it (or an admin) can change this entry', 403); return null; }
  return r;
}
app.get('/api/fieldwork', auth, wrap(async (req, res) => res.json(await fieldworkFor(req.user))));
app.post('/api/fieldwork', auth, wrap(async (req, res) => {
  const x = await fwBody(req, res); if (!x) return;
  const data = { ...x.o, adminOnly: isAdmin(req.user) };
  const r = await q('INSERT INTO fieldwork(region,data,created_by) VALUES($1,$2,$3) RETURNING id', [x.region, JSON.stringify(data), req.user.login_id]);
  res.json({ ok: true, id: String(r.rows[0].id) });
}));
app.put('/api/fieldwork/:id', auth, wrap(async (req, res) => {
  const old = await loadFw(req, res); if (!old) return;
  const x = await fwBody(req, res); if (!x) return;
  const data = { ...x.o, adminOnly: !!parse(old.data).adminOnly, updatedBy: req.user.login_id };
  await q('UPDATE fieldwork SET region=$1,data=$2,updated_at=NOW() WHERE id=$3', [x.region, JSON.stringify(data), old.id]);
  res.json({ ok: true });
}));
app.delete('/api/fieldwork/:id', auth, wrap(async (req, res) => {
  const old = await loadFw(req, res); if (!old) return;
  await q('DELETE FROM fieldwork WHERE id=$1', [old.id]);
  res.json({ ok: true });
}));
app.get('/api/fieldwork/export.xlsx', auth, wrap(async (req, res) => {
  if (!FieldWork) return bad(res, 'Field Work Excel is not available – fieldwork-engine.js is missing on the server', 500);
  const ExcelJS = require('exceljs');
  const want = str(req.query.region, 80); const regs = await regionsFor(req.user);
  if (want && want !== 'ALL' && !regs.includes(want)) return bad(res, 'Not allowed', 403);
  let f = {}; try { f = JSON.parse(String(req.query.f || '{}')) || {}; } catch (e) { f = {}; }
  const rows = FieldWork.filter(await fieldworkFor(req.user, want), f);
  const admin = regs.length > 1;
  const label = want && want !== 'ALL' ? want : admin ? 'All regions' : regs[0];
  const wb = await FieldWork.toXlsx(ExcelJS, rows, { admin, label, filters: f });
  const name = `Aculife-IB_Field_Work_${label.replace(/\s+/g, '_')}_${istDate()}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  await wb.xlsx.write(res); res.end();
}));

/* ------------------------------------------------------------------ */
/* Sales Data (International + Stericon micro-analysis files)          */
/* ------------------------------------------------------------------ */
function findFile(name) {
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
    for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return path.join(dir, e.name);
    if (depth >= 3) return null;
    for (const e of entries) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const hit = walk(path.join(dir, e.name), depth + 1); if (hit) return hit;
    }
    return null;
  };
  return walk(__dirname, 0);
}
const ENGINE_FILE = findFile('sales-engine.js');
const SalesEngine = ENGINE_FILE ? require(ENGINE_FILE) : null;
if (!SalesEngine) console.error('sales-engine.js not found – upload public/sales-engine.js to GitHub. Sales Data will be unavailable.');
const zlib = require('zlib');
const SALES = { CMB: null, PRT: null };
// Share repeated text values (region, country, customer…) so large datasets use less memory.
function intern(ds) {
  const pool = new Map(); const I = s => { if (typeof s !== 'string' || s.length > 120) return s; let v = pool.get(s); if (v === undefined) { pool.set(s, s); v = s; } return v; };
  for (const r of ds.rows) { if (Array.isArray(r)) { for (let i = 0; i < r.length; i++) if (typeof r[i] === 'string') r[i] = I(r[i]); } else for (const k in r) if (typeof r[k] === 'string') r[k] = I(r[k]); }
  return ds;
}
async function loadSales() {
  const r = (await q("SELECT data FROM sales_sets WHERE src='CMB'")).rows[0];
  if (r) { try { SALES.CMB = intern(JSON.parse(zlib.gunzipSync(r.data).toString('utf8'))); console.log(`Sales data loaded: ${SALES.CMB.rows.length} rows, up to month ${SALES.CMB.meta.ytdM} of ${SALES.CMB.meta.cur}`); } catch (e) { console.error('Could not load sales data', e.message); } }
}
async function parseSalesUpload(buffer) {
  const ExcelJS = require('exceljs'); const { Readable } = require('stream');
  const p = SalesEngine.parser();
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(buffer), { sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit', entries: 'emit' });
  for await (const ws of reader) {
    let first = true, use = false;
    for await (const row of ws) { const v = row.values.slice(1); if (first) { first = false; use = p.header(v); continue; } if (use) p.row(v); }
    if (use) break;
  }
  return p.finish();
}
async function salesScope(req) {
  return { admin: isAdmin(req.user) || req.user.role === 'stericon', regions: await regionsFor(req.user), region: str(req.query.region, 80) || 'ALL' };
}
// Stericon-only view of the sales data (rows of business "S"), cached per uploaded dataset.
let STERI = { src: null, data: null };
function salesDataFor(u) {
  if (u.role !== 'stericon') return SALES;
  if (!SALES.CMB) return {};
  if (STERI.src !== SALES.CMB) STERI = { src: SALES.CMB, data: { CMB: { ...SALES.CMB, rows: SALES.CMB.rows.filter(r => r[3] === 'S') } } };
  return STERI.data;
}
const salesOpt = req => {
  let filters = {};
  try { const f = JSON.parse(String(req.query.f || '{}').slice(0, 20000)); if (f && typeof f === 'object') for (const [k, v] of Object.entries(f)) if (Array.isArray(v)) filters[k] = v.slice(0, 500).map(x => String(x).slice(0, 200)); } catch (e) {}
  return { biz: ['I', 'S'].includes(req.query.biz) ? req.query.biz : 'ALL', cur: req.query.cur === 'INR' ? 'INR' : 'USD', filters };
};
app.get('/api/sales/meta', auth, wrap(async (req, res) => {
  if (!SalesEngine) return bad(res, 'Sales module files are missing on the server', 500);
  res.json({ CMB: SALES.CMB ? SALES.CMB.meta : null, views: SalesEngine.VIEWS, canUpload: isSuper(req.user) });
}));
app.get('/api/sales/view', auth, wrap(async (req, res) => {
  if (!SalesEngine) return bad(res, 'Sales module files are missing on the server', 500);
  const scope = await salesScope(req);
  if (scope.region !== 'ALL' && !scope.regions.includes(scope.region)) return bad(res, 'Not allowed', 403);
  res.json(SalesEngine.compute(salesDataFor(req.user), await getSettings(), scope, str(req.query.view, 30) || 'dashboard', salesOpt(req)));
}));
app.get('/api/sales/export.xlsx', auth, wrap(async (req, res) => {
  if (!SalesEngine) return bad(res, 'Sales module files are missing on the server', 500);
  const scope = await salesScope(req);
  if (scope.region !== 'ALL' && !scope.regions.includes(scope.region)) return bad(res, 'Not allowed', 403);
  const ExcelJS = require('exceljs'); const opt = salesOpt(req);
  const steri = req.user.role === 'stericon';
  const label = (steri ? 'Stericon – ' : '') + (scope.region !== 'ALL' ? scope.region : scope.admin ? 'All regions' : scope.regions.join(', ')) + (!steri && opt.biz === 'I' ? ' – International' : !steri && opt.biz === 'S' ? ' – Stericon' : '');
  const wb = await SalesEngine.toXlsx(ExcelJS, salesDataFor(req.user), await getSettings(), scope, label, opt);
  const name = `Aculife-IB_Sales_${label.replace(/[^A-Za-z0-9]+/g, '_')}_${opt.cur}_${istDate()}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  await wb.xlsx.write(res); res.end();
}));
app.post('/api/sales/upload', auth, express.raw({ type: () => true, limit: '80mb' }), wrap(async (req, res) => {
  if (!SalesEngine) return bad(res, 'Sales module files are missing on the server', 500);
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can upload sales data', 403);
  if (!Buffer.isBuffer(req.body) || req.body.length < 100 || req.body[0] !== 0x50 || req.body[1] !== 0x4b) return bad(res, 'Please upload the Excel (.xlsx) file');
  let ds;
  SALES.CMB = null; STERI = { src: null, data: null }; if (global.gc) global.gc(); // free the old month's data while the new file is read
  try { ds = await parseSalesUpload(req.body); }
  catch (e) { await loadSales(); return bad(res, e.message || 'Could not read this Excel file'); }
  let fname = 'upload.xlsx'; try { fname = decodeURIComponent(req.get('X-Filename') || fname); } catch (e) {}
  ds.meta.file = fname.slice(0, 150); ds.meta.uploadedAt = new Date().toISOString(); ds.meta.by = req.user.login_id;
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(ds)));
  await q("DELETE FROM sales_sets WHERE src IN ('CMB','INT','STE')");
  await q("INSERT INTO sales_sets(src,meta,data) VALUES('CMB',$1,$2)", [JSON.stringify(ds.meta), gz]);
  SALES.CMB = intern(ds);
  req.body = null; if (global.gc) setTimeout(() => global.gc(), 50);
  res.json({ ok: true, meta: ds.meta });
}));

/* PRT (Product Registration Tracker) – regulatory */
const PRT_FILE = findFile('prt-engine.js');
const PrtEngine = PRT_FILE ? require(PRT_FILE) : null;
if (!PrtEngine) console.error('prt-engine.js not found – upload public/prt-engine.js to GitHub. PRT Data will be unavailable.');
async function loadPrt() {
  const r = (await q("SELECT data FROM sales_sets WHERE src='PRT'")).rows[0];
  if (r) { try { SALES.PRT = intern(JSON.parse(zlib.gunzipSync(r.data).toString('utf8'))); console.log(`PRT data loaded: ${SALES.PRT.meta.registrations} registrations`); } catch (e) { console.error('Could not load PRT data', e.message); } }
}
async function parsePrtUpload(buffer) {
  const ExcelJS = require('exceljs'); const { Readable } = require('stream');
  const p = PrtEngine.parser();
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(buffer), { sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit', entries: 'emit' });
  for await (const ws of reader) {
    let first = true, use = false;
    for await (const row of ws) { const v = row.values.slice(1); if (first) { first = false; use = p.header(v); continue; } if (use) p.row(v); }
    if (p.done()) break;
  }
  return p.finish();
}
const prtOpt = req => ({ ...salesOpt(req), q: str(req.query.q, 100) });
app.get('/api/prt/meta', auth, wrap(async (req, res) => {
  if (!PrtEngine) return bad(res, 'PRT module files are missing on the server', 500);
  res.json({ PRT: SALES.PRT ? SALES.PRT.meta : null, views: PrtEngine.VIEWS, canUpload: isSuper(req.user) });
}));
app.get('/api/prt/view', auth, wrap(async (req, res) => {
  if (!PrtEngine) return bad(res, 'PRT module files are missing on the server', 500);
  const scope = await salesScope(req);
  if (scope.region !== 'ALL' && !scope.regions.includes(scope.region)) return bad(res, 'Not allowed', 403);
  res.json(PrtEngine.compute(SALES, await getSettings(), scope, str(req.query.view, 30) || 'dashboard', prtOpt(req)));
}));
app.get('/api/prt/export.xlsx', auth, wrap(async (req, res) => {
  if (!PrtEngine) return bad(res, 'PRT module files are missing on the server', 500);
  const scope = await salesScope(req);
  if (scope.region !== 'ALL' && !scope.regions.includes(scope.region)) return bad(res, 'Not allowed', 403);
  const ExcelJS = require('exceljs');
  const label = scope.region !== 'ALL' ? scope.region : scope.admin ? 'All regions' : scope.regions.join(', ');
  const wb = await PrtEngine.toXlsx(ExcelJS, SALES, await getSettings(), scope, label, prtOpt(req));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Aculife-IB_PRT_Regulatory_${label.replace(/[^A-Za-z0-9]+/g, '_')}_${istDate()}.xlsx"`);
  await wb.xlsx.write(res); res.end();
}));
app.post('/api/prt/upload', auth, express.raw({ type: () => true, limit: '80mb' }), wrap(async (req, res) => {
  if (!PrtEngine) return bad(res, 'PRT module files are missing on the server', 500);
  if (!isSuper(req.user)) return bad(res, 'Only the super-admin (ADMIN) can upload PRT data', 403);
  if (!Buffer.isBuffer(req.body) || req.body.length < 100 || req.body[0] !== 0x50 || req.body[1] !== 0x4b) return bad(res, 'Please upload the Excel (.xlsx) file');
  let ds;
  SALES.PRT = null; if (global.gc) global.gc();
  try { ds = await parsePrtUpload(req.body); } catch (e) { await loadPrt(); return bad(res, e.message || 'Could not read this Excel file'); }
  let fname = 'upload.xlsx'; try { fname = decodeURIComponent(req.get('X-Filename') || fname); } catch (e) {}
  ds.meta.file = fname.slice(0, 150); ds.meta.uploadedAt = new Date().toISOString(); ds.meta.by = req.user.login_id;
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(ds)));
  await q("DELETE FROM sales_sets WHERE src='PRT'");
  await q("INSERT INTO sales_sets(src,meta,data) VALUES('PRT',$1,$2)", [JSON.stringify(ds.meta), gz]);
  SALES.PRT = intern(ds);
  req.body = null; if (global.gc) setTimeout(() => global.gc(), 50);
  res.json({ ok: true, meta: ds.meta });
}));

/* ------------------------------------------------------------------ */
/* Login IDs (super-admin only)                                        */
/* ------------------------------------------------------------------ */
const superOnly = (req, res, next) => (isSuper(req.user) ? next() : bad(res, 'Only the super-admin can manage login IDs', 403));
const userOut = u => ({ id: u.id, loginId: u.login_id, name: u.name, role: u.role, region: u.region, regions: u.role === 'region' ? userRegions(u) : [], modules: u.role === 'region' ? ownMods(u) : u.role === 'stericon' ? userMods(u) : null, wsAll: u.role === 'region' && !!u.ws_all, active: u.active, createdAt: u.created_at });
// pages chosen for a region login; all pages ticked = no limit
const pickMods = b => { if (!Array.isArray(b.modules)) return undefined; const m = [...new Set(b.modules.filter(x => MODS.includes(x)))]; return m.length && m.length < MODS.length ? m : null; };
// regions chosen for a region login: one or more of the regions set up in the portal
const pickRegions = (b, regs) => [...new Set((Array.isArray(b.regions) ? b.regions : [b.region]).map(x => str(x, 80)).filter(x => regs.includes(x)))];
const idFor = r => 'IB-' + r.toUpperCase().replace(/[^A-Z0-9]/g, '');

app.get('/api/users', auth, superOnly, wrap(async (req, res) => {
  const r = await q('SELECT * FROM users ORDER BY role DESC, region, login_id');
  const dev = {}; for (const x of (await q('SELECT login_id, COUNT(*)::int c FROM push_subs GROUP BY login_id')).rows) dev[x.login_id] = x.c;
  res.json(r.rows.map(u => ({ ...userOut(u), devices: dev[u.login_id] || 0 })));
}));
app.post('/api/users', auth, superOnly, wrap(async (req, res) => {
  const b = req.body || {};
  const login = str(b.loginId, 40).toUpperCase().replace(/\s+/g, '-');
  if (!/^[A-Z0-9._-]{3,40}$/.test(login)) return bad(res, 'Login ID: 3–40 letters, numbers, - _ .');
  const role = ['admin', 'region', 'stericon', ...MP_TEAMS].includes(b.role) ? b.role : 'region';
  const regs = (await getSettings()).regions;
  const list = role === 'region' ? pickRegions(b, regs) : [];
  // a login with the full working sheet does not need a region of its own
  if (role === 'region' && !list.length && b.wsAll !== true) return bad(res, 'Tick at least one region – or tick "Working Sheets – full sheet" to give this login every region\'s rows');
  if (role === 'region' && Array.isArray(b.modules) && !b.modules.filter(x => MODS.includes(x)).length) return bad(res, 'Tick at least one page this login can use');
  const mods = role === 'region' ? pickMods(b) : null;
  const region = list[0] || '';
  let pw = String(b.password || '');
  if (pw && pw.length < 8) return bad(res, 'Password must be at least 8 characters');
  if (!pw) pw = newPassword();
  const ex = await q('SELECT id FROM users WHERE login_id=$1', [login]);
  if (ex.rows.length) return bad(res, 'That Login ID already exists');
  await q('INSERT INTO users(login_id,name,role,region,regions,password_hash,modules,ws_all) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [login, str(b.name, 100), role, region, list.length ? JSON.stringify(list) : null, bcrypt.hashSync(pw, 11), mods ? JSON.stringify(mods) : null, role === 'region' && b.wsAll === true]);
  res.json({ loginId: login, password: pw, region: list.join(', '), pages: role === 'stericon' ? STERI_DEF.map(x => MOD_NAME[x]).join(', ') + ' (Stericon)' : MP_TEAMS.includes(role) ? `Monthly Planner (${{ ppc: 'PPC', finance: 'Finance', impexp: 'Imp-Exp', logistics: 'Logistics' }[role]} columns)` : mods ? mods.map(x => MOD_NAME[x]).join(', ') : 'All pages' });
}));
app.post('/api/users/generate', auth, superOnly, wrap(async (req, res) => {
  const regs = (await getSettings()).regions;
  const all = (await q('SELECT login_id,role,region,regions FROM users')).rows;
  const out = [];
  for (const r of regs) {
    if (all.some(u => u.role === 'region' && userRegions(u).includes(r))) continue;
    let id = idFor(r), k = 2;
    while (all.some(u => u.login_id === id)) id = idFor(r) + k++;
    const pw = newPassword();
    await q('INSERT INTO users(login_id,name,role,region,password_hash) VALUES($1,$2,$3,$4,$5)', [id, r + ' team', 'region', r, bcrypt.hashSync(pw, 11)]);
    all.push({ login_id: id, role: 'region', region: r });
    out.push({ loginId: id, password: pw, region: r });
  }
  res.json(out);
}));
app.put('/api/users/:id', auth, superOnly, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const u = (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0];
  if (!u) return bad(res, 'Not found', 404);
  if (u.role === 'super') return bad(res, 'The super-admin cannot be changed here');
  const b = req.body || {};
  const active = typeof b.active === 'boolean' ? b.active : u.active;
  if (Array.isArray(b.regions)) { // change the regions of a region login
    if (u.role !== 'region') return bad(res, 'Only region logins have regions');
    const list = pickRegions(b, (await getSettings()).regions);
    const full = typeof b.wsAll === 'boolean' ? b.wsAll : !!u.ws_all;
    if (!list.length && !full) return bad(res, 'Tick at least one region – or give this login the full working sheet');
    await q('UPDATE users SET region=$1, regions=$2 WHERE id=$3', [list[0] || '', JSON.stringify(list), id]);
  }
  if (Array.isArray(b.modules) && u.role === 'stericon') { // pages of a Stericon login
    const m = [...new Set(b.modules.filter(x => STERI_MODS.includes(x)))];
    if (!m.length) return bad(res, 'Tick at least one page this login can use');
    await q('UPDATE users SET modules=$1 WHERE id=$2', [JSON.stringify(m), id]);
  } else if (Array.isArray(b.modules)) { // change the pages a region login may use
    if (u.role !== 'region') return bad(res, 'Only region and Stericon logins can be limited to some pages');
    if (!b.modules.filter(x => MODS.includes(x)).length) return bad(res, 'Tick at least one page this login can use');
    const m = pickMods(b); await q('UPDATE users SET modules=$1 WHERE id=$2', [m ? JSON.stringify(m) : null, id]);
  }
  if (typeof b.wsAll === 'boolean') { // full working sheets (all regions) for this login
    if (u.role !== 'region') return bad(res, 'Admins already see full working sheets');
    if (!b.wsAll && !userRegions((await q('SELECT * FROM users WHERE id=$1', [id])).rows[0]).length) return bad(res, 'This login has no region – tick its region(s) first with the Regions button');
    await q('UPDATE users SET ws_all=$1 WHERE id=$2', [b.wsAll, id]);
  }
  await q('UPDATE users SET active=$1 WHERE id=$2', [active, id]);
  if (!active) await q('DELETE FROM sessions WHERE user_id=$1', [id]);
  res.json({ ok: true });
}));
app.post('/api/users/:id/reset', auth, superOnly, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const u = (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0];
  if (!u) return bad(res, 'Not found', 404);
  const pw = newPassword();
  await q('UPDATE users SET password_hash=$1 WHERE id=$2', [bcrypt.hashSync(pw, 11), id]);
  await q('DELETE FROM sessions WHERE user_id=$1', [id]);
  res.json({ loginId: u.login_id, password: pw, region: u.role === 'region' ? userRegions(u).join(', ') : '', pages: u.role === 'stericon' ? userMods(u).map(x => MOD_NAME[x]).join(', ') + ' (Stericon)' : MP_TEAMS.includes(u.role) ? 'Monthly Planner' : u.role === 'region' && ownMods(u) && ownMods(u).length ? ownMods(u).map(x => MOD_NAME[x]).join(', ') : 'All pages' });
}));
app.delete('/api/users/:id', auth, superOnly, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const u = (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0];
  if (!u) return bad(res, 'Not found', 404);
  if (u.role === 'super') return bad(res, 'The super-admin cannot be deleted');
  await q('DELETE FROM sessions WHERE user_id=$1', [id]);
  await q('DELETE FROM users WHERE id=$1', [id]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ */
/* Static site                                                         */
/* ------------------------------------------------------------------ */
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/vendor/jspdf.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules/jspdf/dist/jspdf.umd.min.js')));
app.get('/vendor/jspdf-autotable.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules/jspdf-autotable/dist/jspdf.plugin.autotable.min.js')));
/* ---------- Phone reminders (web push – built in, no extra package or paid service) ----------
   Each person taps "Turn on phone reminders" once on each phone/computer; the browser gives an address that
   only this portal can send to (with its own key pair, created once and kept in the database). */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com|wns2-[a-z0-9-]+\.notify\.windows\.com)$/i;
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ub64 = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
let VAPID = null;
async function vapid() {
  if (VAPID) return VAPID;
  const get = async () => { const r = (await q("SELECT v FROM app_kv WHERE k='vapid'")).rows[0]; return r ? (typeof r.v === 'string' ? JSON.parse(r.v) : r.v) : null; };
  let jwk = await get();
  if (!jwk) { const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await q("INSERT INTO app_kv(k,v) VALUES('vapid',$1) ON CONFLICT (k) DO NOTHING", [JSON.stringify(privateKey.export({ format: 'jwk' }))]); jwk = await get(); }
  VAPID = { key: crypto.createPrivateKey({ key: jwk, format: 'jwk' }), pub: b64u(Buffer.concat([Buffer.from([4]), ub64(jwk.x), ub64(jwk.y)])) };
  return VAPID;
}
const hkdf = (salt, ikm, info, len) => { const prk = crypto.createHmac('sha256', salt).update(ikm).digest(); return crypto.createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len); };
// RFC 8291 message encryption (aes128gcm)
function pushEncrypt(sub, text) {
  const ua = ub64(sub.keys.p256dh), auth = ub64(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); const as = ecdh.getPublicKey();
  const ikm = hkdf(auth, ecdh.computeSecret(ua), Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16), nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head.writeUInt8(65, 20);
  return Buffer.concat([head, as, ct]);
}
function vapidJwt(aud, key) {
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const p = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: process.env.PUSH_CONTACT || (process.env.RENDER_EXTERNAL_URL || 'https://aculife-ib.onrender.com').replace(/\/$/, '') }));
  return `${h}.${p}.${b64u(crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }))}`;
}
async function pushSend(sub, msg) {
  const v = await vapid(); const u = new URL(sub.endpoint);
  const r = await fetch(sub.endpoint, { method: 'POST', body: pushEncrypt(sub, JSON.stringify(msg)),
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', TTL: '86400', Urgency: 'high', Authorization: `vapid t=${vapidJwt(u.origin, v.key)}, k=${v.pub}` } });
  return r.status;
}
async function notify(logins, msg) {
  logins = [...new Set(logins.filter(Boolean))]; if (!logins.length) return 0;
  const subs = (await q('SELECT id,data FROM push_subs WHERE login_id = ANY($1)', [logins])).rows; let sent = 0;
  for (const s of subs) {
    try { const st = await pushSend(parse(s.data), msg);
      if (st === 404 || st === 410) await q('DELETE FROM push_subs WHERE id=$1', [s.id]); else if (st >= 400) console.warn('Phone reminder not delivered:', st); else sent++;
    } catch (e) { console.warn('Phone reminder failed:', e.message); }
  }
  return sent;
}
const adminLogins = async () => (await q("SELECT login_id FROM users WHERE role IN ('admin','super') AND active")).rows.map(r => r.login_id);
const nameOf = async id => { const r = (await q('SELECT name FROM users WHERE login_id=$1', [id])).rows[0]; return (r && r.name) || id; };
const cut = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
// instant messages – sent in the background so the person's click never waits for it
function pushEvent(kind, row, actor, extra) {
  setImmediate(() => (async () => {
    if (!(await q('SELECT 1 FROM push_subs LIMIT 1')).rows.length) return;
    const d = parse(row.data) || {}; const who = await nameOf(actor.login_id); const x = extra || {};
    const isPa = kind.startsWith('pa'); const K = isPa ? (PAE.KINDS[row.kind] || {}) : null;
    const what = isPa ? cut([d.no, d.distributor, d.country].filter(Boolean).join(' · '), 110) : cut([d.no, d.subject, d.territory].filter(Boolean).join(' · '), 110);
    const val = isPa ? (() => { try { const t = PAE.totals(d).biz; return t ? ` · $${Math.round(t).toLocaleString('en-US')}` : ''; } catch (e) { return ''; } })() : (d.claimValue ? ` · USD ${d.claimValue}` : '');
    const admins = (await adminLogins()).filter(l => l !== actor.login_id);
    if (kind === 'noteSubmitted') return notify(admins, { title: '📝 Approval note waiting for you', body: `${what}${val}\nRaised by ${who}`, url: '/#home', tag: 'n' + row.id });
    if (kind === 'paSubmitted') return notify(admins, { title: `💲 Price approval waiting for you${K && K.name ? ' – ' + K.name.replace(/^Price Approval\s*[–-]\s*/, '') : ''}`, body: `${what}${val}\nRaised by ${who}`, url: '/#home', tag: 'p' + row.id });
    if (kind === 'noteScan' || kind === 'paScan') return notify(admins, { title: '📎 Signed copy uploaded', body: `${what}\n${x.fname || ''} – by ${who}`, url: '/#home', tag: (isPa ? 'p' : 'n') + row.id + 's' });
    if (kind === 'noteDecided' || kind === 'paDecided') {
      if (!row.created_by || row.created_by === actor.login_id) return;
      const t = { Approved: '✅ Approved', Returned: '↩️ Returned for changes', Rejected: '❌ Rejected', Final: '🏁 Finally approved' }[x.status] || x.status;
      return notify([row.created_by], { title: `${t}: ${isPa ? 'price approval' : 'approval note'}`, body: `${what}${x.comment ? '\n“' + cut(x.comment, 120) + '”' : ''}\nby ${who}`, url: isPa ? '/#price-approval' : '/#approval-notes', tag: (isPa ? 'p' : 'n') + row.id + 'd' });
    }
  })().catch(e => console.warn('Phone reminder:', e.message)));
}
function pushNewSheet(title, regions, meta) {
  setImmediate(() => (async () => {
    if (!(await q('SELECT 1 FROM push_subs LIMIT 1')).rows.length) return;
    const users = (await q("SELECT * FROM users WHERE active AND role='region' AND login_id IN (SELECT login_id FROM push_subs)")).rows
      .filter(u => userMods(u).includes(meta && meta.book ? 'review-sheet' : 'working-sheets') && (u.ws_all || userRegions(u).some(r => regions.includes(r))));
    const rb = meta && meta.book ? WS_BOOKS[meta.book] : '';
    if (users.length) await notify(users.map(u => u.login_id), { title: rb ? `🔎 New review sheet – ${rb}` : '📑 New working sheet to fill', body: `${cut(title, 90)}${meta && meta.due ? '\nPlease fill by ' + meta.due.split('-').reverse().join('-') : ''}`, url: rb ? '/#review-sheet' : '/#working-sheets', tag: 'ws' });
  })().catch(e => console.warn('Phone reminder:', e.message)));
}
// daily reminders (India time, Monday–Saturday): 9 AM – admins' pending list and the team's overdue tasks; 5 PM – tasks not updated today
async function onceToday(day, kind) { return (await q('INSERT INTO push_log(day,kind) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING day', [day, kind])).rowCount > 0; }
async function teamTasks(day) {
  const users = (await q("SELECT * FROM users WHERE active AND role NOT IN ('admin','super') AND login_id IN (SELECT login_id FROM push_subs)")).rows;
  if (!users.length) return [];
  const rows = (await q('SELECT t.region, t.data, p.data AS pdata FROM prio_tasks t JOIN priority p ON p.id = t.partner_id')).rows
    .map(r => ({ region: r.region, t: parse(r.data) || {}, p: parse(r.pdata) || {} })).filter(x => x.t.status !== 'Done');
  const out = [];
  for (const u of users) { if (!userMods(u).includes('priority-sheet')) continue; const gate = await recordGate(u); out.push({ u, open: rows.filter(x => gate(x.region, x.p.createdBy)) }); }
  return out;
}
async function morningReminders(day) {
  const n = (await q("SELECT status, COUNT(*)::int c FROM notes WHERE status IN ('Submitted','Approved') GROUP BY status")).rows;
  const p = (await q("SELECT status, COUNT(*)::int c FROM price_approvals WHERE status IN ('Submitted','Approved') GROUP BY status")).rows;
  const c = (l, st) => (l.find(x => x.status === st) || { c: 0 }).c;
  const nS = c(n, 'Submitted'), pS = c(p, 'Submitted'), fin = c(n, 'Approved') + c(p, 'Approved');
  if (nS + pS + fin) {
    const parts = []; if (nS) parts.push(`${nS} approval note${nS > 1 ? 's' : ''}`); if (pS) parts.push(`${pS} price approval${pS > 1 ? 's' : ''}`);
    await notify(await adminLogins(), { title: '☀️ Good morning – pending on Aculife-IB', body: [parts.length ? `${parts.join(' and ')} waiting for your approval` : '', fin ? `${fin} approved – awaiting final sign-off` : ''].filter(Boolean).join('\n'), url: '/#home', tag: 'morning' });
  }
  for (const { u, open } of await teamTasks(day)) {
    const od = open.filter(x => x.t.tcd && x.t.tcd < day).sort((a, b) => a.t.tcd.localeCompare(b.t.tcd));
    if (od.length) await notify([u.login_id], { title: `⏰ ${od.length} overdue task${od.length > 1 ? 's' : ''} on your Task Sheet`, body: cut([...new Set(od.map(x => x.p.partner))].join(', '), 140) + '\nPlease update the status or the target date.', url: '/#priority-sheet', tag: 'overdue' });
  }
}
async function eveningReminders(day) {
  for (const { u, open } of await teamTasks(day)) {
    const nu = open.filter(x => !(x.t.updates || []).some(up => up.on === day && !up.system));
    if (nu.length) await notify([u.login_id], { title: `📋 Task Sheet: ${nu.length} task${nu.length > 1 ? 's' : ''} not updated today`, body: 'Please add today’s update before the end of the day.', url: '/#priority-sheet', tag: 'evening' });
  }
}
async function remindersTick() {
  const now = new Date(Date.now() + 330 * 60000); const day = now.toISOString().slice(0, 10); const hh = now.getUTCHours();
  if (now.getUTCDay() === 0) return; // Sunday
  if (!(await q('SELECT 1 FROM push_subs LIMIT 1')).rows.length) return;
  if (hh >= 9 && hh < 12 && await onceToday(day, 'morning')) await morningReminders(day);
  if (hh >= 17 && hh < 20 && await onceToday(day, 'evening')) await eveningReminders(day);
}
app.get('/api/push/key', auth, wrap(async (req, res) => res.json({ key: (await vapid()).pub })));
app.get('/api/push/status', auth, wrap(async (req, res) => res.json({ devices: (await q('SELECT COUNT(*)::int c FROM push_subs WHERE login_id=$1', [req.user.login_id])).rows[0].c })));
app.post('/api/push/subscribe', auth, wrap(async (req, res) => {
  const s = (req.body || {}).sub || {}; let u;
  try { u = new URL(String(s.endpoint || '')); } catch (e) { return bad(res, 'This browser gave an invalid address'); }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname)) return bad(res, 'This browser\'s notification service is not supported');
  if (!s.keys || !/^[A-Za-z0-9_-]{80,100}$/.test(String(s.keys.p256dh || '')) || !/^[A-Za-z0-9_-]{16,30}$/.test(String(s.keys.auth || ''))) return bad(res, 'This browser gave invalid keys');
  const sub = { endpoint: u.href, keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) } };
  await q(`INSERT INTO push_subs(login_id,endpoint,data,device) VALUES($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET login_id=EXCLUDED.login_id, data=EXCLUDED.data, device=EXCLUDED.device, created_at=NOW()`,
    [req.user.login_id, sub.endpoint, JSON.stringify(sub), str(req.body.device, 120)]);
  res.json({ ok: true });
}));
app.post('/api/push/unsubscribe', auth, wrap(async (req, res) => { await q('DELETE FROM push_subs WHERE endpoint=$1 AND login_id=$2', [String((req.body || {}).endpoint || ''), req.user.login_id]); res.json({ ok: true }); }));
app.post('/api/push/test', auth, wrap(async (req, res) => {
  const n = await notify([req.user.login_id], { title: '🔔 Aculife-IB reminders are on', body: 'You will get your reminders on this device.', url: '/#home', tag: 'test' });
  res.json({ ok: true, sent: n });
}));

/* ---------- Monthly Planner ----------
   One sheet per month. IB team fills A–AB for its own regions and adds rows (only admins delete);
   PPC (AC–AF), Finance (AG) and Logistics (AH–AO) fill their columns for every region.
   A date that is changed keeps the earlier date (shown struck out). On the 1st, CF = Yes rows move to the new month. */
const MPE = require(findFile('mp-engine.js') || './mp-engine.js');
let MP_GEN = null; // generic names master: [name, pack size, container, mfg unit]
async function mpGenerics() {
  if (MP_GEN) return MP_GEN;
  const r = (await q("SELECT v FROM app_kv WHERE k='mp_generics'")).rows[0];
  if (r) MP_GEN = parse(r.v);
  else { try { MP_GEN = JSON.parse(fs.readFileSync(findFile('mp-generics.json'), 'utf8')); } catch (e) { MP_GEN = []; console.warn('mp-generics.json not found – generic list is empty'); } }
  return MP_GEN;
}
const mpTeam = u => (isAdmin(u) ? 'admin' : MP_TEAMS.includes(u.role) ? u.role : 'ib');
const istYm = (shift = 0) => { const d = new Date(Date.now() + 330 * 60000); let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1 + shift; while (m > 12) { m -= 12; y++; } return MPE.ym(y, m); };
async function mpEnsure(ymv) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ymv)) return false;
  const prev = (await q('SELECT fx FROM mp_months WHERE ym < $1 ORDER BY ym DESC LIMIT 1', [ymv])).rows[0];
  await q('INSERT INTO mp_months(ym, fx, ib_all) VALUES($1,$2,$3) ON CONFLICT (ym) DO NOTHING', [ymv, prev ? prev.fx : 93, ymv <= '2026-12']);
  return true;
}
// rows marked CF = Yes in a month are copied into the next month (once per row), with everything filled so far
// copies CF = Yes rows into the next month – the original stays where it is (onlyId: just that row)
async function mpCarry(fromYm, by, onlyId) {
  const toYm = MPE.ymNext(fromYm); await mpEnsure(toYm);
  const src = (await q(`SELECT * FROM mp_rows WHERE ym=$1 AND data->>'cf' = 'Yes' AND id NOT IN (SELECT src_id FROM mp_rows WHERE ym=$2 AND src_id IS NOT NULL)${onlyId ? ' AND id=$3' : ''} ORDER BY seq`, onlyId ? [fromYm, toYm, onlyId] : [fromYm, toYm])).rows;
  let seq = ((await q('SELECT MAX(seq) m FROM mp_rows WHERE ym=$1', [toYm])).rows[0].m || 0);
  for (const r of src) await q("INSERT INTO mp_rows(ym,seq,region,country,data,hist,carried,src_id,created_by,updated_by,updated_at,status,submitted_by,submitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,NOW(),$10,$11,$12)",
    [toYm, ++seq, r.region, r.country, JSON.stringify(parse(r.data)), JSON.stringify(parse(r.hist) || {}), fromYm, r.id, by || 'system',
     r.status === 'draft' ? 'draft' : 'submitted', r.submitted_by || null, r.submitted_at || null]); // a draft stays a draft
  return src.length;
}
async function mpTick() {
  const cur = istYm(0); await mpEnsure(cur); await mpEnsure(istYm(1)); await mpEnsure(istYm(2)); // this month and the next two are always open
  const prev = MPE.ymPrev(cur);
  if ((await q('SELECT 1 FROM mp_months WHERE ym=$1', [prev])).rows.length && (await q("INSERT INTO push_log(day,kind) VALUES($1,'mp-carry') ON CONFLICT DO NOTHING RETURNING day", [cur])).rowCount) {
    const k = await mpCarry(prev, 'system'); if (k) console.log(`Monthly Planner: ${k} CF rows carried from ${prev} to ${cur}`);
  }
}
const mpRowOut = r => ({ id: String(r.id), seq: r.seq, region: r.region, country: r.country, d: parse(r.data) || {}, hist: parse(r.hist) || {}, carried: r.carried || undefined, by: r.updated_by || r.created_by, at: r.updated_at || r.created_at, createdBy: r.created_by, status: r.status || 'submitted', subBy: r.submitted_by || undefined, subAt: r.submitted_at || undefined });
// IB team: its regions' rows, drafts too; admin: submitted rows (drafts when asked); PPC / Finance / Imp-Exp / Logistics: submitted rows
async function mpRowsFor(u, ymv, drafts) {
  const all = (await q('SELECT * FROM mp_rows WHERE ym=$1 ORDER BY seq', [ymv])).rows;
  const team = mpTeam(u);
  if (team === 'ib') { const regs = await regionsFor(u); return all.filter(r => regs.includes(r.region)); }
  return all.filter(r => r.status !== 'draft' || (team === 'admin' && drafts));
}
app.get('/api/mp/meta', auth, wrap(async (req, res) => {
  await mpTick();
  const team = mpTeam(req.user); const regs = team === 'ib' ? await regionsFor(req.user) : null;
  const months = (await q(`SELECT m.ym, m.fx, COUNT(r.id) FILTER (WHERE ${team === 'ib' ? 'r.region = ANY($1)' : "r.status <> 'draft'"})::int AS rows,
    COUNT(r.id) FILTER (WHERE r.status ${team === 'ib' ? "IN ('draft','changed') AND r.region = ANY($1)" : "= 'draft'"})::int AS drafts
    FROM mp_months m LEFT JOIN mp_rows r ON r.ym = m.ym GROUP BY m.ym, m.fx ORDER BY m.ym DESC`, team === 'ib' ? [regs] : [])).rows;
  const st = await getSettings();
  res.json({ months: months.map(m => ({ ym: m.ym, fx: +m.fx, rows: m.rows, drafts: team === 'ib' || team === 'admin' ? m.drafts : 0 })), current: istYm(0), team: mpTeam(req.user), generics: await mpGenerics(),
    countries: Object.entries(st.countries || {}).map(([c, r]) => [c, r, (st.classes || {})[c] || '']), regions: st.regions || [] });
}));
app.get('/api/mp/months/:ym', auth, wrap(async (req, res) => {
  const m = (await q('SELECT * FROM mp_months WHERE ym=$1', [req.params.ym])).rows[0]; if (!m) return bad(res, 'Month not found', 404);
  res.json({ ym: m.ym, fx: +m.fx, ibAll: !!m.ib_all, rows: (await mpRowsFor(req.user, m.ym, req.query.drafts === '1')).map(mpRowOut) });
}));
app.post('/api/mp/months', auth, wrap(async (req, res) => { // admin opens another month
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can open a month', 403);
  const ymv = String((req.body || {}).ym || '');
  if (!(await mpEnsure(ymv))) return bad(res, 'Choose a month');
  await mpEnsure(MPE.ymNext(ymv)); await mpEnsure(MPE.ymNext(MPE.ymNext(ymv))); // the two months after it open too
  res.json({ ok: true });
}));
app.put('/api/mp/months/:ym', auth, wrap(async (req, res) => { // admin: exchange rate (V1) and "IB team fills all columns"
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can change this', 403);
  const b = req.body || {};
  if (!(await q('SELECT 1 FROM mp_months WHERE ym=$1', [req.params.ym])).rows.length) return bad(res, 'Month not found', 404);
  if (b.fx !== undefined) { const fx = MPE.n(b.fx); if (!(fx > 0 && fx < 10000)) return bad(res, 'Enter the exchange rate (INR per US$)'); await q('UPDATE mp_months SET fx=$1 WHERE ym=$2', [fx, req.params.ym]); }
  if (typeof b.ibAll === 'boolean') await q('UPDATE mp_months SET ib_all=$1 WHERE ym=$2', [b.ibAll, req.params.ym]);
  res.json({ ok: true });
}));
app.post('/api/mp/months/:ym/carry', auth, wrap(async (req, res) => { // admin: move CF = Yes rows to next month now
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can do this', 403);
  if (!(await q('SELECT 1 FROM mp_months WHERE ym=$1', [req.params.ym])).rows.length) return bad(res, 'Month not found', 404);
  res.json({ ok: true, carried: await mpCarry(req.params.ym, req.user.login_id), to: MPE.ymNext(req.params.ym) });
}));
// IB team (own regions) and admins add rows; the country decides Region and Classification
app.post('/api/mp/months/:ym/rows', auth, wrap(async (req, res) => {
  const team = mpTeam(req.user); if (team !== 'ib' && team !== 'admin') return bad(res, 'Only the IB team adds rows', 403);
  if (!(await q('SELECT 1 FROM mp_months WHERE ym=$1', [req.params.ym])).rows.length) return bad(res, 'Month not found', 404);
  const st = await getSettings(); const b = req.body || {};
  const key = Object.keys(st.countries || {}).find(c => wnorm(c) === wnorm(b.country)); if (!key) return bad(res, 'Choose the country');
  const region = st.countries[key];
  if (team === 'ib' && !(await regionsFor(req.user)).includes(region)) return bad(res, 'You can add rows only for your own regions', 403);
  const howMany = Math.min(20, Math.max(1, parseInt(b.count, 10) || 1));
  let seq = ((await q('SELECT MAX(seq) m FROM mp_rows WHERE ym=$1', [req.params.ym])).rows[0].m || 0); const ids = [];
  const d = { region, country: key, cls: (st.classes || {})[key] || '', bdm: str(b.bdm, 80) };
  const st0 = team === 'admin' ? 'submitted' : 'draft';
  for (let i = 0; i < howMany; i++) ids.push(String((await q('INSERT INTO mp_rows(ym,seq,region,country,data,created_by,status,submitted_by,submitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
    [req.params.ym, ++seq, region, key, JSON.stringify(d), req.user.login_id, st0, st0 === 'submitted' ? req.user.login_id : null, st0 === 'submitted' ? new Date() : null])).rows[0].id));
  res.json({ ok: true, ids });
}));
// save changed cells – each person only their own columns (and the IB team only its regions' rows)
app.put('/api/mp/rows', auth, wrap(async (req, res) => {
  const team = mpTeam(req.user); const admin = team === 'admin'; const items = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 2000) : [];
  const regs = await regionsFor(req.user); const st = await getSettings(); const gens = await mpGenerics();
  const genBy = new Map(gens.map(g => [String(g[0]).toLowerCase(), g]));
  let saved = 0; const errors = []; const ibAllOf = {};
  for (const it of items) {
    const r = (await q('SELECT * FROM mp_rows WHERE id=$1', [parseInt(it.id, 10) || 0])).rows[0]; if (!r) continue;
    if (!(r.ym in ibAllOf)) ibAllOf[r.ym] = !!((await q('SELECT ib_all FROM mp_months WHERE ym=$1', [r.ym])).rows[0] || {}).ib_all;
    if (team === 'ib' && !regs.includes(r.region)) { errors.push('row of another region'); continue; }
    if (!admin && team !== 'ib' && r.status === 'draft') continue; // not submitted yet
    const d = parse(r.data) || {}; const hist = parse(r.hist) || {}; let region = r.region, country = r.country, changed = false;
    const wasCf = d.cf === 'Yes';
    for (const [k, raw] of Object.entries(it.v || {})) {
      if (!MPE.canEdit(admin ? 'ib' : team, k, admin, ibAllOf[r.ym])) { errors.push(`${(MPE.BY[k] || {}).h || k}: not your column`); continue; }
      const c = MPE.BY[k]; let v = typeof raw === 'string' ? raw.trim() : raw === null || raw === undefined ? '' : String(raw);
      if (c.t === 'num') { if (v !== '' && MPE.n(v) === null) { errors.push(`${c.h}: numbers only`); continue; } v = v === '' ? '' : MPE.n(v); }
      else if (c.t === 'date') { if (v !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) { errors.push(`${c.h}: choose a date`); continue; } }
      else if (c.t === 'cf') { if (!MPE.CF.includes(v)) continue; }
      else if (c.t === 'inco') { if (v !== '' && !MPE.INCO.includes(v)) continue; }
      else if (c.t === 'country') {
        const key = Object.keys(st.countries || {}).find(x => wnorm(x) === wnorm(v)); if (!key) { errors.push('Country: choose from the list'); continue; }
        if (team === 'ib' && !regs.includes(st.countries[key])) { errors.push('Country: only your own regions'); continue; }
        v = key; region = st.countries[key]; country = key; d.region = region; d.cls = (st.classes || {})[key] || '';
      } else if (c.t === 'generic') {
        const g = genBy.get(String(v).toLowerCase()); if (v !== '' && !g) { errors.push('Generic Name: choose from the list'); continue; }
        if (g) { v = g[0]; d.pack = g[1]; d.container = g[2]; d.unit = g[3]; } else { d.pack = d.container = d.unit = ''; }
      } else v = str(v, c.t === 'long' ? 2000 : 300);
      if (MPE.HIST.includes(k) && d[k] && d[k] !== v) hist[k] = [...(hist[k] || []), d[k]].slice(-10); // keep the earlier date / comment, shown struck out
      if (d[k] !== v) { d[k] = v; changed = true; }
    }
    if (!changed) continue;
    // an IB change to a submitted row is marked 'changed' until the user submits it again
    const newSt = team === 'ib' && r.status === 'submitted' ? 'changed' : r.status;
    await q('UPDATE mp_rows SET data=$1, hist=$2, region=$3, country=$4, updated_by=$5, updated_at=NOW(), status=$7 WHERE id=$6', [JSON.stringify(d), JSON.stringify(hist), region, country, req.user.login_id, r.id, newSt]);
    saved++;
    // CF = Yes: the row stays in this month and a copy appears in next month straight away; back to No removes an untouched copy
    const isCf = d.cf === 'Yes';
    if (isCf && !wasCf) await mpCarry(r.ym, req.user.login_id, r.id);
    // until someone edits the copy, it follows the original's updates
    if (isCf && wasCf) await q("UPDATE mp_rows SET data=$1, hist=$2, region=$3, country=$4, created_at=NOW(), updated_at=NOW() WHERE src_id=$5 AND ym=$6 AND COALESCE(updated_by,created_by)=created_by AND updated_at - created_at < INTERVAL '2 seconds'",
      [JSON.stringify(d), JSON.stringify(hist), region, country, r.id, MPE.ymNext(r.ym)]);
    if (!isCf && wasCf) await q("DELETE FROM mp_rows WHERE src_id=$1 AND ym=$2 AND COALESCE(updated_by,created_by)=created_by AND updated_at - created_at < INTERVAL '2 seconds'", [r.id, MPE.ymNext(r.ym)]);
  }
  res.json({ ok: true, saved, errors: [...new Set(errors)].slice(0, 5) });
}));
// Submit: the IB user's draft rows of this month (its regions) go to admin and the other teams
app.post('/api/mp/months/:ym/submit', auth, wrap(async (req, res) => {
  const team = mpTeam(req.user); if (team !== 'ib' && team !== 'admin') return bad(res, 'Only the IB team submits plans', 403);
  const regs = team === 'ib' ? await regionsFor(req.user) : null;
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(x => parseInt(x, 10)).filter(Boolean) : null;
  const r = await q(`UPDATE mp_rows SET status='submitted', submitted_by=$2, submitted_at=NOW() WHERE ym=$1 AND status IN ('draft','changed')${regs ? ' AND region = ANY($3)' : ''}${ids ? ` AND id = ANY($${regs ? 4 : 3})` : ''} RETURNING id, region, country`,
    [req.params.ym, req.user.login_id, ...(regs ? [regs] : []), ...(ids ? [ids] : [])]);
  if (r.rowCount) await q("UPDATE mp_rows SET status='submitted', submitted_by=$2, submitted_at=NOW() WHERE status='draft' AND src_id = ANY($1)", [r.rows.map(x => x.id), req.user.login_id]);
  if (r.rowCount && team === 'ib') pushMpSubmitted(req.user, req.params.ym, r.rows);
  res.json({ ok: true, submitted: r.rowCount });
}));
function pushMpSubmitted(user, ymv, rows) {
  setImmediate(() => (async () => {
    if (!(await q('SELECT 1 FROM push_subs LIMIT 1')).rows.length) return;
    const who = await nameOf(user.login_id); const regs = [...new Set(rows.map(x => x.region))].join(', '); const ctys = [...new Set(rows.map(x => x.country))];
    await notify((await adminLogins()).filter(l => l !== user.login_id), { title: `🗓️ Monthly plan submitted – ${MPE.ymLabel(ymv)}`, body: `${rows.length} row${rows.length > 1 ? 's' : ''} · ${regs}\n${cut(ctys.join(', '), 100)}\nby ${who}`, url: '/#monthly-planner', tag: 'mp' + ymv });
  })().catch(e => console.warn('Phone reminder:', e.message)));
}
app.delete('/api/mp/rows/:id', auth, wrap(async (req, res) => {
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can delete rows', 403);
  await q('DELETE FROM mp_rows WHERE id=$1', [parseInt(req.params.id, 10) || 0]); res.json({ ok: true });
}));
app.get('/api/mp/months/:ym/xlsx', auth, wrap(async (req, res) => {
  const m = (await q('SELECT * FROM mp_months WHERE ym=$1', [req.params.ym])).rows[0]; if (!m) return bad(res, 'Month not found', 404);
  let rows = (await mpRowsFor(req.user, m.ym, req.query.drafts === '1')).map(mpRowOut);
  const reg = String(req.query.region || ''), cty = String(req.query.country || '');
  if (reg && reg !== 'ALL') rows = rows.filter(r => r.region === reg); if (cty && cty !== 'ALL') rows = rows.filter(r => r.country === cty);
  const ExcelJS = require('exceljs');
  const wb = await MPE.toXlsx(ExcelJS, { ym: m.ym, fx: +m.fx }, rows, { regionOrder: (await getSettings()).regions });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Monthly_Plan_${MPE.ymLabel(m.ym).replace(' ', '_')}${reg && reg !== 'ALL' ? '_' + reg.replace(/[^A-Za-z0-9]+/g, '_') : ''}.xlsx"`);
  await wb.xlsx.write(res); res.end();
}));
// admin: replace the generic names master from an Excel file (sheet with Generic Name, Mfg_Unit, Pack Size, Container)
app.post('/api/mp/generics', auth, express.raw({ type: () => true, limit: '20mb' }), wrap(async (req, res) => {
  if (!isAdmin(req.user)) return bad(res, 'Only an admin can update the master', 403);
  const ExcelJS = require('exceljs'); const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(req.body); } catch (e) { return bad(res, 'Could not read the file – please upload an Excel .xlsx file'); }
  let out = null;
  wb.eachSheet(ws => { if (out) return; const h = (ws.getRow(1).values || []).map(x => String(x || '').trim().toLowerCase());
    const ci = { name: h.indexOf('generic name'), unit: h.findIndex(x => /mfg/.test(x)), pack: h.findIndex(x => /pack size/.test(x)), cont: h.indexOf('container') };
    if (ci.name < 1) return; const list = []; const seen = new Set();
    ws.eachRow((row, i) => { if (i === 1) return; const g = c => (c > 0 ? String(wsCell(row.getCell(c).value) || '').replace(/_x000D_|\s+/g, ' ').trim() : '');
      const nm = g(ci.name); if (!nm || seen.has(nm.toLowerCase())) return; seen.add(nm.toLowerCase()); list.push([nm, g(ci.pack), g(ci.cont), g(ci.unit)]); });
    if (list.length) out = list; });
  if (!out) return bad(res, 'No sheet with a "Generic Name" column was found');
  await q("INSERT INTO app_kv(k,v) VALUES('mp_generics',$1) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v", [JSON.stringify(out)]); MP_GEN = out;
  res.json({ ok: true, count: out.length });
}));

// Import a month from Excel (admin) – the Monthly Planner format, as the ⬇ Excel download gives it.
// Struck-out text in a cell becomes the struck-out history; total rows are skipped; replace=1 first clears the month.
const MP_CTY_ALIAS = { UAE: 'Utd.Arab Emir.', 'U.A.E.': 'Utd.Arab Emir.', 'UNITED ARAB EMIRATES': 'Utd.Arab Emir.', UK: 'United Kingdom', 'U.K.': 'United Kingdom', DR: 'Dominican Rep.', 'DOMINICAN REPUBLIC': 'Dominican Rep.', 'SRI LANKA': 'Srilanka', DRC: 'Dem. Rep. Congo' };
function mpDates(txt) { // every date written in a text, as yyyy-mm-dd
  const out = []; const re = /(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/g; let m;
  while ((m = re.exec(String(txt || '')))) {
    let y, mo, d; if (m[1]) { y = +m[1]; mo = +m[2]; d = +m[3]; } else { d = +m[4]; mo = +m[5]; y = +m[6]; if (y < 100) y += 2000; }
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y > 2000 && y < 2100) out.push(`${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
  }
  return out;
}
function mpCellParts(v) { // → { cur: text or Date or number, old: [struck-out texts] }
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if (Array.isArray(v.richText)) { const old = [], cur = [];
      v.richText.forEach(r => { const t = String(r.text || ''); ((r.font && r.font.strike) ? old : cur).push(t); });
      return { cur: cur.join('').trim(), old: old.join('\n').split(/\n+/).map(x => x.trim()).filter(Boolean) }; }
    if ('result' in v) return { cur: v.result, old: [] };
    if ('text' in v) return { cur: v.text, old: [] };
    if ('error' in v) return { cur: '', old: [] };
  }
  return { cur: v, old: [] };
}
app.post('/api/mp/months/:ym/import', auth, express.raw({ type: () => true, limit: '20mb' }), wrap(async (req, res) => {
  if (mpTeam(req.user) !== 'admin') return bad(res, 'Only an admin can import a month', 403);
  const ymv = req.params.ym; if (!(await q('SELECT 1 FROM mp_months WHERE ym=$1', [ymv])).rows.length) return bad(res, 'Month not found', 404);
  const ExcelJS = require('exceljs'); const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(req.body); } catch (e) { return bad(res, 'Could not read the file – please upload an Excel .xlsx file'); }
  const ws = wb.worksheets.find(w => w.state !== 'hidden' && /country/i.test(String(wsCell(w.getRow(1).getCell(MPE.BY.country.i + 1).value) || '')) && /generic/i.test(String(wsCell(w.getRow(1).getCell(MPE.BY.generic.i + 1).value) || '')));
  if (!ws) return bad(res, 'Please use the Monthly Planner Excel format (columns A–AO, as the ⬇ Excel button gives it)');
  const st = await getSettings(); const ctys = Object.keys(st.countries || {}); const nz = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const ctyOf = raw => { const t = String(raw || '').trim(); const al = MP_CTY_ALIAS[t.toUpperCase()]; return ctys.find(c => nz(c) === nz(al || t)) || null; };
  const gens = await mpGenerics(); const genBy = new Map(gens.map(g => [String(g[0]).trim().toLowerCase(), g]));
  const NOTE = { ib: 'ibdNote', ppc: 'ppcNote', finance: 'payStatus', impexp: 'bookStatus', logistics: 'logNote' };
  const rows = [], warn = [];
  ws.eachRow((row, i) => {
    if (i === 1) return;
    const get = k => mpCellParts(row.getCell(MPE.BY[k].i + 1).value);
    const cRaw = String(wsCell(get('country').cur) || '').trim();
    if (!cRaw || /total/i.test(cRaw)) return;
    const key = ctyOf(cRaw); if (!key) { warn.push(`Row ${i}: country "${cRaw}" is not in Regions & Countries`); return; }
    const d = { country: key, region: st.countries[key], cls: (st.classes || {})[key] || '' }, hist = {}, notes = {};
    for (const c of MPE.COLS) {
      if (c.t === 'calc' || c.k === 'country' || c.k === 'region' || c.k === 'cls') continue;
      const { cur, old } = get(c.k);
      if (c.t === 'date') {
        const now = cur instanceof Date ? [cur.toISOString().slice(0, 10)] : mpDates(cur);
        const was = old.flatMap(mpDates).concat(now.slice(0, -1));
        if (now.length) d[c.k] = now[now.length - 1];
        else { const t = String(wsCell(cur) || '').trim(); if (t) (notes[NOTE[c.team]] = notes[NOTE[c.team]] || []).push(`${c.h.replace(/\s*ddmmyy$/i, '')}: ${t}`); }
        if (was.length) hist[c.k] = was.slice(-10);
        continue;
      }
      let t = cur instanceof Date ? cur.toISOString().slice(0, 10) : String(wsCell(cur) == null ? '' : wsCell(cur)).replace(/_x000D_/g, '').trim();
      if (t === '\u00a0') t = '';
      if (c.t === 'num') { if (t === '') continue; const x = MPE.n(t); if (x === null) { (notes[NOTE[c.team]] = notes[NOTE[c.team]] || []).push(`${c.h}: ${t}`); continue; } d[c.k] = x; continue; }
      if (c.t === 'cf') { if (/^y/i.test(t)) d.cf = 'Yes'; else if (/^n/i.test(t)) d.cf = 'No'; continue; }
      if (c.t === 'inco') { if (!t) continue; d.inco = /^cif/i.test(t) ? 'CIF' : /^fob/i.test(t) ? 'FOB' : /ex[\s-]*(works|factory|w\b)|^exw/i.test(t) ? 'Ex-Factory' : t; continue; }
      if (t) d[c.k] = t.slice(0, 2000);
      if (old.length && MPE.HIST.includes(c.k)) hist[c.k] = old.slice(-10);
    }
    for (const [k, list] of Object.entries(notes)) d[k] = [d[k], ...list].filter(Boolean).join('\n');
    const g = d.generic && genBy.get(String(d.generic).trim().toLowerCase());
    if (g) { if (g[1]) d.pack = g[1]; if (g[2]) d.container = g[2]; if (g[3]) d.unit = g[3]; }
    rows.push({ d, hist });
  });
  if (!rows.length) return bad(res, 'No plan rows were found in the file' + (warn.length ? ' – ' + warn.slice(0, 3).join('; ') : ''));
  const replace = req.query.replace === '1';
  if (replace) await q('DELETE FROM mp_rows WHERE ym=$1', [ymv]);
  let seq = replace ? 0 : ((await q('SELECT MAX(seq) m FROM mp_rows WHERE ym=$1', [ymv])).rows[0].m || 0);
  for (const r of rows) await q("INSERT INTO mp_rows(ym,seq,region,country,data,hist,created_by,updated_by,updated_at,status,submitted_by,submitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7,NOW(),'submitted',$7,NOW())",
    [ymv, ++seq, r.d.region, r.d.country, JSON.stringify(r.d), JSON.stringify(r.hist), req.user.login_id]);
  // CF = Yes rows also go into next month, as when saved by hand
  if (rows.some(r => r.d.cf === 'Yes')) await mpCarry(ymv, req.user.login_id);
  res.json({ ok: true, added: rows.length, replaced: replace, warnings: warn.slice(0, 20) });
}));

// Phone / desktop app install files (manifest, service worker, icons) – found wherever they were uploaded.
const APP_FILES = { '/mp-engine.js': 'text/javascript', '/fieldwork-engine.js': 'text/javascript', '/pa-engine.js': 'text/javascript', '/worksheet-engine.js': 'text/javascript', '/manifest.webmanifest': 'application/manifest+json', '/sw.js': 'text/javascript', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/icon-maskable-512.png': 'image/png', '/apple-touch-icon.png': 'image/png' };
for (const [route, type] of Object.entries(APP_FILES)) {
  const file = findFile(route.slice(1));
  if (!file) { console.error(route.slice(1) + ' not found – upload it inside the public folder to enable "Install app".'); continue; }
  app.get(route, (req, res) => { res.type(type); res.setHeader('Cache-Control', route === '/sw.js' || route === '/manifest.webmanifest' || route.endsWith('.js') ? 'no-cache' : 'public, max-age=604800'); if (route === '/sw.js') res.setHeader('Service-Worker-Allowed', '/'); res.sendFile(file); });
}
app.get('/favicon.ico', (req, res) => { const f = findFile('icon-192.png'); if (!f) return res.status(404).end(); res.type('image/png'); res.sendFile(f); });
// The web page: public/index.html, or wherever index.html was uploaded.
function findPage() {
  const preferred = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(preferred)) return preferred;
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
    for (const e of entries) if (e.isFile() && e.name.toLowerCase() === 'index.html') return path.join(dir, e.name);
    if (depth >= 3) return null;
    for (const e of entries) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const hit = walk(path.join(dir, e.name), depth + 1); if (hit) return hit;
    }
    return null;
  };
  return walk(__dirname, 0);
}
const PAGE = findPage();
if (PAGE) console.log('Web page:', path.relative(__dirname, PAGE));
else console.error('index.html NOT FOUND – upload the public folder (with index.html) to GitHub.');
app.use('/api', (req, res) => bad(res, 'Not found', 404));
app.get('*', (req, res) => {
  if (!PAGE) return res.status(500).type('text').send('Aculife-IB Portal: the web page file (public/index.html) is missing. Upload the "public" folder to GitHub and deploy again.');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(PAGE);
});
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return bad(res, 'This note is too large – remove or crop some images.', 413);
  console.error(err);
  bad(res, 'Something went wrong. Please try again.', 500);
});

(async () => {
  if (!pool) pool = await connectPg();
  await migrate();
  await seed();
  await loadSales();
  await loadPrt();
  app.listen(PORT, () => console.log(`Aculife-IB Portal running on port ${PORT}`));
  setTimeout(() => remindersTick().catch(e => console.warn('Reminders:', e.message)), 30000);
  setInterval(() => remindersTick().catch(e => console.warn('Reminders:', e.message)), 60000);
  setTimeout(() => mpTick().catch(e => console.warn('Monthly Planner:', e.message)), 20000);
  setInterval(() => mpTick().catch(e => console.warn('Monthly Planner:', e.message)), 5 * 60000);
})().catch(e => { console.error('Startup failed:', e); process.exit(1); });
