// Shift signups. The server side.
//
// How a month works (months.status):
//   draft       admins add the candidate shifts. Volunteers see nothing yet.
//   open        the signup form is shown to everyone until the deadline.
//   scheduling  signups are closed; admins assign people on the shift cards.
//   published   the schedule appears on the public page and in the calendar feed.
// Admins move a month between stages by hand. Nothing runs on a timer: an open
// month simply stops taking signups once its deadline (a date, inclusive) is past.
//
// Data:
//   months        one row per calendar month ('2027-01').
//   shifts        candidate shifts in a month (date, start, end, optional label).
//                 running = 0 means admins decided not to run it ("not running").
//   volunteers    people who signed up. Name and contact are private to admins; the
//                 public page shows "First L." only. token_hash identifies a returning
//                 volunteer (their phone keeps the token; they can also save an edit link).
//   responses     a volunteer's answer for one month: how many shifts they'd like (1, 2, 3+).
//   availability  which shifts they could do, and in what role. Replaced on each edit
//                 (old rows are marked deleted, never erased).
//   assignments   who admins put on each shift. removed_at = taken off again.
//                 dropout_at = the volunteer said "can't make it anymore" (admins decide).
//   log           what admins did, with the name they gave when logging in.
//
// Access:
//   The public page and signup form are open to anyone (the page is linked from the
//   main website). Signups can be protected by Cloudflare Turnstile.
//   Admin actions need the shared password (ADMIN_PASSWORD secret). Logging in sets a
//   signed cookie; changing the password logs everyone out. Failed logins are rate-limited.
//   If ADMIN_PASSWORD isn't set, admin login is refused (fails closed).

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import PAGE from './page.html';

const app = new Hono();

const ROLES = ['lead', 'full', 'partial', 'shadow'];
const ROLE_NAMES = { lead: 'Shift Lead', full: 'Full Shift', partial: 'Partial Shift', shadow: 'Shadowing' };
const STATUSES = ['draft', 'open', 'scheduling', 'published'];
const MAX_CHOICES = ['1', '2', '3+'];
const MIN_PASSWORD_LENGTH = 1; // any non-empty password; the login rate limit does the protecting
const SESSION_DAYS = 30;
const COOKIE = 'shifts_admin';

// ---------- Database schema, applied in numbered steps ----------
// To change the schema later, ADD a new entry to the end of this list.
// Never edit an entry that has already been deployed.
const MIGRATIONS = [
  // 1: first version
  [
    `CREATE TABLE IF NOT EXISTS months (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       ym TEXT NOT NULL,                 -- '2027-01'
       status TEXT NOT NULL DEFAULT 'draft',
       deadline TEXT,                    -- last day to sign up (YYYY-MM-DD), inclusive
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       published_at TEXT,
       deleted_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS shifts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       month_id INTEGER NOT NULL,
       date TEXT NOT NULL,               -- YYYY-MM-DD
       start_time TEXT NOT NULL,         -- HH:MM, local time
       end_time TEXT NOT NULL,
       label TEXT NOT NULL DEFAULT '',
       running INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       deleted_at TEXT)`,
    `CREATE INDEX IF NOT EXISTS shifts_by_month ON shifts(month_id) WHERE deleted_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS volunteers (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL,
       phone TEXT NOT NULL DEFAULT '',
       email TEXT NOT NULL DEFAULT '',
       token_hash TEXT,                  -- NULL for people admins added by hand
       added_by TEXT,                    -- admin name, if added by hand
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       deleted_at TEXT)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS volunteers_token ON volunteers(token_hash) WHERE token_hash IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS responses (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       month_id INTEGER NOT NULL,
       volunteer_id INTEGER NOT NULL,
       max_shifts TEXT NOT NULL,         -- '1' | '2' | '3+'
       note TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       deleted_at TEXT)`,
    `CREATE INDEX IF NOT EXISTS responses_by_month ON responses(month_id, volunteer_id) WHERE deleted_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS availability (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       response_id INTEGER NOT NULL,
       shift_id INTEGER NOT NULL,
       role TEXT NOT NULL,               -- lead | full | partial | shadow
       detail TEXT NOT NULL DEFAULT '',  -- for partial: which part
       created_at TEXT NOT NULL,
       deleted_at TEXT)`,
    `CREATE INDEX IF NOT EXISTS availability_by_response ON availability(response_id) WHERE deleted_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS assignments (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       shift_id INTEGER NOT NULL,
       volunteer_id INTEGER NOT NULL,
       role TEXT NOT NULL,
       detail TEXT NOT NULL DEFAULT '',
       assigned_by TEXT,
       created_at TEXT NOT NULL,
       removed_at TEXT,
       removed_by TEXT,
       dropout_at TEXT,
       dropout_note TEXT NOT NULL DEFAULT '')`,
    `CREATE INDEX IF NOT EXISTS assignments_by_shift ON assignments(shift_id) WHERE removed_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS log (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       month_id INTEGER,
       at TEXT NOT NULL,
       by TEXT,
       text TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS log_by_month ON log(month_id, at)`,
    `CREATE TABLE IF NOT EXISTS login_failures (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       ip TEXT NOT NULL,
       at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS login_failures_at ON login_failures(at)`,
  ],
  // 2: email
  [
    // Extra personal links. Each email carries a fresh link; all of a person's links keep working.
    `CREATE TABLE IF NOT EXISTS volunteer_tokens (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       volunteer_id INTEGER NOT NULL,
       token_hash TEXT NOT NULL UNIQUE,
       created_at TEXT NOT NULL)`,
    // What each person was last emailed about their shifts in a month, so "send updates"
    // only emails people whose shifts changed since.
    `CREATE TABLE IF NOT EXISTS notified (
       month_id INTEGER NOT NULL,
       volunteer_id INTEGER NOT NULL,
       summary TEXT NOT NULL,
       at TEXT NOT NULL,
       PRIMARY KEY (month_id, volunteer_id))`,
    `CREATE TABLE IF NOT EXISTS email_log (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       at TEXT NOT NULL,
       volunteer_id INTEGER,
       month_id INTEGER,
       kind TEXT NOT NULL,
       to_addr TEXT NOT NULL,
       ok INTEGER NOT NULL,
       error TEXT NOT NULL DEFAULT '')`,
    `CREATE INDEX IF NOT EXISTS email_log_at ON email_log(at)`,
    // "Email me my link" requests, for rate limiting.
    `CREATE TABLE IF NOT EXISTS link_requests (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       at TEXT NOT NULL,
       ip TEXT NOT NULL,
       email TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS link_requests_at ON link_requests(at)`,
  ],
  // 3: help / feedback messages
  [
    `CREATE TABLE IF NOT EXISTS feedback (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       at TEXT NOT NULL,
       volunteer_id INTEGER,
       name TEXT NOT NULL,
       email TEXT NOT NULL,
       message TEXT NOT NULL,
       ip TEXT NOT NULL DEFAULT '',
       done_at TEXT,
       done_by TEXT)`,
    `CREATE INDEX IF NOT EXISTS feedback_at ON feedback(at)`,
  ],
  // 4: people can add themselves to published shifts from the calendar
  [
    `ALTER TABLE assignments ADD COLUMN self_joined INTEGER NOT NULL DEFAULT 0`,
  ],
  // 5: notes volunteers send about a shift they're on ("Add a note"), shown to admins on the card
  [
    `ALTER TABLE assignments ADD COLUMN vnote TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE assignments ADD COLUMN vnote_at TEXT`,
  ],
  // 6: a Shift Lead asking to be taken off (they stay on until an admin acts)
  [
    `ALTER TABLE assignments ADD COLUMN cancel_requested_at TEXT`,
  ],
  // 7: joining from the calendar is a request until an admin approves it
  [
    `ALTER TABLE assignments ADD COLUMN requested INTEGER NOT NULL DEFAULT 0`,
  ],
  // 8: when the "your shift is coming up" reminder went out (one per assignment)
  [
    `ALTER TABLE assignments ADD COLUMN reminded_at TEXT`,
  ],
];

let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) schemaReady = migrate(db).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}
async function migrate(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").first();
  let version = row ? parseInt(row.value, 10) : 0;
  for (; version < MIGRATIONS.length; version++) {
    const stmts = MIGRATIONS[version].map((s) => db.prepare(s));
    stmts.push(
      db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(String(version + 1))
    );
    try {
      await db.batch(stmts);
    } catch (err) {
      const again = await db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").first();
      if (!again || parseInt(again.value, 10) <= version) throw err;
    }
  }
}

// ---------- Helpers ----------

const now = () => new Date().toISOString();
const tz = (c) => c.env.TIMEZONE || 'America/New_York';
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const bad = (c, msg, status = 400) => c.json({ error: msg }, status);
const isYmd = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const isYm = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isHm = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

function todayIn(zone) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function dayLabel(ymd) {
  return new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}
function timeLabel(hm) {
  const [h, m] = hm.split(':').map(Number);
  const suffix = h < 12 ? 'am' : 'pm';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m ? `${h12}:${String(m).padStart(2, '0')}${suffix}` : `${h12}${suffix}`;
}

// "Ana Rodriguez" -> "Ana R."; "Ana" -> "Ana"; "Mary Ann de la Cruz" -> "Mary C."
function publicName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  const last = parts[parts.length - 1];
  return `${parts[0]} ${last[0].toUpperCase()}.`;
}

function maxNumber(maxShifts) {
  return maxShifts === '1' ? 1 : maxShifts === '2' ? 2 : null; // '3+' = no limit
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return b64url(bytes);
}
function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return b64url(new Uint8Array(digest));
}
function sameText(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a || '');
  const y = enc.encode(b || '');
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

function logStmt(db, monthId, by, text) {
  return db.prepare('INSERT INTO log (month_id, at, by, text) VALUES (?, ?, ?, ?)').bind(monthId, now(), by || null, text);
}

// ---------- Admin session (signed cookie) ----------

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return b64url(new Uint8Array(sig));
}
async function makeSession(secret, name) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ n: name, exp: Date.now() + SESSION_DAYS * 864e5 })));
  return payload + '.' + (await hmac('session:' + secret, payload));
}
async function readSession(secret, value) {
  if (!secret || !value || !value.includes('.')) return null;
  const [payload, sig] = value.split('.');
  if (!sameText(sig, await hmac('session:' + secret, payload))) return null;
  try {
    const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0))));
    if (!json.exp || json.exp < Date.now()) return null;
    return { name: json.n || 'Admin' };
  } catch { return null; }
}
const passwordReady = (c) => !!c.env.ADMIN_PASSWORD && c.env.ADMIN_PASSWORD.length >= MIN_PASSWORD_LENGTH;

// ---------- Site password ----------
// If the SITE_PASSWORD secret is set, every page and API needs it first (one field, no name).
// Entering it sets a long-lived signed cookie; changing the password locks everyone out again.
// Volunteers who arrive with their personal link (or whose device already knows them) are let
// through without it, so links in emails just work. With no SITE_PASSWORD, the site is open.
const SITE_COOKIE = 'shifts_site';
async function siteCookieOk(c) {
  const v = getCookie(c, SITE_COOKIE) || '';
  const [exp, sig] = v.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return sameText(sig, await hmac('site:' + c.env.SITE_PASSWORD, exp));
}
async function grantSite(c) {
  const exp = String(Date.now() + 400 * 864e5);
  setCookie(c, SITE_COOKIE, `${exp}.${await hmac('site:' + c.env.SITE_PASSWORD, exp)}`, {
    httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 400 * 86400, secure: new URL(c.req.url).protocol === 'https:',
  });
}

const GATE_HTML = (title) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>
:root{color-scheme:light dark;--bg:#f3f1ec;--card:#fff;--ink:#1e2328;--muted:#6b7077;--line:#dedad2;--brand:#2b4c7e;--brand-ink:#fff;--warn:#b5442b}
@media (prefers-color-scheme:dark){:root{--bg:#121417;--card:#252a30;--ink:#eceef0;--muted:#9aa0a7;--line:#353a41;--brand:#6f9ad6;--brand-ink:#0e1420;--warn:#ef8a71}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:20px}
form{background:var(--card);border-radius:18px;padding:24px;width:100%;max-width:360px;box-shadow:0 1px 2px rgba(0,0,0,.06)}
h1{font-size:20px;margin:0 0 4px}p{color:var(--muted);font-size:14px;margin:0 0 16px}
input{font:inherit;color:var(--ink);background:var(--bg);border:1.5px solid var(--line);border-radius:10px;padding:12px;width:100%}
input:focus{outline:2px solid var(--brand);border-color:transparent}
button{font:inherit;font-weight:600;margin-top:12px;width:100%;padding:12px;border:0;border-radius:10px;background:var(--brand);color:var(--brand-ink);cursor:pointer}
.err{color:var(--warn);font-size:14px;margin-top:10px;min-height:1em}
</style></head><body>
<form id="f"><h1>${title}</h1><p>Enter the site password to continue.</p>
<input id="pw" type="password" autocomplete="current-password" aria-label="Site password" autofocus>
<button type="submit">Open</button><div class="err" id="err"></div></form>
<script>
const post = (body) => fetch('/api/site-login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-shifts': '1' }, body: JSON.stringify(body) });
// Arriving from an email with a personal link? That's enough to get in.
const m = location.hash.match(/^#me=([A-Za-z0-9_-]{20,100})$/);
if (m) post({ token: m[1] }).then((r) => { if (r.ok) location.reload(); });
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('err'); err.textContent = '';
  const r = await post({ password: document.getElementById('pw').value }).catch(() => null);
  if (r && r.ok) { location.reload(); return; }
  const d = r ? await r.json().catch(() => ({})) : {};
  err.textContent = d.error || 'Couldn’t reach the server. Try again.';
});
</script></body></html>`;

app.post('/api/site-login', async (c) => {
  if (!c.env.SITE_PASSWORD) return c.json({ ok: true });
  if (c.req.header('x-shifts') !== '1') return bad(c, 'Bad request', 403);
  await ensureSchema(c.env.DB);
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  if (b.token) {
    if (await volunteerFromToken(c, String(b.token))) { await grantSite(c); return c.json({ ok: true }); }
    return bad(c, 'That link isn’t valid anymore. Enter the site password instead.', 401);
  }
  const ip = 'site:' + clientIp(c);
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const n = (await db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND at > ?').bind(ip, since).first()).n;
  if (n >= 10) return bad(c, 'Too many wrong tries. Please wait 15 minutes.', 429);
  if (!sameText(String(b.password || ''), c.env.SITE_PASSWORD)) {
    await db.prepare('INSERT INTO login_failures (ip, at) VALUES (?, ?)').bind(ip, now()).run();
    return bad(c, 'Wrong password.', 401);
  }
  await grantSite(c);
  return c.json({ ok: true });
});

app.use('*', async (c, next) => {
  if (!c.env.SITE_PASSWORD || c.req.path === '/api/site-login') return next();
  if (await siteCookieOk(c)) return next();
  // A device that already knows the volunteer gets in too.
  await ensureSchema(c.env.DB);
  if (await volunteerFromToken(c)) { await grantSite(c); return next(); }
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'site_locked' }, 401, { 'cache-control': 'no-store' });
  if (c.req.method === 'GET' && c.req.path === '/') return c.html(GATE_HTML(escapeHtml(c.env.SITE_TITLE || 'Shifts')), 200, PAGE_HEADERS);
  return c.text('Not found', 404);
});

// ---------- Middleware ----------

app.use('/api/*', async (c, next) => {
  await ensureSchema(c.env.DB);
  // Writes must carry this header. Browsers won't send a custom header cross-site
  // without permission, so another website can't submit forms here on someone's behalf.
  if (c.req.method !== 'GET' && c.req.header('x-shifts') !== '1') return bad(c, 'Bad request', 403);
  c.header('cache-control', 'no-store');
  await next();
});

app.use('/api/admin/*', async (c, next) => {
  if (c.req.path === '/api/admin/login') return next();
  const session = passwordReady(c) ? await readSession(c.env.ADMIN_PASSWORD, getCookie(c, COOKIE)) : null;
  if (c.req.path === '/api/admin/whoami') return c.json({ name: session ? session.name : null });
  if (!session) return bad(c, 'Please log in as admin.', 401);
  c.set('admin', session.name);
  await next();
});

// ---------- Page and calendar feeds ----------

const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',          // personal edit links live in the URL fragment; belt and braces
  'x-robots-tag': 'noindex, nofollow',        // keep volunteer names out of search engines
  'x-frame-options': 'DENY',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
    "frame-src https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
};

app.get('/', (c) => {
  const html = PAGE
    .replaceAll('{{SITE_TITLE}}', escapeHtml(c.env.SITE_TITLE || 'Shifts'));
  return c.html(html, 200, PAGE_HEADERS);
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

// ---------- Shared queries ----------

async function getMonth(db, id) {
  return db.prepare('SELECT * FROM months WHERE id = ? AND deleted_at IS NULL').bind(id).first();
}
async function shiftsOf(db, monthIds, { runningOnly = false } = {}) {
  if (!monthIds.length) return [];
  const q = `SELECT id, month_id, date, start_time, end_time, label, running FROM shifts
             WHERE deleted_at IS NULL AND month_id IN (${monthIds.map(() => '?').join(',')})
             ${runningOnly ? 'AND running = 1' : ''} ORDER BY date, start_time, id`;
  return (await db.prepare(q).bind(...monthIds).all()).results;
}
async function liveAssignments(db, shiftIds) {
  if (!shiftIds.length) return [];
  const q = `SELECT a.id, a.shift_id, a.volunteer_id, a.role, a.detail, a.dropout_at, a.dropout_note, a.assigned_by, a.self_joined, a.requested, a.vnote, a.vnote_at, a.cancel_requested_at, v.name
             FROM assignments a JOIN volunteers v ON v.id = a.volunteer_id
             WHERE a.removed_at IS NULL AND v.deleted_at IS NULL AND a.shift_id IN (${shiftIds.map(() => '?').join(',')})
             ORDER BY a.id`;
  return (await db.prepare(q).bind(...shiftIds).all()).results;
}
const roleOrder = (r) => ROLES.indexOf(r);

// Who's on each of these shifts (not counting "can't make it" or deleted people), lead first.
// Includes full names and phones: only for people on the shift, never the public.
async function crewOf(db, shiftIds) {
  if (!shiftIds.length) return {};
  const rows = (await db.prepare(
    `SELECT a.shift_id, a.volunteer_id, a.role, a.detail, a.vnote, a.cancel_requested_at, v.name, v.phone
     FROM assignments a JOIN volunteers v ON v.id = a.volunteer_id
     WHERE a.removed_at IS NULL AND a.dropout_at IS NULL AND a.requested = 0 AND v.deleted_at IS NULL
       AND a.shift_id IN (${shiftIds.map(() => '?').join(',')})`
  ).bind(...shiftIds).all()).results;
  const out = {};
  for (const r of rows) (out[r.shift_id] ||= []).push(r);
  for (const list of Object.values(out)) list.sort((x, y) => roleOrder(x.role) - roleOrder(y.role) || x.name.localeCompare(y.name));
  return out;
}

// Published schedule, as the public sees it.
async function publishedSchedule(db, fromYm, { pastMonths = false } = {}) {
  const months = (await db.prepare(
    `SELECT id, ym FROM months WHERE status = 'published' AND deleted_at IS NULL ${pastMonths ? '' : 'AND ym >= ?'} ORDER BY ym`
  ).bind(...(pastMonths ? [] : [fromYm])).all()).results;
  const shifts = await shiftsOf(db, months.map((m) => m.id), { runningOnly: true });
  const assigns = await liveAssignments(db, shifts.map((s) => s.id));
  const byShift = {};
  for (const a of assigns) {
    if (a.dropout_at) continue; // people who said they can't make it are not shown publicly
    (byShift[a.shift_id] ||= []).push({ name: publicName(a.name), role: a.role, detail: a.detail, requested: !!a.requested });
  }
  // Requests to join (not yet approved) go last.
  for (const list of Object.values(byShift)) list.sort((x, y) => (x.requested - y.requested) || roleOrder(x.role) - roleOrder(y.role) || x.name.localeCompare(y.name));
  return months.map((m) => ({
    id: m.id, ym: m.ym, label: monthLabel(m.ym),
    shifts: shifts.filter((s) => s.month_id === m.id).map((s) => ({
      id: s.id, date: s.date, start: s.start_time, end: s.end_time, label: s.label, people: byShift[s.id] || [],
    })),
  }));
}

// The volunteer's token arrives in the x-me header (from the page's local storage) or in
// the shifts_me cookie. The cookie is set by the server, so Safari doesn't wipe it after
// 7 days the way it can wipe local storage; whichever survives identifies them.
const ME_COOKIE = 'shifts_me';
function meToken(c) { return c.req.header('x-me') || getCookie(c, ME_COOKIE) || ''; }
function setMeCookie(c, token) {
  setCookie(c, ME_COOKIE, token, {
    httpOnly: false, // the page reads it to show the personal link
    sameSite: 'Lax', path: '/', maxAge: 400 * 86400, // 400 days is the most browsers allow; renewed on each visit
    secure: new URL(c.req.url).protocol === 'https:',
  });
}
async function volunteerFromToken(c, explicit) {
  const token = explicit || meToken(c);
  if (!token || token.length < 20 || token.length > 100) return null;
  const hash = await sha256(token);
  return c.env.DB.prepare(
    `SELECT * FROM volunteers WHERE deleted_at IS NULL AND (token_hash = ?
       OR id = (SELECT volunteer_id FROM volunteer_tokens WHERE token_hash = ?))`
  ).bind(hash, hash).first();
}
const origin = (c) => new URL(c.req.url).origin;
// A new personal link for someone (used in emails). Old links keep working.
async function newLink(c, volunteerId) {
  const token = randomToken();
  await c.env.DB.prepare('INSERT INTO volunteer_tokens (volunteer_id, token_hash, created_at) VALUES (?, ?, ?)')
    .bind(volunteerId, await sha256(token), now()).run();
  return `${origin(c)}/#me=${token}`;
}

// ---------- Discord ----------
// Posts a short message to the admins' Discord channel (DISCORD_WEBHOOK_URL secret) when a
// volunteer adds a note, says they can't make it, or joins a shift. Sent in the background:
// it never slows down or breaks what the volunteer is doing. Mentions are switched off, so
// "@everyone" typed in a note can't ping anyone.
function discordPost(c, lines) {
  const url = c.env.DISCORD_WEBHOOK_URL;
  if (!url) return;
  const content = [...lines.filter(Boolean), `[Open admin page](<${origin(c)}/#admin>)`].join('\n').slice(0, 1900);
  const send = fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  }).then((r) => { if (!r.ok) console.error('discord', r.status); }).catch((e) => console.error('discord', e));
  try { c.executionCtx.waitUntil(send); } catch { /* no execution context (tests): fire and forget */ }
}
// Quote someone's text on its own lines in Discord.
const discordQuote = (t) => String(t).split('\n').map((x) => `> ${x}`).join('\n');

// ---------- Email (Resend) ----------
// Turned on by the RESEND_API_KEY secret plus the EMAIL_FROM variable. With EMAIL_DEV_LOG=1
// (local testing only) emails are written to the log instead of sent.

const emailOn = (env) => env.EMAIL_DEV_LOG === '1' || !!(env.RESEND_API_KEY && env.EMAIL_FROM);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';

// msgs: [{ to, subject, html, text, volunteer_id, month_id, kind }].
// Returns { sent, failed, oks } where oks[i] says whether msgs[i] went out.
async function sendEmails(c, msgs) {
  const env = c.env, db = env.DB;
  let sent = 0, failed = 0;
  const oks = [];
  for (let i = 0; i < msgs.length; i += 100) { // Resend's batch endpoint takes up to 100
    const chunk = msgs.slice(i, i + 100);
    let ok = false, error = '';
    if (env.EMAIL_DEV_LOG === '1') {
      for (const m of chunk) console.log(`[email] to=${m.to} subject=${m.subject}\n${m.text}` + (env.EMAIL_DEV_HTML === '1' ? `\n[email-html]${btoa(unescape(encodeURIComponent(m.html)))}[/email-html]` : ''));
      ok = true;
    } else {
      try {
        const body = chunk.map((m) => ({
          from: env.EMAIL_FROM, to: [m.to], subject: m.subject, html: m.html, text: m.text,
          ...(env.EMAIL_REPLY_TO ? { reply_to: env.EMAIL_REPLY_TO } : {}),
        }));
        const res = await fetch(chunk.length === 1 ? 'https://api.resend.com/emails' : 'https://api.resend.com/emails/batch', {
          method: 'POST',
          headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify(chunk.length === 1 ? body[0] : body),
        });
        ok = res.ok;
        if (!ok) error = `${res.status} ${(await res.text()).slice(0, 300)}`;
      } catch (e) { error = String(e).slice(0, 300); }
      if (!ok) console.error('[email] send failed:', error);
    }
    const t = now();
    await db.batch(chunk.map((m) => db.prepare('INSERT INTO email_log (at, volunteer_id, month_id, kind, to_addr, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(t, m.volunteer_id ?? null, m.month_id ?? null, m.kind, m.to, ok ? 1 : 0, error)));
    if (ok) sent += chunk.length; else failed += chunk.length;
    for (let k = 0; k < chunk.length; k++) oks.push(ok);
  }
  return { sent, failed, oks };
}

// A plain, readable email: heading, paragraphs, an optional list, one button.
function emailBody(c, { heading, paras = [], list = [], button, footer }) {
  const title = c.env.SITE_TITLE || 'Shifts';
  const reply = c.env.EMAIL_REPLY_TO ? 'Questions? Just reply to this email.' : 'Questions? Contact an admin.';
  const esc = escapeHtml;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f3f1ec">
<div style="max-width:560px;margin:0 auto;padding:24px 16px;font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e2328">
<div style="font-size:14px;color:#6b7077;margin-bottom:8px">${esc(title)}</div>
<div style="background:#fff;border-radius:14px;padding:22px">
<h1 style="font-size:20px;margin:0 0 12px">${esc(heading)}</h1>
${paras.map((p) => `<p style="margin:0 0 12px">${esc(p)}</p>`).join('')}
${list.length ? `<table role="presentation" style="border-collapse:collapse;width:100%;margin:4px 0 14px">${list.map((li) =>
  `<tr><td style="padding:8px 0;border-top:1px solid #e7e4dd"><b>${esc(li.title)}</b>${li.sub ? `<br><span style="color:#6b7077;font-size:14px">${esc(li.sub)}</span>` : ''}${li.body ? `<div style="font-size:14px;margin:6px 0 2px">${esc(li.body)}</div>` : ''}${(li.lines || []).length ? `<div style="font-size:14px;margin:6px 0 4px;color:#3b4047">${li.lines.map((l, i) => i === 0 ? `<b>${esc(l)}</b>` : esc(l)).join('<br>')}</div>` : ''}${li.link ? `${li.body ? '' : '<br>'}<a href="${esc(li.link.href)}" style="font-size:14px;color:#2b4c7e">${esc(li.link.text)}</a>` : ''}</td></tr>`).join('')}</table>` : ''}
${button ? `<p style="margin:18px 0 6px"><a href="${esc(button.href)}" style="display:inline-block;background:#2b4c7e;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">${esc(button.text)}</a></p>
<p style="margin:0;font-size:13px;color:#6b7077">This button is your personal link. Don’t forward this email: anyone with the link can change your availability.</p>` : ''}
</div>
<p style="font-size:13px;color:#6b7077;margin:14px 4px">${esc(footer || 'You’re getting this because you signed up to help with shifts.')} ${esc(reply)}</p>
</div></body></html>`;
  const text = [heading, '', ...paras.flatMap((p) => [p, '']),
    ...list.flatMap((li) => [`- ${li.title}${li.sub ? ` (${li.sub})` : ''}`, ...(li.body ? [`  ${li.body}`] : []), ...(li.lines || []).map((l, i) => (i === 0 ? `  ${l}` : `    ${l}`)), ...(li.link ? [`  ${li.link.text}: ${li.link.href}`] : [])]),
    ...(list.length ? [''] : []),
    ...(button ? [`${button.text}: ${button.href}`, '(This is your personal link. Don’t forward it: anyone with it can change your availability.)', ''] : []),
    `${footer || 'You’re getting this because you signed up to help with shifts.'} ${reply}`].join('\n');
  return { html, text };
}

// Calendar event titles: short, e.g. "FuHoo Open Hours: Full Shift" (CALENDAR_TITLE var).
const calTitle = (env, roleName) => `${env.CALENDAR_TITLE || env.SITE_TITLE || 'Shifts'}${roleName ? `: ${roleName}` : ''}`;
// personalUrl: the recipient's own link, so opening it from the calendar shows the page as them.
function gcalLink(c, s, roleName, details = '', personalUrl = '') {
  const f = (d, t) => d.replace(/-/g, '') + 'T' + t.replace(':', '') + '00';
  const endDate = s.end <= s.start ? addDay(s.date) : s.date;
  const u = new URL('https://calendar.google.com/calendar/render');
  u.searchParams.set('action', 'TEMPLATE');
  u.searchParams.set('text', calTitle(c.env, roleName));
  u.searchParams.set('dates', `${f(s.date, s.start)}/${f(endDate, s.end)}`);
  u.searchParams.set('ctz', c.env.TIMEZONE || 'America/New_York');
  u.searchParams.set('details', `${details ? details + '\n\n' : ''}${personalUrl ? `Your shifts (your personal link, don’t share it): ${personalUrl}` : `Schedule: ${origin(c)}/`}`);
  return u.toString();
}
// What each role means, shown in the "your shifts" email and its calendar links.
function roleDuty(role, detail) {
  if (role === 'lead') return 'You’re responsible for the success of the shift. Plan to show up early to open the space, manage the ticket list, coordinate with others on shift, and close the space at the end.';
  if (role === 'full') return 'Plan to cover the full shift unless you hear otherwise. Arrive at least 10 minutes early, and coordinate with your shift lead for any changes.';
  if (role === 'partial') return `You responded: “${detail || 'part of the shift'}”. Reach out to your shift lead with any changes to that availability.`;
  return 'You’re there to observe and learn, but aren’t responsible for anything. Check in with your shift lead for more details!';
}
// "Sam Okafor, Shift Lead, 555-201-3344" (only ever shown to people on the same shift)
const crewLine = (x) => `${x.name}, ${ROLE_NAMES[x.role]}${x.detail ? ` (${x.detail})` : ''}${x.phone ? `, ${x.phone}` : ''}`;
// Event description for someone's own shift: their role and duties, then everyone else on it.
const calDetails = (s) => [`Your role: ${ROLE_NAMES[s.role]}. ${roleDuty(s.role, s.detail)}`,
  s.crew.length ? 'On this shift:\n' + s.crew.map((x) => `- ${crewLine(x)}`).join('\n') : 'No one else on this shift yet.'].join('\n\n');
// Epoch ms of a wall-clock date + time in a time zone (e.g. 2026-12-05 14:00 in New York).
function zonedMs(date, time, zone) {
  const [y, mo, d] = date.split('-').map(Number), [hh, mm] = String(time || '00:00').split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, hh, mm);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  return guess - (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - guess);
}
const shiftLine = (s) => `${dayLabel(s.date)}, ${timeLabel(s.start)}–${timeLabel(s.end)}${s.label ? ' · ' + s.label : ''}`;
const maxPhrase = (m) => (m === '3+' ? '3 or more shifts' : m === '1' ? 'up to 1 shift' : `up to ${m} shifts`);

// ---------- Public API ----------

app.get('/api/public', async (c) => {
  const db = c.env.DB;
  const today = todayIn(tz(c));
  const ym = today.slice(0, 7);
  const published = await publishedSchedule(db, ym);

  // Months asking for signups (or just closed and being scheduled).
  const signupMonths = (await db.prepare(
    `SELECT id, ym, status, deadline FROM months WHERE status IN ('open','scheduling') AND deleted_at IS NULL ORDER BY ym`
  ).all()).results;
  const openShifts = await shiftsOf(db, signupMonths.filter((m) => m.status === 'open').map((m) => m.id));
  const signups = signupMonths.map((m) => ({
    id: m.id, ym: m.ym, label: monthLabel(m.ym), deadline: m.deadline,
    // The deadline is only shown to volunteers; signups stay open until an admin moves the month to scheduling.
    accepting: m.status === 'open',
    shifts: m.status === 'open'
      ? openShifts.filter((s) => s.month_id === m.id).map((s) => ({ id: s.id, date: s.date, start: s.start_time, end: s.end_time, label: s.label }))
      : [],
  }));

  let me = null;
  const v = await volunteerFromToken(c);
  if (v) {
    setMeCookie(c, meToken(c)); // renew
    const responses = (await db.prepare(
      `SELECT r.id, r.month_id, r.max_shifts, r.note FROM responses r WHERE r.volunteer_id = ? AND r.deleted_at IS NULL`
    ).bind(v.id).all()).results;
    const avail = responses.length ? (await db.prepare(
      `SELECT response_id, shift_id, role, detail FROM availability
       WHERE deleted_at IS NULL AND response_id IN (${responses.map(() => '?').join(',')})`
    ).bind(...responses.map((r) => r.id)).all()).results : [];
    const mineIds = (await db.prepare(
      `SELECT a.shift_id FROM assignments a WHERE a.volunteer_id = ? AND a.removed_at IS NULL`).bind(v.id).all()).results.map((r) => r.shift_id);
    const crew = await crewOf(db, mineIds);
    const mine = (await db.prepare(
      `SELECT a.id, a.role, a.detail, a.dropout_at, a.vnote, a.cancel_requested_at, a.requested, s.id AS shift_id, s.date, s.start_time, s.end_time, s.label
       FROM assignments a JOIN shifts s ON s.id = a.shift_id JOIN months m ON m.id = s.month_id
       WHERE a.volunteer_id = ? AND a.removed_at IS NULL AND s.deleted_at IS NULL AND s.running = 1
         AND m.status = 'published' AND m.deleted_at IS NULL AND s.date >= ?
       ORDER BY s.date, s.start_time`
    ).bind(v.id, today).all()).results;
    me = {
      name: v.name, phone: v.phone, email: v.email,
      responses: Object.fromEntries(responses.map((r) => [r.month_id, {
        max_shifts: r.max_shifts, note: r.note,
        availability: avail.filter((a) => a.response_id === r.id).map((a) => ({ shift_id: a.shift_id, role: a.role, detail: a.detail })),
      }])),
      shifts: mine.map((a) => ({
        assignment_id: a.id, role: a.role, detail: a.detail, dropped: !!a.dropout_at, note: a.vnote || '', cancel_requested: a.cancel_requested_at || null, requested: !!a.requested,
        shift_id: a.shift_id, date: a.date, start: a.start_time, end: a.end_time, label: a.label,
        // Everyone else on this shift, with full names and phones: only ever sent to people on it.
        // ...and the notes they've left for the shift.
        crew: a.requested ? [] : (crew[a.shift_id] || []).filter((x) => x.volunteer_id !== v.id).map(({ name, role, detail, phone, vnote, cancel_requested_at }) => ({ name, role, detail, phone, note: vnote || '', cancel_requested: !!cancel_requested_at })),
      })),
    };
  }

  return c.json({
    today, title: c.env.SITE_TITLE || 'Shifts', published, signups, me,
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || '',
    email_enabled: emailOn(c.env),
    timezone: tz(c),
    calendar_title: c.env.CALENDAR_TITLE || c.env.SITE_TITLE || 'Shifts',
  });
});

async function turnstileOk(c, token) {
  const siteKey = c.env.TURNSTILE_SITE_KEY;
  if (!siteKey) return true; // turned off
  if (!c.env.TURNSTILE_SECRET) throw new Error('TURNSTILE_SECRET is not set');
  if (!token) return false;
  const form = new FormData();
  form.append('secret', c.env.TURNSTILE_SECRET);
  form.append('response', token);
  const ip = c.req.header('cf-connecting-ip');
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const out = await res.json().catch(() => ({}));
  return !!out.success;
}

// Submit or update availability for one month.
app.post('/api/signup', async (c) => {
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  const today = todayIn(tz(c));
  const month = await getMonth(db, parseInt(b.month_id, 10));
  if (!month || month.status !== 'open') return bad(c, 'Signups for this month are closed.');

  const name = str(b.name, 80);
  const phone = str(b.phone, 40);
  const email = str(b.email, 120);
  if (!name) return bad(c, 'Please enter your name.');
  if (!email) return bad(c, 'Please enter your email. We’ll send your confirmation and schedule there.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(c, 'That email address doesn’t look right.');
  if (!phone) return bad(c, 'Please enter your phone number.');
  if (phone.replace(/\D/g, '').length < 7) return bad(c, 'That phone number doesn’t look right.');
  const maxShifts = MAX_CHOICES.includes(String(b.max_shifts)) ? String(b.max_shifts) : null;
  const note = str(b.note, 500);

  // Validate the chosen shifts against this month's shifts.
  const valid = new Set((await shiftsOf(db, [month.id])).map((s) => s.id));
  const picks = [];
  const seen = new Set();
  for (const p of Array.isArray(b.availability) ? b.availability : []) {
    const sid = parseInt(p.shift_id, 10);
    if (!valid.has(sid) || seen.has(sid)) continue;
    if (!ROLES.includes(p.role)) continue;
    const detail = p.role === 'partial' ? str(p.detail, 120) : '';
    if (p.role === 'partial' && !detail) return bad(c, 'For partial shifts, please say which part you can do.');
    seen.add(sid);
    picks.push({ shift_id: sid, role: p.role, detail });
  }

  let v = await volunteerFromToken(c);
  // Signed up before with this email (e.g. on another phone)? Then it's the same person: their
  // answers go on their existing record, this device doesn't get access to it, and the
  // confirmation email (to the address on file) carries their link.
  let viaEmail = false;
  if (!v) {
    const prior = await db.prepare('SELECT * FROM volunteers WHERE lower(email) = lower(?) AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1').bind(email).first();
    if (prior && emailOn(c.env)) { v = prior; viaEmail = true; }
  }
  const existing = v ? await db.prepare('SELECT * FROM responses WHERE month_id = ? AND volunteer_id = ? AND deleted_at IS NULL').bind(month.id, v.id).first() : null;
  if (!picks.length && !existing) return bad(c, 'Pick at least one shift you could help with.');
  if (picks.length && !maxShifts) return bad(c, 'Please choose how many shifts you’d like.');

  if (!v || viaEmail) {
    try {
      if (!(await turnstileOk(c, b.turnstile))) return bad(c, 'Please complete the “I’m human” check and try again.');
    } catch (e) {
      return bad(c, 'Signups are temporarily unavailable (spam protection isn’t set up). Please tell an admin.', 503);
    }
  }

  const t = now();
  let newToken = null;
  if (!v) {
    newToken = randomToken();
    setMeCookie(c, newToken);
    const r = await db.prepare('INSERT INTO volunteers (name, phone, email, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
      .bind(name, phone, email, await sha256(newToken), t, t).first();
    v = r;
  } else if (!viaEmail && (v.name !== name || v.phone !== phone || v.email !== email)) {
    await db.prepare('UPDATE volunteers SET name = ?, phone = ?, email = ?, updated_at = ? WHERE id = ?').bind(name, phone, email, t, v.id).run();
  }

  const stmts = [];
  if (existing) {
    stmts.push(db.prepare('UPDATE availability SET deleted_at = ? WHERE response_id = ? AND deleted_at IS NULL').bind(t, existing.id));
    if (!picks.length) {
      // Cleared everything: withdraw from this month.
      stmts.push(db.prepare('UPDATE responses SET deleted_at = ?, updated_at = ? WHERE id = ?').bind(t, t, existing.id));
      await db.batch(stmts);
      const emailed = await signupEmail(c, v, month, [], null, true);
      return c.json({ ok: true, withdrawn: true, token: newToken, emailed, email: v.email, via_email: viaEmail });
    }
    stmts.push(db.prepare('UPDATE responses SET max_shifts = ?, note = ?, updated_at = ? WHERE id = ?').bind(maxShifts, note, t, existing.id));
    for (const p of picks) {
      stmts.push(db.prepare('INSERT INTO availability (response_id, shift_id, role, detail, created_at) VALUES (?, ?, ?, ?, ?)').bind(existing.id, p.shift_id, p.role, p.detail, t));
      if (p.role === 'partial') stmts.push(syncPartialNote(db, v.id, p));
    }
    await db.batch(stmts);
  } else {
    const r = await db.prepare('INSERT INTO responses (month_id, volunteer_id, max_shifts, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(month.id, v.id, maxShifts, note, t, t).first();
    for (const p of picks) {
      stmts.push(db.prepare('INSERT INTO availability (response_id, shift_id, role, detail, created_at) VALUES (?, ?, ?, ?, ?)').bind(r.id, p.shift_id, p.role, p.detail, t));
    }
    await db.batch(stmts);
  }
  const emailed = await signupEmail(c, v, month, picks, maxShifts, false);
  return c.json({ ok: true, token: newToken, emailed, email: v.email, via_email: viaEmail });
});

// A Partial person's "which part" note lives on their answers and on their assignment (what the
// calendar shows). When the answer's note changes, update the assignment to match.
const syncPartialNote = (db, volunteerId, p) => db.prepare(
  `UPDATE assignments SET detail = ? WHERE volunteer_id = ? AND shift_id = ? AND role = 'partial' AND removed_at IS NULL AND detail IS NOT ?`
).bind(p.detail, volunteerId, p.shift_id, p.detail);

async function signupEmail(c, v, month, picks, maxShifts, withdrawn) {
  if (!emailOn(c.env) || !v.email) return false;
  try {
    const shifts = await shiftsOf(c.env.DB, [month.id]);
    const byId = Object.fromEntries(shifts.map((s) => [s.id, { date: s.date, start: s.start_time, end: s.end_time, label: s.label }]));
    const link = await newLink(c, v.id);
    const ml = monthLabel(month.ym);
    const body = withdrawn
      ? emailBody(c, { heading: `You’re off the list for ${ml}`, paras: [`Hi ${firstName(v.name)}, you won’t be scheduled for ${ml}. You can sign up again until signups close.`], button: { text: 'Sign up again', href: link } })
      : emailBody(c, {
          heading: `Thanks! We’ve got your ${ml} availability`,
          paras: [`Hi ${firstName(v.name)}, you marked availability for ${picks.length} shift${picks.length === 1 ? '' : 's'}, and interest in staffing ${maxPhrase(maxShifts)} total.`,
            'This isn’t the schedule yet. Once admins finish it, we’ll email you the shifts you’re on.'],
          list: picks.filter((p) => byId[p.shift_id]).map((p) => ({ title: shiftLine(byId[p.shift_id]), sub: ROLE_NAMES[p.role] + (p.detail ? `: ${p.detail}` : '') })),
          button: { text: 'Change my answers', href: link },
        });
    const r = await sendEmails(c, [{ to: v.email, subject: withdrawn ? `You’re off the list for ${ml}` : `Got it: your ${ml} availability`, ...body, volunteer_id: v.id, month_id: month.id, kind: withdrawn ? 'withdrawn' : 'signup' }]);
    return r.sent > 0;
  } catch (e) { console.error('[email] signup email failed', e); return false; }
}

// Sending someone their personal link, rate-limited. Returns 'sent' | 'limited' | 'unknown'.
// purpose: 'shifts' once the schedule is out (see and edit your shifts); otherwise 'availability'.
async function sendLinkTo(c, email, purpose = 'availability') {
  const db = c.env.DB;
  const ip = clientIp(c);
  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const byIp = await db.prepare('SELECT COUNT(*) AS n FROM link_requests WHERE ip = ? AND at > ?').bind(ip, hourAgo).first();
  const byEmail = await db.prepare('SELECT COUNT(*) AS n FROM link_requests WHERE email = ? AND at > ?').bind(email, hourAgo).first();
  if (byIp.n >= 20 || byEmail.n >= 3) return 'limited';
  await db.batch([
    db.prepare('INSERT INTO link_requests (at, ip, email) VALUES (?, ?, ?)').bind(now(), ip, email),
    db.prepare('DELETE FROM link_requests WHERE at < ?').bind(new Date(Date.now() - 864e5).toISOString()),
  ]);
  const v = await db.prepare('SELECT * FROM volunteers WHERE lower(email) = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1').bind(email).first();
  if (!v) return 'unknown';
  const link = await newLink(c, v.id);
  const body = emailBody(c, {
    heading: 'Here’s your link',
    paras: [purpose === 'shifts'
      ? `Hi ${firstName(v.name)}, use this button to see and edit your shifts. It works on any phone or computer.`
      : `Hi ${firstName(v.name)}, use this button to see your shifts and change your availability. It works on any phone or computer.`],
    button: { text: purpose === 'shifts' ? 'See my shifts' : 'See my availability', href: link },
    footer: 'You’re getting this because someone asked for your link on the shifts page. If that wasn’t you, you can ignore this email.',
  });
  await sendEmails(c, [{ to: v.email, subject: `Your link for ${c.env.SITE_TITLE || 'shifts'}`, ...body, volunteer_id: v.id, kind: 'link' }]);
  return 'sent';
}
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

// "Email me my link": for someone who lost their link or is on a new device.
app.post('/api/me/send-link', async (c) => {
  if (!emailOn(c.env)) return bad(c, 'Email isn’t set up yet. Please contact an admin.', 503);
  const b = await c.req.json().catch(() => ({}));
  const email = str(b.email, 120).toLowerCase();
  if (!validEmail(email)) return bad(c, 'That email address doesn’t look right.');
  const r = await sendLinkTo(c, email, b.purpose === 'shifts' ? 'shifts' : 'availability');
  if (r === 'limited') return bad(c, 'We’ve sent a few links already. Please check your inbox (and spam folder), or try again in an hour.', 429);
  // Same answer either way.
  return c.json({ ok: true });
});

// Step 1 of the signup form, on a device that doesn't know who you are: if this email has
// signed up before, email them their link so they can load their previous answers.
// (This does reveal whether an email is signed up; fine for this internal page.)
app.post('/api/signup/check-email', async (c) => {
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  const email = str(b.email, 120).toLowerCase();
  if (!emailOn(c.env) || !validEmail(email)) return c.json({ known: false });
  const known = await db.prepare('SELECT id FROM volunteers WHERE lower(email) = ? AND deleted_at IS NULL LIMIT 1').bind(email).first();
  if (!known) return c.json({ known: false });
  const r = await sendLinkTo(c, email, b.purpose === 'shifts' ? 'shifts' : 'availability');
  return c.json({ known: true, emailed: r === 'sent', limited: r === 'limited' });
});

// "Not you?" on a shared device.
app.post('/api/me/forget', (c) => {
  deleteCookie(c, ME_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

// ---------- Join a published shift from the calendar ----------
// People this device recognizes join straight away. Everyone else gives name, email and phone; if
// that email is already on file, we email them their link instead (so nobody can join as someone else).
// Joined shifts are marked self_joined: admins see them separately, and they don't count toward
// the person's "max shifts".
app.post('/api/shifts/:id/join', async (c) => {
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  const s = await db.prepare(
    `SELECT s.*, m.status, m.ym FROM shifts s JOIN months m ON m.id = s.month_id
     WHERE s.id = ? AND s.deleted_at IS NULL AND m.deleted_at IS NULL`
  ).bind(parseInt(c.req.param('id'), 10)).first();
  if (!s || s.status !== 'published' || !s.running) return bad(c, 'That shift isn’t open to join.', 404);
  if (s.date < todayIn(tz(c))) return bad(c, 'That shift is in the past.');
  if (!['full', 'partial', 'shadow'].includes(b.role)) return bad(c, 'Choose how you’d like to help.');
  const detail = b.role === 'partial' ? str(b.detail, 120) : '';
  if (b.role === 'partial' && !detail) return bad(c, 'Say which part of the shift you can do.');

  let v = await volunteerFromToken(c);
  const t = now();
  let newToken = null;
  if (!v) {
    const name = str(b.name, 80), email = str(b.email, 120), phone = str(b.phone, 40);
    if (!name) return bad(c, 'Please enter your name.');
    if (!validEmail(email)) return bad(c, 'That email address doesn’t look right.');
    const prior = await db.prepare('SELECT id FROM volunteers WHERE lower(email) = lower(?) AND deleted_at IS NULL LIMIT 1').bind(email).first();
    if (prior) {
      const r = emailOn(c.env) ? await sendLinkTo(c, email.toLowerCase(), 'shifts') : 'off';
      return c.json({ known: true, emailed: r === 'sent', limited: r === 'limited' });
    }
    if (!phone) return bad(c, 'Please enter your phone number.');
    if (phone.replace(/\D/g, '').length < 7) return bad(c, 'That phone number doesn’t look right.');
    newToken = randomToken();
    setMeCookie(c, newToken);
    v = await db.prepare('INSERT INTO volunteers (name, phone, email, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
      .bind(name, phone, email, await sha256(newToken), t, t).first();
  } else if (!v.phone) {
    // Their phone goes to the others on the shift, so we need one.
    const phone = str(b.phone, 40);
    if (phone.replace(/\D/g, '').length < 7) return bad(c, 'Please enter your phone number.');
    await db.prepare('UPDATE volunteers SET phone = ?, updated_at = ? WHERE id = ?').bind(phone, t, v.id).run();
  }

  const already = await db.prepare('SELECT id, requested FROM assignments WHERE shift_id = ? AND volunteer_id = ? AND removed_at IS NULL').bind(s.id, v.id).first();
  if (already) return bad(c, already.requested ? 'You’ve already asked to join this shift.' : 'You’re already on this shift.');
  // A request: they're listed as "requested" until an admin approves it (then they're emailed).
  await db.batch([
    db.prepare('INSERT INTO assignments (shift_id, volunteer_id, role, detail, assigned_by, created_at, self_joined, requested) VALUES (?, ?, ?, ?, ?, ?, 1, 1)')
      .bind(s.id, v.id, b.role, detail, v.name, t),
    logStmt(db, s.month_id, v.name, `Requested to join ${shiftLine({ date: s.date, start: s.start_time, end: s.end_time, label: s.label })} as ${ROLE_NAMES[b.role]} (from the calendar)`),
  ]);
  discordPost(c, [`🙋 **${v.name}** requested to join ${shiftLine({ date: s.date, start: s.start_time, end: s.end_time, label: s.label })} as ${ROLE_NAMES[b.role]}`,
    detail ? discordQuote(detail) : null]);
  return c.json({ ok: true, requested: true, token: newToken, email: v.email });
});

// Notes about a shift you're on: they don't change the assignment, they just tell admins.
// "Add a note" adds to any note already there; the shift tile lets them edit or remove it.
async function myAssignment(c) {
  const v = await volunteerFromToken(c);
  if (!v) return { err: bad(c, 'We couldn’t tell who you are on this device. Please use your personal link.', 401) };
  const a = await c.env.DB.prepare(
    `SELECT a.*, s.date, s.start_time, s.end_time, s.label, s.month_id FROM assignments a JOIN shifts s ON s.id = a.shift_id
     WHERE a.id = ? AND a.removed_at IS NULL`
  ).bind(parseInt(c.req.param('id'), 10)).first();
  if (!a || a.volunteer_id !== v.id) return { err: bad(c, 'Shift not found.', 404) };
  return { v, a };
}

app.post('/api/assignments/:id/note', async (c) => {
  const db = c.env.DB;
  const { v, a, err } = await myAssignment(c);
  if (err) return err;
  const b = await c.req.json().catch(() => ({}));
  const note = str(b.note, 300);
  if (!note) return bad(c, 'Write your note in the box first.');
  const all = (a.vnote ? a.vnote + '\n' : '') + note;
  if (all.length > 1000) return bad(c, 'That’s a lot of notes on one shift. Please edit your note, or contact an admin directly.');
  await db.batch([
    db.prepare('UPDATE assignments SET vnote = ?, vnote_at = ? WHERE id = ?').bind(all, now(), a.id),
    logStmt(db, a.month_id, v.name, `${v.name} added a note about ${dayLabel(a.date)} ${timeLabel(a.start_time)}: “${note}”`),
  ]);
  discordPost(c, [`📝 **${v.name}** added a note: ${shiftLine({ date: a.date, start: a.start_time, end: a.end_time, label: a.label })} (${ROLE_NAMES[a.role]})`, discordQuote(note)]);
  return c.json({ ok: true });
});

// A Shift Lead asks to be taken off. They stay on the shift (and keep leading) until an admin
// takes them off or keeps them; admins are told on the card and in Discord.
app.post('/api/assignments/:id/cancel-request', async (c) => {
  const db = c.env.DB;
  const { v, a, err } = await myAssignment(c);
  if (err) return err;
  if (a.date < todayIn(tz(c))) return bad(c, 'That shift is in the past.');
  if (a.cancel_requested_at) return c.json({ ok: true, already: true });
  const b = await c.req.json().catch(() => ({}));
  const note = a.role === 'lead' ? '' : str(b.note, 300);
  if (a.role !== 'lead' && !note) return bad(c, 'Please add a note first (for example, why you can’t make it).');
  const soon = zonedMs(a.date, a.start_time, tz(c)) - Date.now() < 48 * 3600e3;
  const what = a.role === 'lead' ? 'Shift Lead cancellation' : 'to cancel';
  const stmts = [
    db.prepare('UPDATE assignments SET cancel_requested_at = ? WHERE id = ?').bind(now(), a.id),
    logStmt(db, a.month_id, v.name, `${v.name} requested ${what}: ${dayLabel(a.date)} ${timeLabel(a.start_time)}${soon ? ' (within 48 hours)' : ''}${note ? `: “${note}”` : ''}`),
  ];
  // Anything they typed goes on the shift as their note (admins and crewmates see it).
  if (note) stmts.push(db.prepare('UPDATE assignments SET vnote = ?, vnote_at = ? WHERE id = ?').bind((a.vnote ? a.vnote + '\n' : '') + note, now(), a.id));
  await db.batch(stmts);
  const line = shiftLine({ date: a.date, start: a.start_time, end: a.end_time, label: a.label });
  discordPost(c, a.role === 'lead'
    ? [`🚨 **${v.name}** requested Shift Lead cancellation: ${line}`, 'They stay on the shift until an admin finds a replacement lead and takes them off.']
    : [`${soon ? '🚨' : '❌'} **${v.name}** requested to cancel: ${line} (${ROLE_NAMES[a.role]})${soon ? ' · **starts within 48 hours**' : ''}`,
      note ? discordQuote(note) : null, 'They stay on the shift until an admin confirms coverage and takes them off.']);
  return c.json({ ok: true });
});

// Withdraw a request to join (not yet approved): no admin needed.
app.post('/api/assignments/:id/withdraw', async (c) => {
  const db = c.env.DB;
  const { v, a, err } = await myAssignment(c);
  if (err) return err;
  if (!a.requested) return bad(c, 'You’re already on this shift. Use “Edit/cancel shift” instead.');
  await db.batch([
    db.prepare('UPDATE assignments SET removed_at = ?, removed_by = ? WHERE id = ?').bind(now(), v.name, a.id),
    logStmt(db, a.month_id, v.name, `${v.name} withdrew their request to join ${dayLabel(a.date)} ${timeLabel(a.start_time)}`),
  ]);
  return c.json({ ok: true });
});

// Edit (or, with an empty note, remove) your note.
app.put('/api/assignments/:id/note', async (c) => {
  const db = c.env.DB;
  const { v, a, err } = await myAssignment(c);
  if (err) return err;
  const b = await c.req.json().catch(() => ({}));
  const note = str(b.note, 1000);
  await db.batch([
    db.prepare('UPDATE assignments SET vnote = ?, vnote_at = ? WHERE id = ?').bind(note, note ? now() : null, a.id),
    logStmt(db, a.month_id, v.name, note
      ? `${v.name} edited their note about ${dayLabel(a.date)} ${timeLabel(a.start_time)}: “${note}”`
      : `${v.name} removed their note about ${dayLabel(a.date)} ${timeLabel(a.start_time)}`),
  ]);
  return c.json({ ok: true });
});

// "Can't make it anymore" on an assigned, upcoming shift.
app.post('/api/assignments/:id/dropout', async (c) => {
  const db = c.env.DB;
  const v = await volunteerFromToken(c);
  if (!v) return bad(c, 'We couldn’t tell who you are on this device. Please use your personal link.', 401);
  const b = await c.req.json().catch(() => ({}));
  const a = await db.prepare(
    `SELECT a.*, s.date, s.start_time, s.end_time, s.label, s.month_id FROM assignments a JOIN shifts s ON s.id = a.shift_id
     WHERE a.id = ? AND a.removed_at IS NULL`
  ).bind(parseInt(c.req.param('id'), 10)).first();
  if (!a || a.volunteer_id !== v.id) return bad(c, 'Shift not found.', 404);
  if (a.date < todayIn(tz(c))) return bad(c, 'That shift is in the past.');
  const undo = b.undo === true;
  if (!undo && a.role === 'lead') return bad(c, 'Shift leads can’t cancel here. Please post in the #public-hours Discord channel so admins can find a new lead.');
  await db.batch([
    db.prepare('UPDATE assignments SET dropout_at = ?, dropout_note = ? WHERE id = ?').bind(undo ? null : now(), undo ? '' : str(b.note, 300), a.id),
    logStmt(db, a.month_id, v.name, `${v.name} ${undo ? 'can make it again' : 'can’t make it anymore'}: ${dayLabel(a.date)} ${timeLabel(a.start_time)}`),
  ]);
  const note = str(b.note, 300);
  if (!undo) discordPost(c, [`❌ **${v.name}** can't make it: ${shiftLine({ date: a.date, start: a.start_time, end: a.end_time, label: a.label })} (${ROLE_NAMES[a.role]})`, note ? discordQuote(note) : null]);
  return c.json({ ok: true });
});

// ---------- Calendar feeds (.ics) ----------

const VTIMEZONE_NY = [
  'BEGIN:VTIMEZONE', 'TZID:America/New_York',
  'BEGIN:DAYLIGHT', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'TZNAME:EDT', 'DTSTART:19700308T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'END:DAYLIGHT',
  'BEGIN:STANDARD', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'TZNAME:EST', 'DTSTART:19701101T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'END:STANDARD',
  'END:VTIMEZONE',
];
const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function icsFold(line) {
  // Lines over 75 octets must be folded. Fold by characters (close enough for our short text).
  const out = [];
  while (line.length > 74) { out.push(line.slice(0, 74)); line = ' ' + line.slice(74); }
  out.push(line);
  return out.join('\r\n');
}
function shiftEvent(s, host, title, calName) {
  const dt = (d, t) => d.replace(/-/g, '') + 'T' + t.replace(':', '') + '00';
  const endDate = s.end <= s.start ? addDay(s.date) : s.date; // overnight shift
  const lines = (s.people || []).filter((p) => !p.requested).map((p) => `${ROLE_NAMES[p.role]}: ${p.name}${p.detail ? ` (${p.detail})` : ''}`);
  const lead = (s.people || []).filter((p) => p.role === 'lead').map((p) => p.name);
  const summary = `${calName}${lead.length ? ' · Lead: ' + lead.join(', ') : ''}`;
  return [
    'BEGIN:VEVENT',
    `UID:shift-${s.id}@${host}`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')}`,
    `DTSTART;TZID=America/New_York:${dt(s.date, s.start)}`,
    `DTEND;TZID=America/New_York:${dt(endDate, s.end)}`,
    `SUMMARY:${icsText(summary)}`,
    `DESCRIPTION:${icsText((lines.length ? lines.join('\n') : 'No one assigned yet') + `\n\n${title}: https://${host}/`)}`,
    'END:VEVENT',
  ].map(icsFold);
}
function addDay(ymd) {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
function icsResponse(c, events, filename, { personal = false } = {}) {
  const title = c.env.SITE_TITLE || 'Shifts';
  const body = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//shifts//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsText(title)}`, 'X-WR-TIMEZONE:America/New_York', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H',
    ...VTIMEZONE_NY, ...events.flat(), 'END:VCALENDAR', '',
  ].join('\r\n');
  return c.body(body, 200, {
    'content-type': 'text/calendar; charset=utf-8',
    'content-disposition': `${filename ? 'attachment' : 'inline'}; filename="${filename || 'shifts.ics'}"`,
    // A personal file has phone numbers in it: never let anything cache it.
    'cache-control': personal ? 'private, no-store' : 'public, max-age=300',
  });
}

// Every published shift (whole history, so past events stay in people's calendars).
app.get('/calendar.ics', async (c) => {
  await ensureSchema(c.env.DB);
  const host = new URL(c.req.url).host;
  const months = await publishedSchedule(c.env.DB, '', { pastMonths: true });
  const title = c.env.SITE_TITLE || 'Shifts';
  return icsResponse(c, months.flatMap((m) => m.shifts.map((s) => shiftEvent(s, host, title, calTitle(c.env)))));
});

// One shift, for "Add to my calendar".
app.get('/shift/:file{[0-9]+\\.ics}', async (c) => {
  await ensureSchema(c.env.DB);
  const id = parseInt(c.req.param('file'), 10);
  const host = new URL(c.req.url).host;
  const months = await publishedSchedule(c.env.DB, '', { pastMonths: true });
  const s = months.flatMap((m) => m.shifts).find((x) => x.id === id);
  if (!s) return c.text('Not found', 404);
  return icsResponse(c, [shiftEvent(s, host, c.env.SITE_TITLE || 'Shifts', calTitle(c.env))], `shift-${s.date}.ics`);
});

// "Add to my calendar" (.ics) for one of your own shifts: your role, duties, and the crew with
// phones. Who you are comes from the shifts_me cookie; anyone else gets the public version.
app.get('/me/shift/:file{[0-9]+\\.ics}', async (c) => {
  await ensureSchema(c.env.DB);
  const db = c.env.DB;
  const id = parseInt(c.req.param('file'), 10);
  const v = await volunteerFromToken(c);
  const a = v ? await db.prepare(
    `SELECT a.role, a.detail, s.id, s.date, s.start_time, s.end_time, s.label FROM assignments a
     JOIN shifts s ON s.id = a.shift_id JOIN months m ON m.id = s.month_id
     WHERE a.volunteer_id = ? AND a.shift_id = ? AND a.removed_at IS NULL AND a.requested = 0 AND s.deleted_at IS NULL AND m.status = 'published'`
  ).bind(v.id, id).first() : null;
  if (!a) return c.redirect(`/shift/${id}.ics`, 302);
  const crew = ((await crewOf(db, [id]))[id] || []).filter((x) => x.volunteer_id !== v.id);
  const s = { id: a.id, date: a.date, start: a.start_time, end: a.end_time, label: a.label, role: a.role, detail: a.detail, crew };
  const dt = (d, t) => d.replace(/-/g, '') + 'T' + t.replace(':', '') + '00';
  const endDate = s.end <= s.start ? addDay(s.date) : s.date;
  const host = new URL(c.req.url).host;
  const ev = ['BEGIN:VEVENT', `UID:shift-${s.id}-me@${host}`, `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')}`,
    `DTSTART;TZID=America/New_York:${dt(s.date, s.start)}`, `DTEND;TZID=America/New_York:${dt(endDate, s.end)}`,
    `SUMMARY:${icsText(calTitle(c.env, ROLE_NAMES[s.role]))}`,
    `DESCRIPTION:${icsText(calDetails(s) + `\n\nYour shifts (your personal link, don’t share it): ${await newLink(c, v.id)}`)}`, 'END:VEVENT'].map(icsFold);
  return icsResponse(c, [ev], `shift-${s.date}.ics`, { personal: true });
});

// ---------- Help / feedback ----------
// Anyone on the site can send a message; admins read them on the admin page.
// People this device recognizes are filled in automatically; everyone else gives a name and email.
app.post('/api/feedback', async (c) => {
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  const message = str(b.message, 5000);
  if (!message) return bad(c, 'Write a message first.');
  const v = await volunteerFromToken(c);
  const name = v ? v.name : str(b.name, 80);
  const email = v ? (v.email || str(b.email, 120)) : str(b.email, 120).toLowerCase();
  if (!name) return bad(c, 'Please enter your name.');
  if (!validEmail(email)) return bad(c, 'Please enter your email, so an admin can get back to you.');
  const ip = clientIp(c);
  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const dayAgo = new Date(Date.now() - 864e5).toISOString();
  const mine = (await db.prepare('SELECT COUNT(*) AS n FROM feedback WHERE ip = ? AND at > ?').bind(ip, hourAgo).first()).n;
  const all = (await db.prepare('SELECT COUNT(*) AS n FROM feedback WHERE at > ?').bind(dayAgo).first()).n;
  if (mine >= 5 || all >= 200) return bad(c, 'Lots of messages just came in. Please try again in a little while.', 429);
  await db.prepare('INSERT INTO feedback (at, volunteer_id, name, email, message, ip) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(now(), v ? v.id : null, name, email, message, ip).run();
  return c.json({ ok: true });
});

app.get('/api/admin/feedback', async (c) => {
  const rows = (await c.env.DB.prepare(
    'SELECT id, at, volunteer_id, name, email, message, done_at, done_by FROM feedback ORDER BY at DESC LIMIT 500'
  ).all()).results;
  return c.json({ feedback: rows });
});

app.patch('/api/admin/feedback/:id', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const id = parseInt(c.req.param('id'), 10);
  await c.env.DB.prepare('UPDATE feedback SET done_at = ?, done_by = ? WHERE id = ?')
    .bind(b.done ? now() : null, b.done ? c.get('admin') : null, id).run();
  return c.json({ ok: true });
});

// ---------- Admin: login ----------

function clientIp(c) { return c.req.header('cf-connecting-ip') || 'local'; }

app.post('/api/admin/login', async (c) => {
  const db = c.env.DB;
  if (!passwordReady(c)) return bad(c, `Admin login is turned off: the ADMIN_PASSWORD secret isn’t set.`, 503);
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const ip = clientIp(c);
  const fromIp = await db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND at > ?').bind(ip, since).first();
  const total = await db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE at > ?').bind(since).first();
  if (fromIp.n >= 8 || total.n >= 40) return bad(c, 'Too many wrong passwords. Please wait 15 minutes and try again.', 429);

  const b = await c.req.json().catch(() => ({}));
  const name = str(b.name, 40);
  if (!name) return bad(c, 'Please enter your name (it shows in the change history).');
  if (!sameText(String(b.password || ''), c.env.ADMIN_PASSWORD)) {
    await db.batch([
      db.prepare('INSERT INTO login_failures (ip, at) VALUES (?, ?)').bind(ip, now()),
      db.prepare('DELETE FROM login_failures WHERE at < ?').bind(new Date(Date.now() - 864e5).toISOString()),
    ]);
    return bad(c, 'Wrong password.', 401);
  }
  setCookie(c, COOKIE, await makeSession(c.env.ADMIN_PASSWORD, name), {
    httpOnly: true, sameSite: 'Strict', path: '/', maxAge: SESSION_DAYS * 86400,
    secure: new URL(c.req.url).protocol === 'https:',
  });
  return c.json({ ok: true, name });
});

app.post('/api/admin/logout', (c) => {
  deleteCookie(c, COOKIE, { path: '/' });
  return c.json({ ok: true });
});


// ---------- Admin: months ----------

app.get('/api/admin/months', async (c) => {
  const db = c.env.DB;
  const months = (await db.prepare('SELECT id, ym, status, deadline, published_at FROM months WHERE deleted_at IS NULL ORDER BY ym DESC').all()).results;
  const counts = (await db.prepare(
    `SELECT s.month_id, COUNT(*) AS shifts FROM shifts s WHERE s.deleted_at IS NULL GROUP BY s.month_id`
  ).all()).results;
  const resp = (await db.prepare('SELECT month_id, COUNT(*) AS n FROM responses WHERE deleted_at IS NULL GROUP BY month_id').all()).results;
  return c.json({
    today: todayIn(tz(c)),
    months: months.map((m) => ({
      ...m, label: monthLabel(m.ym),
      shift_count: counts.find((x) => x.month_id === m.id)?.shifts || 0,
      response_count: resp.find((x) => x.month_id === m.id)?.n || 0,
    })),
    feedback_open: (await db.prepare('SELECT COUNT(*) AS n FROM feedback WHERE done_at IS NULL').first()).n,
  });
});

// Every Thursday, Friday and Saturday in a month (YYYY-MM), minus the third Friday.
function defaultShiftDates(ym) {
  const [y, mo] = ym.split('-').map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const out = [];
  let fridays = 0;
  for (let d = 1; d <= days; d++) {
    const wd = new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); // 4 Thu, 5 Fri, 6 Sat
    if (wd === 5 && ++fridays === 3) continue;
    if (wd >= 4 && wd <= 6) out.push(`${ym}-${String(d).padStart(2, '0')}`);
  }
  return out;
}

app.post('/api/admin/months', async (c) => {
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  if (!isYm(b.ym)) return bad(c, 'Pick a month.');
  const dupe = await db.prepare('SELECT id FROM months WHERE ym = ? AND deleted_at IS NULL').bind(b.ym).first();
  if (dupe) return bad(c, `${monthLabel(b.ym)} already exists.`);
  const t = now();
  const m = await db.prepare("INSERT INTO months (ym, status, created_at, updated_at) VALUES (?, 'draft', ?, ?) RETURNING id").bind(b.ym, t, t).first();
  // Start with a 6–10pm shift on every Thursday, Friday and Saturday, except the third Friday
  // (party night). Admins delete the ones they don't need.
  const dates = defaultShiftDates(b.ym);
  await db.batch([
    ...dates.map((d) => db.prepare('INSERT INTO shifts (month_id, date, start_time, end_time, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(m.id, d, '18:00', '22:00', '', t, t)),
    logStmt(db, m.id, c.get('admin'), `Created ${monthLabel(b.ym)} with ${dates.length} starter shifts (Thu/Fri/Sat 6–10pm, skipping the third Friday)`),
  ]);
  return c.json({ id: m.id, shifts: dates.length });
});

// ---------- Telling people about their shifts ----------
// Each person's current shifts in a month, as a comparable string. If it differs from what we
// last emailed them (notified.summary), they're due an email.
async function notifyState(db, monthId) {
  const rows = (await db.prepare(
    // People who said "can't make it" still count as on the shift until an admin takes them off,
    // so saying it doesn't by itself trigger a "your shifts changed" email.
    `SELECT a.volunteer_id, a.role, a.detail, a.dropout_at, s.id AS shift_id, s.date, s.start_time, s.end_time, s.label,
            v.name, v.email, v.phone
     FROM assignments a JOIN shifts s ON s.id = a.shift_id JOIN volunteers v ON v.id = a.volunteer_id
     WHERE s.month_id = ? AND s.deleted_at IS NULL AND s.running = 1 AND a.removed_at IS NULL AND a.requested = 0 AND v.deleted_at IS NULL
     ORDER BY s.date, s.start_time, s.id`
  ).bind(monthId).all()).results;
  const told = Object.fromEntries((await db.prepare('SELECT volunteer_id, summary FROM notified WHERE month_id = ?').bind(monthId).all()).results.map((r) => [r.volunteer_id, r.summary]));
  const people = {};
  // Everyone on each shift (lead first), for the "On this shift" list in emails and calendar links.
  const onShift = {};
  for (const r of rows) (onShift[r.shift_id] ||= []).push({ volunteer_id: r.volunteer_id, name: r.name, role: r.role, detail: r.detail, phone: r.phone, dropped: !!r.dropout_at });
  for (const list of Object.values(onShift)) list.sort((x, y) => roleOrder(x.role) - roleOrder(y.role) || x.name.localeCompare(y.name));
  for (const r of rows) {
    const p = (people[r.volunteer_id] ||= { volunteer_id: r.volunteer_id, name: r.name, email: r.email, shifts: [] });
    // "Can't make it" people stay in the comparison (crewAll) until an admin takes them off, so
    // saying it doesn't by itself email everyone; they're left out of what people are shown (crew).
    const crewAll = (onShift[r.shift_id] || []).filter((x) => x.volunteer_id !== r.volunteer_id);
    p.shifts.push({ id: r.shift_id, date: r.date, start: r.start_time, end: r.end_time, label: r.label, role: r.role, detail: r.detail, dropped: !!r.dropout_at,
      crewAll, crew: crewAll.filter((x) => !x.dropped) });
  }
  // People we told before who now have no shifts.
  const gone = Object.keys(told).map(Number).filter((id) => !people[id] && told[id] !== '');
  if (gone.length) {
    const vs = (await db.prepare(`SELECT id, name, email FROM volunteers WHERE id IN (${gone.map(() => '?').join(',')})`).bind(...gone).all()).results;
    for (const v of vs) people[v.id] = { volunteer_id: v.id, name: v.name, email: v.email, shifts: [] };
  }
  const due = [];
  for (const p of Object.values(people)) {
    p.summary = p.shifts.map((s) => `${s.id}|${s.role}|${s.detail}|${s.date}|${s.start}|${s.end}|${s.label}|${s.crewAll.map((x) => `${x.volunteer_id}:${x.role}:${x.detail || ''}`).join(',')}`).join(';');
    const before = told[p.volunteer_id];
    if (before === p.summary || (before === undefined && p.summary === '')) continue;
    p.kind = before === undefined || before === '' ? 'new' : p.summary === '' ? 'removed' : 'changed';
    due.push(p);
  }
  due.sort((a, b) => a.name.localeCompare(b.name));
  return due;
}

// onlyVolunteerId: email just that person (used when someone joins a shift themselves).
async function notifyMonth(c, month, onlyVolunteerId = null) {
  const db = c.env.DB;
  const due = (await notifyState(db, month.id)).filter((p) => onlyVolunteerId == null || p.volunteer_id === onlyVolunteerId);
  const withEmail = due.filter((p) => p.email);
  const ml = monthLabel(month.ym);
  const msgs = [];
  for (const p of withEmail) {
    const link = await newLink(c, p.volunteer_id);
    const list = p.shifts.map((s) => {
      const duty = roleDuty(s.role, s.detail);
      const crewLines = s.crew.map(crewLine);
      return {
        title: shiftLine(s),
        sub: `Your role: ${ROLE_NAMES[s.role]}` + (s.dropped ? ' · you told us you can’t make it' : ''),
        body: s.dropped ? '' : duty,
        lines: s.dropped ? [] : (crewLines.length ? ['On this shift:', ...crewLines] : ['No one else on this shift yet.']),
        link: s.dropped ? null : { text: 'Add to Google Calendar', href: gcalLink(c, s, ROLE_NAMES[s.role], calDetails(s), link) },
      };
    });
    const n = p.shifts.length;
    const body = p.kind === 'removed'
      ? emailBody(c, { heading: `You’re no longer scheduled in ${ml}`, paras: [`Hi ${firstName(p.name)}, the ${ml} schedule changed and you’re not on any shifts now. Thanks for offering to help!`], button: { text: 'See the schedule', href: link } })
      : emailBody(c, {
          heading: p.kind === 'new' ? `You’re on the ${ml} schedule` : `Your ${ml} shifts changed`,
          paras: [p.kind === 'new'
            ? `Hi ${firstName(p.name)}, thanks for signing up! Here ${n === 1 ? 'is your shift' : `are your ${n} shifts`}:`
            : `Hi ${firstName(p.name)}, the schedule was updated. Here ${n === 1 ? 'is your shift' : `are your ${n} shifts`} now:`],
          list,
          button: { text: 'View or edit your shift details', href: link },
        });
    const subject = p.kind === 'removed' ? `You’re no longer scheduled in ${ml}` : p.kind === 'new' ? `Your ${ml} shifts` : `Update: your ${ml} shifts`;
    msgs.push({ to: p.email, subject, ...body, volunteer_id: p.volunteer_id, month_id: month.id, kind: 'shifts-' + p.kind, _p: p });
  }
  const result = { sent: 0, failed: 0, no_email: due.filter((p) => !p.email).map((p) => p.name) };
  if (!msgs.length) return result;
  const r = await sendEmails(c, msgs.map(({ _p, ...m }) => m));
  result.sent = r.sent; result.failed = r.failed;
  const okMsgs = msgs.filter((_, i) => r.oks[i]);
  if (okMsgs.length) {
    // Remember what each person was told (only those whose email went out).
    const t = now();
    await db.batch(okMsgs.map((m) => db.prepare(
      'INSERT INTO notified (month_id, volunteer_id, summary, at) VALUES (?, ?, ?, ?) ON CONFLICT(month_id, volunteer_id) DO UPDATE SET summary = excluded.summary, at = excluded.at'
    ).bind(month.id, m._p.volunteer_id, m._p.summary, t)));
    if (onlyVolunteerId == null) await logStmt(db, month.id, c.get('admin'), `Emailed ${r.sent} ${r.sent === 1 ? 'person' : 'people'} about their shifts`).run();
    // Shifts starting within the reminder window were just covered by this email: skip their reminder.
    const hours = Number(c.env.REMINDER_HOURS ?? 48), zone = tz(c), cutoff = Date.now() + hours * 3600e3;
    const covered = okMsgs.flatMap((m) => m._p.shifts.filter((sh) => !sh.dropped && zonedMs(sh.date, sh.start, zone) <= cutoff).map((sh) => [m._p.volunteer_id, sh.id]));
    if (hours && covered.length) await db.batch(covered.map(([vid, sid]) => db.prepare(
      'UPDATE assignments SET reminded_at = ? WHERE volunteer_id = ? AND shift_id = ? AND removed_at IS NULL AND reminded_at IS NULL'
    ).bind(t, vid, sid)));
  }
  return result;
}

// "Clear without sending": treat everyone currently due an update as told, without emailing.
// Their next email (if any) only goes out for changes made after this.
app.post('/api/admin/months/:id/mark-notified', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('id'), 10));
  if (!m) return bad(c, 'Month not found.', 404);
  const due = await notifyState(db, m.id);
  if (!due.length) return c.json({ ok: true, cleared: 0 });
  const t = now();
  await db.batch([
    ...due.map((p) => db.prepare(
      'INSERT INTO notified (month_id, volunteer_id, summary, at) VALUES (?, ?, ?, ?) ON CONFLICT(month_id, volunteer_id) DO UPDATE SET summary = excluded.summary, at = excluded.at'
    ).bind(m.id, p.volunteer_id, p.summary, t)),
    logStmt(db, m.id, c.get('admin'), `Cleared ${due.length} pending email update${due.length === 1 ? '' : 's'} without sending (${due.map((p) => p.name).join(', ')})`),
  ]);
  return c.json({ ok: true, cleared: due.length });
});

// "Reset all": take everyone off every shift in the month (soft delete, so it stays in the history).
app.post('/api/admin/months/:id/reset-assignments', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('id'), 10));
  if (!m) return bad(c, 'Month not found.', 404);
  if (m.status !== 'open' && m.status !== 'scheduling') return bad(c, 'Reset is only available while signups are open or during scheduling.');
  const r = await db.prepare(
    `UPDATE assignments SET removed_at = ?, removed_by = ?
     WHERE removed_at IS NULL AND shift_id IN (SELECT id FROM shifts WHERE month_id = ?)`
  ).bind(now(), c.get('admin'), m.id).run();
  const n = r.meta?.changes ?? 0;
  // Start over also means every shift is back to "Running".
  await db.prepare('UPDATE shifts SET running = 1, updated_at = ? WHERE month_id = ? AND deleted_at IS NULL AND running = 0').bind(now(), m.id).run();
  await logStmt(db, m.id, c.get('admin'), `Reset the shift cards (took ${n} ${n === 1 ? 'person' : 'people'} off shifts, all shifts set to Running)`).run();
  return c.json({ ok: true, removed: n });
});

app.post('/api/admin/months/:id/notify', async (c) => {
  const m = await getMonth(c.env.DB, parseInt(c.req.param('id'), 10));
  if (!m) return bad(c, 'Month not found.', 404);
  if (m.status !== 'published') return bad(c, 'Publish the month first.');
  if (!emailOn(c.env)) return bad(c, 'Email isn’t set up yet.', 503);
  return c.json(await notifyMonth(c, m));
});

const STATUS_LOG = {
  draft: 'Moved back to draft (hidden from volunteers)',
  open: 'Opened signups',
  scheduling: 'Closed signups; scheduling',
  published: 'Published the schedule',
};

app.patch('/api/admin/months/:id', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('id'), 10));
  if (!m) return bad(c, 'Month not found.', 404);
  const b = await c.req.json().catch(() => ({}));
  const t = now();
  const stmts = [];
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) return bad(c, 'Unknown stage.');
    if (b.status !== m.status) {
      stmts.push(db.prepare('UPDATE months SET status = ?, updated_at = ?, published_at = CASE WHEN ? = \'published\' THEN ? ELSE published_at END WHERE id = ?')
        .bind(b.status, t, b.status, t, m.id));
      stmts.push(logStmt(db, m.id, c.get('admin'), STATUS_LOG[b.status]));
    }
  }
  if (b.deadline !== undefined) {
    const d = b.deadline || null;
    if (d && !isYmd(d)) return bad(c, 'Bad deadline date.');
    stmts.push(db.prepare('UPDATE months SET deadline = ?, updated_at = ? WHERE id = ?').bind(d, t, m.id));
    stmts.push(logStmt(db, m.id, c.get('admin'), d ? `Set signup deadline to ${dayLabel(d)}` : 'Removed signup deadline'));
  }
  if (stmts.length) await db.batch(stmts);
  let emails = null;
  if (b.status === 'published' && m.status !== 'published' && emailOn(c.env)) {
    try { emails = await notifyMonth(c, m); } catch (e) { console.error('[email] publish emails failed', e); emails = { sent: 0, failed: -1, no_email: [] }; }
  }
  return c.json({ ok: true, emails });
});

app.delete('/api/admin/months/:id', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('id'), 10));
  if (!m) return bad(c, 'Month not found.', 404);
  await db.batch([
    db.prepare('UPDATE months SET deleted_at = ? WHERE id = ?').bind(now(), m.id),
    logStmt(db, m.id, c.get('admin'), `Deleted ${monthLabel(m.ym)}`),
  ]);
  return c.json({ ok: true });
});

// Everything admins need for one month: shifts, who's available, who's assigned.
app.get('/api/admin/months/:id', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('id'), 10));
  if (!m) return bad(c, 'Month not found.', 404);
  const shifts = await shiftsOf(db, [m.id]);
  const responses = (await db.prepare(
    `SELECT r.id, r.volunteer_id, r.max_shifts, r.note, r.updated_at, v.name, v.phone, v.email
     FROM responses r JOIN volunteers v ON v.id = r.volunteer_id
     WHERE r.month_id = ? AND r.deleted_at IS NULL AND v.deleted_at IS NULL ORDER BY v.name COLLATE NOCASE`
  ).bind(m.id).all()).results;
  const avail = responses.length ? (await db.prepare(
    `SELECT response_id, shift_id, role, detail FROM availability WHERE deleted_at IS NULL
     AND response_id IN (${responses.map(() => '?').join(',')})`
  ).bind(...responses.map((r) => r.id)).all()).results : [];
  const assigns = await liveAssignments(db, shifts.map((s) => s.id));
  // People assigned by hand who didn't fill in the form still need names/contacts.
  const extraIds = [...new Set(assigns.map((a) => a.volunteer_id))].filter((id) => !responses.some((r) => r.volunteer_id === id));
  const extras = extraIds.length ? (await db.prepare(
    `SELECT id, name, phone, email FROM volunteers WHERE id IN (${extraIds.map(() => '?').join(',')})`
  ).bind(...extraIds).all()).results : [];
  const log = (await db.prepare('SELECT at, by, text FROM log WHERE month_id = ? ORDER BY at DESC LIMIT 200').bind(m.id).all()).results;
  let email = { enabled: emailOn(c.env), due: [] };
  if (m.status === 'published') {
    email.due = (await notifyState(db, m.id)).map((p) => ({ volunteer_id: p.volunteer_id, name: p.name, kind: p.kind, has_email: !!p.email }));
  }
  const lastFail = (await db.prepare('SELECT at, error FROM email_log WHERE ok = 0 AND month_id = ? ORDER BY at DESC LIMIT 1').bind(m.id).first());
  email.last_failure = lastFail || null;

  const respById = Object.fromEntries(responses.map((r) => [r.id, r]));
  return c.json({
    today: todayIn(tz(c)),
    month: { ...m, label: monthLabel(m.ym) },
    shifts: shifts.map((s) => ({ id: s.id, date: s.date, start: s.start_time, end: s.end_time, label: s.label, running: !!s.running })),
    people: [
      ...responses.map((r) => ({
        volunteer_id: r.volunteer_id, name: r.name, public_name: publicName(r.name), phone: r.phone, email: r.email,
        max_shifts: r.max_shifts, max: maxNumber(r.max_shifts), note: r.note, responded: true, updated_at: r.updated_at,
      })),
      ...extras.map((v) => ({
        volunteer_id: v.id, name: v.name, public_name: publicName(v.name), phone: v.phone, email: v.email,
        max_shifts: null, max: null, note: '', responded: false,
      })),
    ],
    availability: avail.map((a) => ({ volunteer_id: respById[a.response_id].volunteer_id, shift_id: a.shift_id, role: a.role, detail: a.detail })),
    assignments: assigns.map((a) => ({
      id: a.id, shift_id: a.shift_id, volunteer_id: a.volunteer_id, role: a.role, detail: a.detail,
      dropped: !!a.dropout_at, dropout_note: a.dropout_note, assigned_by: a.assigned_by, self: !!a.self_joined, note: a.vnote, note_at: a.vnote_at, cancel_req: a.cancel_requested_at, requested: !!a.requested,
    })),
    log,
    email,
  });
});

// ---------- Admin: shifts ----------

function readShift(b) {
  const date = b.date, start = b.start, end = b.end;
  if (!isYmd(date)) return { error: 'Pick a date.' };
  if (!isHm(start) || !isHm(end)) return { error: 'Pick start and end times.' };
  return { date, start, end, label: str(b.label, 40) };
}

app.post('/api/admin/months/:id/shifts', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('id'), 10));
  if (!m) return bad(c, 'Month not found.', 404);
  const s = readShift(await c.req.json().catch(() => ({})));
  if (s.error) return bad(c, s.error);
  if (s.date.slice(0, 7) !== m.ym) return bad(c, `That date isn’t in ${monthLabel(m.ym)}.`);
  const t = now();
  const r = await db.prepare('INSERT INTO shifts (month_id, date, start_time, end_time, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(m.id, s.date, s.start, s.end, s.label, t, t).first();
  await logStmt(db, m.id, c.get('admin'), `Added shift ${dayLabel(s.date)} ${timeLabel(s.start)}–${timeLabel(s.end)}${s.label ? ' (' + s.label + ')' : ''}`).run();
  return c.json({ id: r.id });
});

async function getShift(db, id) {
  return db.prepare(
    `SELECT s.*, m.ym FROM shifts s JOIN months m ON m.id = s.month_id
     WHERE s.id = ? AND s.deleted_at IS NULL AND m.deleted_at IS NULL`
  ).bind(id).first();
}
const shiftName = (s) => `${dayLabel(s.date)} ${timeLabel(s.start_time)}`;

app.patch('/api/admin/shifts/:id', async (c) => {
  const db = c.env.DB;
  const s = await getShift(db, parseInt(c.req.param('id'), 10));
  if (!s) return bad(c, 'Shift not found.', 404);
  const b = await c.req.json().catch(() => ({}));
  const t = now();
  if (b.running !== undefined) {
    await db.batch([
      db.prepare('UPDATE shifts SET running = ?, updated_at = ? WHERE id = ?').bind(b.running ? 1 : 0, t, s.id),
      logStmt(db, s.month_id, c.get('admin'), `${shiftName(s)}: marked ${b.running ? 'running' : 'not running'}`),
    ]);
    return c.json({ ok: true });
  }
  const n = readShift(b);
  if (n.error) return bad(c, n.error);
  if (n.date.slice(0, 7) !== s.ym) return bad(c, `That date isn’t in ${monthLabel(s.ym)}.`);
  await db.batch([
    db.prepare('UPDATE shifts SET date = ?, start_time = ?, end_time = ?, label = ?, updated_at = ? WHERE id = ?').bind(n.date, n.start, n.end, n.label, t, s.id),
    logStmt(db, s.month_id, c.get('admin'), `Changed shift ${shiftName(s)} to ${dayLabel(n.date)} ${timeLabel(n.start)}–${timeLabel(n.end)}${n.label ? ' (' + n.label + ')' : ''}`),
  ]);
  return c.json({ ok: true });
});

app.delete('/api/admin/shifts/:id', async (c) => {
  const db = c.env.DB;
  const s = await getShift(db, parseInt(c.req.param('id'), 10));
  if (!s) return bad(c, 'Shift not found.', 404);
  await db.batch([
    db.prepare('UPDATE shifts SET deleted_at = ? WHERE id = ?').bind(now(), s.id),
    logStmt(db, s.month_id, c.get('admin'), `Deleted shift ${shiftName(s)}`),
  ]);
  return c.json({ ok: true });
});

// ---------- Admin: assignments ----------

app.post('/api/admin/shifts/:id/assign', async (c) => {
  const db = c.env.DB;
  const s = await getShift(db, parseInt(c.req.param('id'), 10));
  if (!s) return bad(c, 'Shift not found.', 404);
  const b = await c.req.json().catch(() => ({}));
  const v = await db.prepare('SELECT id, name FROM volunteers WHERE id = ? AND deleted_at IS NULL').bind(parseInt(b.volunteer_id, 10)).first();
  if (!v) return bad(c, 'Person not found.', 404);
  if (!ROLES.includes(b.role)) return bad(c, 'Pick a role.');
  const already = await db.prepare('SELECT id FROM assignments WHERE shift_id = ? AND volunteer_id = ? AND removed_at IS NULL').bind(s.id, v.id).first();
  if (already) return c.json({ id: already.id });
  if (b.role === 'lead') {
    const o = await otherLead(db, s.id);
    if (o && !b.replace_lead) return leadTaken(c, o);
    if (o) await db.batch(replaceLeadStmts(c, db, o, s.month_id, false));
  }
  const r = await db.prepare('INSERT INTO assignments (shift_id, volunteer_id, role, detail, assigned_by, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(s.id, v.id, b.role, b.role === 'partial' ? str(b.detail, 120) : '', c.get('admin'), now()).first();
  await logStmt(db, s.month_id, c.get('admin'), `Put ${v.name} on ${shiftName(s)} as ${ROLE_NAMES[b.role]}`).run();
  return c.json({ id: r.id });
});

// Only one Shift Lead per shift (not counting someone who said they can't make it).
async function otherLead(db, shiftId, exceptAssignmentId) {
  return db.prepare(
    `SELECT a.id, a.cancel_requested_at, v.name FROM assignments a JOIN volunteers v ON v.id = a.volunteer_id
     WHERE a.shift_id = ? AND a.role = 'lead' AND a.removed_at IS NULL AND a.dropout_at IS NULL AND a.id != ?`
  ).bind(shiftId, exceptAssignmentId || 0).first();
}
// Switching who leads (replace_lead): the old lead becomes Full Shift if the new lead was
// Full Shift (a straight swap), and comes off the shift if the new lead wasn't on it yet.
// A lead who asked to be cancelled always comes off.
function replaceLeadStmts(c, db, old, monthId, toFull) {
  const by = c.get('admin');
  return toFull
    ? [db.prepare("UPDATE assignments SET role = 'full', detail = '', cancel_requested_at = NULL WHERE id = ?").bind(old.id), logStmt(db, monthId, by, `${old.name}: now Full Shift (lead switched)`)]
    : [db.prepare('UPDATE assignments SET removed_at = ?, removed_by = ? WHERE id = ?').bind(now(), by, old.id),
       logStmt(db, monthId, by, `Took ${old.name} off as lead (${old.cancel_requested_at ? 'they had asked to be cancelled; ' : ''}lead switched)`)];
}
const leadTaken = (c, who) => bad(c, `This shift already has a lead (${who.name}). Change them to Full Shift or take them off first.`, 409);

async function getAssignment(db, id) {
  return db.prepare(
    `SELECT a.*, v.name, s.date, s.start_time, s.month_id FROM assignments a
     JOIN volunteers v ON v.id = a.volunteer_id JOIN shifts s ON s.id = a.shift_id
     WHERE a.id = ? AND a.removed_at IS NULL`
  ).bind(id).first();
}

app.patch('/api/admin/assignments/:id', async (c) => {
  const db = c.env.DB;
  const a = await getAssignment(db, parseInt(c.req.param('id'), 10));
  if (!a) return bad(c, 'Not found.', 404);
  const b = await c.req.json().catch(() => ({}));
  const stmts = [];
  if (b.role !== undefined) {
    if (!ROLES.includes(b.role)) return bad(c, 'Pick a role.');
    if (b.role === 'lead' && !a.dropout_at) {
      const o = await otherLead(db, a.shift_id, a.id);
      if (o && !b.replace_lead) return leadTaken(c, o);
      if (o) stmts.push(...replaceLeadStmts(c, db, o, a.month_id, a.role === 'full' && !o.cancel_requested_at));
    }
    // A lead's cancellation request no longer applies once they're not the lead.
    stmts.push(db.prepare('UPDATE assignments SET role = ?, detail = ?, cancel_requested_at = CASE WHEN ? = \'lead\' THEN cancel_requested_at ELSE NULL END WHERE id = ?').bind(b.role, b.role === 'partial' ? str(b.detail ?? a.detail, 120) : '', b.role, a.id));
    stmts.push(logStmt(db, a.month_id, c.get('admin'), `${a.name} on ${dayLabel(a.date)} ${timeLabel(a.start_time)}: now ${ROLE_NAMES[b.role]}`));
  }
  if (b.keep_lead === true && a.cancel_requested_at) {
    stmts.push(db.prepare('UPDATE assignments SET cancel_requested_at = NULL WHERE id = ?').bind(a.id));
    stmts.push(logStmt(db, a.month_id, c.get('admin'), `Kept ${a.name}${a.role === 'lead' ? ' as lead' : ''} on ${dayLabel(a.date)} ${timeLabel(a.start_time)} (cleared cancellation request)`));
  }
  if (b.clear_note === true && a.vnote) {
    stmts.push(db.prepare("UPDATE assignments SET vnote = '', vnote_at = NULL WHERE id = ?").bind(a.id));
    stmts.push(logStmt(db, a.month_id, c.get('admin'), `Cleared ${a.name}’s note on ${dayLabel(a.date)} ${timeLabel(a.start_time)}`));
  }
  if (b.keep === true && a.dropout_at) {
    if ((b.role || a.role) === 'lead') { const o = await otherLead(db, a.shift_id, a.id); if (o) return leadTaken(c, o); }
    stmts.push(db.prepare("UPDATE assignments SET dropout_at = NULL, dropout_note = '' WHERE id = ?").bind(a.id));
    stmts.push(logStmt(db, a.month_id, c.get('admin'), `Kept ${a.name} on ${dayLabel(a.date)} ${timeLabel(a.start_time)} (cleared “can’t make it”)`));
  }
  // Approve a request to join: they become a normal member of the shift and get their shifts email.
  const approving = b.approve === true && a.requested;
  if (approving) {
    stmts.push(db.prepare('UPDATE assignments SET requested = 0 WHERE id = ?').bind(a.id));
    stmts.push(logStmt(db, a.month_id, c.get('admin'), `Approved ${a.name}’s request to join ${dayLabel(a.date)} ${timeLabel(a.start_time)}`));
  }
  if (stmts.length) await db.batch(stmts);
  let emailed = false;
  if (approving && emailOn(c.env)) {
    const m = await getMonth(db, a.month_id);
    if (m && m.status === 'published') {
      try { emailed = (await notifyMonth(c, m, a.volunteer_id)).sent > 0; } catch (e) { console.error('approve email', e); }
    }
  }
  return c.json({ ok: true, emailed });
});

app.delete('/api/admin/assignments/:id', async (c) => {
  const db = c.env.DB;
  const a = await getAssignment(db, parseInt(c.req.param('id'), 10));
  if (!a) return bad(c, 'Not found.', 404);
  await db.batch([
    db.prepare('UPDATE assignments SET removed_at = ?, removed_by = ? WHERE id = ?').bind(now(), c.get('admin'), a.id),
    logStmt(db, a.month_id, c.get('admin'), a.requested
      ? `Declined ${a.name}’s request to join ${dayLabel(a.date)} ${timeLabel(a.start_time)}`
      : `Took ${a.name} off ${dayLabel(a.date)} ${timeLabel(a.start_time)}`),
  ]);
  return c.json({ ok: true });
});

// ---------- Admin: people ----------

app.get('/api/admin/volunteers', async (c) => {
  const rows = (await c.env.DB.prepare(
    'SELECT id, name, phone, email FROM volunteers WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE'
  ).all()).results;
  return c.json({ volunteers: rows });
});

// Someone who didn't use the form (e.g. texted an admin).
app.post('/api/admin/volunteers', async (c) => {
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  const name = str(b.name, 80);
  if (!name) return bad(c, 'Enter a name.');
  const t = now();
  const r = await db.prepare('INSERT INTO volunteers (name, phone, email, added_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(name, str(b.phone, 40), str(b.email, 120), c.get('admin'), t, t).first();
  return c.json({ id: r.id });
});

// ---------- Admin: editing what people submitted ----------

async function getVolunteer(db, id) {
  return db.prepare('SELECT * FROM volunteers WHERE id = ? AND deleted_at IS NULL').bind(id).first();
}

// Contact details.
app.patch('/api/admin/volunteers/:id', async (c) => {
  const db = c.env.DB;
  const v = await getVolunteer(db, parseInt(c.req.param('id'), 10));
  if (!v) return bad(c, 'Person not found.', 404);
  const b = await c.req.json().catch(() => ({}));
  const name = str(b.name, 80), email = str(b.email, 120), phone = str(b.phone, 40);
  if (!name) return bad(c, 'Enter a name.');
  if (email && !validEmail(email)) return bad(c, 'That email address doesn’t look right.');
  const changed = [['name', v.name, name], ['email', v.email, email], ['phone', v.phone, phone]].filter(([, a, z]) => a !== z).map(([k]) => k);
  if (!changed.length) return c.json({ ok: true });
  await db.batch([
    db.prepare('UPDATE volunteers SET name = ?, email = ?, phone = ?, updated_at = ? WHERE id = ?').bind(name, email, phone, now(), v.id),
    logStmt(db, parseInt(b.month_id, 10) || null, c.get('admin'), `Edited ${v.name}’s ${changed.join(', ')}${v.name !== name ? ` (now “${name}”)` : ''}`),
  ]);
  return c.json({ ok: true });
});

// Someone's answers for one month (replaces them). No email is sent for admin edits.
app.put('/api/admin/months/:mid/responses/:vid', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('mid'), 10));
  const v = await getVolunteer(db, parseInt(c.req.param('vid'), 10));
  if (!m || !v) return bad(c, 'Not found.', 404);
  const b = await c.req.json().catch(() => ({}));
  const maxShifts = MAX_CHOICES.includes(String(b.max_shifts)) ? String(b.max_shifts) : null;
  const valid = new Set((await shiftsOf(db, [m.id])).map((s) => s.id));
  const picks = [];
  for (const p of Array.isArray(b.availability) ? b.availability : []) {
    const sid = parseInt(p.shift_id, 10);
    if (!valid.has(sid) || !ROLES.includes(p.role) || picks.some((x) => x.shift_id === sid)) continue;
    picks.push({ shift_id: sid, role: p.role, detail: p.role === 'partial' ? str(p.detail, 120) : '' });
  }
  if (picks.length && !maxShifts) return bad(c, 'Choose how many shifts they’d like.');
  const t = now();
  const existing = await db.prepare('SELECT id FROM responses WHERE month_id = ? AND volunteer_id = ? AND deleted_at IS NULL').bind(m.id, v.id).first();
  const stmts = [];
  if (existing) stmts.push(db.prepare('UPDATE availability SET deleted_at = ? WHERE response_id = ? AND deleted_at IS NULL').bind(t, existing.id));
  if (!picks.length) {
    if (existing) stmts.push(db.prepare('UPDATE responses SET deleted_at = ?, updated_at = ? WHERE id = ?').bind(t, t, existing.id));
  } else {
    let rid = existing && existing.id;
    if (rid) stmts.push(db.prepare('UPDATE responses SET max_shifts = ?, note = ?, updated_at = ? WHERE id = ?').bind(maxShifts, str(b.note, 500), t, rid));
    else rid = (await db.prepare('INSERT INTO responses (month_id, volunteer_id, max_shifts, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(m.id, v.id, maxShifts, str(b.note, 500), t, t).first()).id;
    for (const p of picks) {
      stmts.push(db.prepare('INSERT INTO availability (response_id, shift_id, role, detail, created_at) VALUES (?, ?, ?, ?, ?)').bind(rid, p.shift_id, p.role, p.detail, t));
      if (p.role === 'partial') stmts.push(syncPartialNote(db, v.id, p));
    }
  }
  stmts.push(logStmt(db, m.id, c.get('admin'), `Edited ${v.name}’s answers (${picks.length} shift${picks.length === 1 ? '' : 's'}${maxShifts ? `, wants ${maxShifts}` : ''})`));
  await db.batch(stmts);
  return c.json({ ok: true });
});

// Remove someone from one month: their answers and any shifts they're on that month.
app.delete('/api/admin/months/:mid/responses/:vid', async (c) => {
  const db = c.env.DB;
  const m = await getMonth(db, parseInt(c.req.param('mid'), 10));
  const v = await getVolunteer(db, parseInt(c.req.param('vid'), 10));
  if (!m || !v) return bad(c, 'Not found.', 404);
  const t = now(), by = c.get('admin');
  await db.batch([
    db.prepare(`UPDATE availability SET deleted_at = ? WHERE deleted_at IS NULL AND response_id IN
      (SELECT id FROM responses WHERE month_id = ? AND volunteer_id = ? AND deleted_at IS NULL)`).bind(t, m.id, v.id),
    db.prepare('UPDATE responses SET deleted_at = ?, updated_at = ? WHERE month_id = ? AND volunteer_id = ? AND deleted_at IS NULL').bind(t, t, m.id, v.id),
    db.prepare(`UPDATE assignments SET removed_at = ?, removed_by = ? WHERE volunteer_id = ? AND removed_at IS NULL
      AND shift_id IN (SELECT id FROM shifts WHERE month_id = ?)`).bind(t, by, v.id, m.id),
    logStmt(db, m.id, by, `Removed ${v.name} from ${monthLabel(m.ym)}`),
  ]);
  return c.json({ ok: true });
});

// Delete someone entirely. Hidden everywhere (including past schedules), taken off upcoming
// shifts and open signups, and their personal links stop working. Nothing is erased.
app.delete('/api/admin/volunteers/:id', async (c) => {
  const db = c.env.DB;
  const v = await getVolunteer(db, parseInt(c.req.param('id'), 10));
  if (!v) return bad(c, 'Person not found.', 404);
  const t = now(), by = c.get('admin'), today = todayIn(tz(c));
  await db.batch([
    db.prepare('UPDATE volunteers SET deleted_at = ?, updated_at = ? WHERE id = ?').bind(t, t, v.id),
    db.prepare(`UPDATE assignments SET removed_at = ?, removed_by = ? WHERE volunteer_id = ? AND removed_at IS NULL
      AND shift_id IN (SELECT id FROM shifts WHERE date >= ?)`).bind(t, by, v.id, today),
    db.prepare(`UPDATE responses SET deleted_at = ?, updated_at = ? WHERE volunteer_id = ? AND deleted_at IS NULL
      AND month_id IN (SELECT id FROM months WHERE status IN ('draft','open','scheduling'))`).bind(t, t, v.id),
    logStmt(db, parseInt(c.req.query('month') || '', 10) || null, by, `Deleted ${v.name} (and took them off upcoming shifts)`),
  ]);
  return c.json({ ok: true });
});

// ---------- Fallbacks ----------

app.notFound((c) => c.text('Not found', 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: 'Something went wrong. Please try again.' }, 500);
});

// ---------- Shift reminders (runs every hour) ----------
// Everyone on a shift that starts within the next REMINDER_HOURS (default 48) gets one reminder
// email: their role, duties, who else is on, phone numbers and notes, plus their personal link.
// Only published, running shifts; approved people who haven't been taken off; once per assignment.
// Set REMINDER_HOURS to "0" to switch reminders off. Links use SITE_URL (no request to read it from).
async function sendReminders(env, ctx) {
  const hours = Number(env.REMINDER_HOURS ?? 48);
  if (!hours || !env.SITE_URL || !emailOn(env)) return { skipped: true };
  const db = env.DB;
  await ensureSchema(db);
  // A stand-in for the request context the email helpers expect.
  const c = { env, executionCtx: ctx, req: { url: env.SITE_URL }, get: () => 'Reminder' };
  const zone = tz(c), nowMs = Date.now();
  const today = todayIn(zone);
  const until = new Date(nowMs + (hours + 24) * 3600e3).toISOString().slice(0, 10); // rough date window, refined below
  const rows = (await db.prepare(
    `SELECT a.id, a.volunteer_id, a.role, a.detail, a.cancel_requested_at, a.vnote,
            s.id AS shift_id, s.date, s.start_time, s.end_time, s.label, s.month_id, v.name, v.email
     FROM assignments a JOIN shifts s ON s.id = a.shift_id JOIN months m ON m.id = s.month_id JOIN volunteers v ON v.id = a.volunteer_id
     WHERE a.removed_at IS NULL AND a.dropout_at IS NULL AND a.requested = 0 AND a.reminded_at IS NULL
       AND s.deleted_at IS NULL AND s.running = 1 AND m.deleted_at IS NULL AND m.status = 'published'
       AND v.deleted_at IS NULL AND s.date >= ? AND s.date <= ?`
  ).bind(today, until).all()).results.filter((r) => {
    const startMs = zonedMs(r.date, r.start_time, zone);
    return startMs > nowMs && startMs - nowMs <= hours * 3600e3;
  });
  if (!rows.length) return { sent: 0 };
  const crew = await crewOf(db, [...new Set(rows.map((r) => r.shift_id))]);
  const notes = {};
  for (const r of (await db.prepare(
    `SELECT shift_id, volunteer_id, vnote FROM assignments WHERE removed_at IS NULL AND requested = 0 AND vnote != '' AND shift_id IN (${[...new Set(rows.map((r) => r.shift_id))].join(',')})`
  ).all()).results) notes[`${r.shift_id}:${r.volunteer_id}`] = r.vnote;
  const msgs = [], msgIds = [], noEmailIds = [];
  for (const r of rows) {
    if (!r.email) { noEmailIds.push(r.id); continue; } // nothing to send; don't look again every hour
    const s = { id: r.shift_id, date: r.date, start: r.start_time, end: r.end_time, label: r.label, role: r.role, detail: r.detail,
      crew: (crew[r.shift_id] || []).filter((x) => x.volunteer_id !== r.volunteer_id) };
    const link = await newLink(c, r.volunteer_id);
    const crewLines = s.crew.map((x) => crewLine(x) + (notes[`${r.shift_id}:${x.volunteer_id}`] ? ` (note: ${notes[`${r.shift_id}:${x.volunteer_id}`].replace(/\n/g, ' / ')})` : ''));
    const body = emailBody(c, {
      heading: `Reminder: your shift is coming up`,
      paras: [`Hi ${firstName(r.name)}, just a reminder that you’re on this shift:`,
        r.cancel_requested_at ? 'You asked to cancel this shift. Until an admin confirms coverage you’re still on it, so please check with your shift lead.' : null].filter(Boolean),
      list: [{
        title: shiftLine(s),
        sub: `Your role: ${ROLE_NAMES[s.role]}`,
        body: roleDuty(s.role, s.detail),
        lines: [...(crewLines.length ? ['On this shift:', ...crewLines] : ['No one else on this shift yet.']),
          ...(r.vnote ? [`Your note: ${r.vnote.replace(/\n/g, ' / ')}`] : [])],
        link: { text: 'Add to Google Calendar', href: gcalLink(c, s, ROLE_NAMES[s.role], calDetails(s), link) },
      }],
      button: { text: 'View or edit your shift details', href: link },
    });
    msgs.push({ to: r.email, subject: `Reminder: ${calTitle(env, ROLE_NAMES[s.role])}, ${shiftLine(s)}`, ...body, volunteer_id: r.volunteer_id, month_id: r.month_id, kind: 'reminder' });
    msgIds.push(r.id);
  }
  const res = msgs.length ? await sendEmails(c, msgs) : { sent: 0, failed: 0, oks: [] };
  // Mark as reminded: those whose email went out, and people with no email. Failed sends retry next hour.
  const done = [...noEmailIds, ...msgIds.filter((_, i) => res.oks[i])];
  if (done.length) await db.prepare(`UPDATE assignments SET reminded_at = ? WHERE id IN (${done.join(',')})`).bind(now()).run();
  return { sent: res.sent, failed: res.failed };
}

export default {
  fetch: app.fetch,
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendReminders(env, ctx).then((r) => console.log('reminders', JSON.stringify(r))).catch((e) => console.error('reminders', e)));
  },
};
