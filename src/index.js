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
const ROLE_NAMES = { lead: 'Shift Lead', full: 'Full shift', partial: 'Partial shift', shadow: 'Shadowing' };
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
  const q = `SELECT a.id, a.shift_id, a.volunteer_id, a.role, a.detail, a.dropout_at, a.dropout_note, a.assigned_by, v.name
             FROM assignments a JOIN volunteers v ON v.id = a.volunteer_id
             WHERE a.removed_at IS NULL AND a.shift_id IN (${shiftIds.map(() => '?').join(',')})
             ORDER BY a.id`;
  return (await db.prepare(q).bind(...shiftIds).all()).results;
}
const roleOrder = (r) => ROLES.indexOf(r);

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
    (byShift[a.shift_id] ||= []).push({ name: publicName(a.name), role: a.role, detail: a.detail });
  }
  for (const list of Object.values(byShift)) list.sort((x, y) => roleOrder(x.role) - roleOrder(y.role) || x.name.localeCompare(y.name));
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
async function volunteerFromToken(c) {
  const token = meToken(c);
  if (!token || token.length < 20 || token.length > 100) return null;
  return c.env.DB.prepare('SELECT * FROM volunteers WHERE token_hash = ? AND deleted_at IS NULL').bind(await sha256(token)).first();
}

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
    accepting: m.status === 'open' && (!m.deadline || today <= m.deadline),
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
    const mine = (await db.prepare(
      `SELECT a.id, a.role, a.detail, a.dropout_at, s.id AS shift_id, s.date, s.start_time, s.end_time, s.label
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
        assignment_id: a.id, role: a.role, detail: a.detail, dropped: !!a.dropout_at,
        shift_id: a.shift_id, date: a.date, start: a.start_time, end: a.end_time, label: a.label,
      })),
    };
  }

  return c.json({
    today, title: c.env.SITE_TITLE || 'Shifts', published, signups, me,
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || '',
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
  if (month.deadline && today > month.deadline) return bad(c, 'The signup deadline for this month has passed.');

  const name = str(b.name, 80);
  const phone = str(b.phone, 40);
  const email = str(b.email, 120);
  if (!name) return bad(c, 'Please enter your name.');
  if (!phone && !email) return bad(c, 'Please enter a phone number or email so we can reach you.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(c, 'That email address doesn’t look right.');
  if (phone && phone.replace(/\D/g, '').length < 7) return bad(c, 'That phone number doesn’t look right.');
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
  const existing = v ? await db.prepare('SELECT * FROM responses WHERE month_id = ? AND volunteer_id = ? AND deleted_at IS NULL').bind(month.id, v.id).first() : null;
  if (!picks.length && !existing) return bad(c, 'Pick at least one shift you could help with.');
  if (picks.length && !maxShifts) return bad(c, 'Please choose how many shifts you’d like.');

  if (!v) {
    try {
      if (!(await turnstileOk(c, b.turnstile))) return bad(c, 'Please complete the “I’m human” check and try again.');
    } catch (e) {
      return bad(c, 'Signups are temporarily unavailable (spam protection isn’t set up). Please tell an organizer.', 503);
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
  } else if (v.name !== name || v.phone !== phone || v.email !== email) {
    await db.prepare('UPDATE volunteers SET name = ?, phone = ?, email = ?, updated_at = ? WHERE id = ?').bind(name, phone, email, t, v.id).run();
  }

  const stmts = [];
  if (existing) {
    stmts.push(db.prepare('UPDATE availability SET deleted_at = ? WHERE response_id = ? AND deleted_at IS NULL').bind(t, existing.id));
    if (!picks.length) {
      // Cleared everything: withdraw from this month.
      stmts.push(db.prepare('UPDATE responses SET deleted_at = ?, updated_at = ? WHERE id = ?').bind(t, t, existing.id));
      await db.batch(stmts);
      return c.json({ ok: true, withdrawn: true, token: newToken });
    }
    stmts.push(db.prepare('UPDATE responses SET max_shifts = ?, note = ?, updated_at = ? WHERE id = ?').bind(maxShifts, note, t, existing.id));
    for (const p of picks) {
      stmts.push(db.prepare('INSERT INTO availability (response_id, shift_id, role, detail, created_at) VALUES (?, ?, ?, ?, ?)').bind(existing.id, p.shift_id, p.role, p.detail, t));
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
  return c.json({ ok: true, token: newToken });
});

// "Not you?" on a shared device.
app.post('/api/me/forget', (c) => {
  deleteCookie(c, ME_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

// "Can't make it anymore" on an assigned, upcoming shift.
app.post('/api/assignments/:id/dropout', async (c) => {
  const db = c.env.DB;
  const v = await volunteerFromToken(c);
  if (!v) return bad(c, 'We couldn’t tell who you are on this device. Please use your personal link.', 401);
  const b = await c.req.json().catch(() => ({}));
  const a = await db.prepare(
    `SELECT a.*, s.date, s.start_time, s.month_id FROM assignments a JOIN shifts s ON s.id = a.shift_id
     WHERE a.id = ? AND a.removed_at IS NULL`
  ).bind(parseInt(c.req.param('id'), 10)).first();
  if (!a || a.volunteer_id !== v.id) return bad(c, 'Shift not found.', 404);
  if (a.date < todayIn(tz(c))) return bad(c, 'That shift is in the past.');
  const undo = b.undo === true;
  await db.batch([
    db.prepare('UPDATE assignments SET dropout_at = ?, dropout_note = ? WHERE id = ?').bind(undo ? null : now(), undo ? '' : str(b.note, 300), a.id),
    logStmt(db, a.month_id, v.name, `${v.name} ${undo ? 'can make it again' : 'can’t make it anymore'}: ${dayLabel(a.date)} ${timeLabel(a.start_time)}`),
  ]);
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
function shiftEvent(s, host, title) {
  const dt = (d, t) => d.replace(/-/g, '') + 'T' + t.replace(':', '') + '00';
  const endDate = s.end <= s.start ? addDay(s.date) : s.date; // overnight shift
  const lines = (s.people || []).map((p) => `${ROLE_NAMES[p.role]}: ${p.name}${p.detail ? ` (${p.detail})` : ''}`);
  const lead = (s.people || []).filter((p) => p.role === 'lead').map((p) => p.name);
  const summary = `${s.label ? s.label + ' shift' : 'Shift'}${lead.length ? ' · Lead: ' + lead.join(', ') : ''}`;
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
function icsResponse(c, events, filename) {
  const title = c.env.SITE_TITLE || 'Shifts';
  const body = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//shifts//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsText(title)}`, 'X-WR-TIMEZONE:America/New_York', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H',
    ...VTIMEZONE_NY, ...events.flat(), 'END:VCALENDAR', '',
  ].join('\r\n');
  return c.body(body, 200, {
    'content-type': 'text/calendar; charset=utf-8',
    'content-disposition': `${filename ? 'attachment' : 'inline'}; filename="${filename || 'shifts.ics'}"`,
    'cache-control': 'public, max-age=300',
  });
}

// Every published shift (whole history, so past events stay in people's calendars).
app.get('/calendar.ics', async (c) => {
  await ensureSchema(c.env.DB);
  const host = new URL(c.req.url).host;
  const months = await publishedSchedule(c.env.DB, '', { pastMonths: true });
  const title = c.env.SITE_TITLE || 'Shifts';
  return icsResponse(c, months.flatMap((m) => m.shifts.map((s) => shiftEvent(s, host, title))));
});

// One shift, for "Add to my calendar".
app.get('/shift/:file{[0-9]+\\.ics}', async (c) => {
  await ensureSchema(c.env.DB);
  const id = parseInt(c.req.param('file'), 10);
  const host = new URL(c.req.url).host;
  const months = await publishedSchedule(c.env.DB, '', { pastMonths: true });
  const s = months.flatMap((m) => m.shifts).find((x) => x.id === id);
  if (!s) return c.text('Not found', 404);
  return icsResponse(c, [shiftEvent(s, host, c.env.SITE_TITLE || 'Shifts')], `shift-${s.date}.ics`);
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
  });
});

app.post('/api/admin/months', async (c) => {
  const db = c.env.DB;
  const b = await c.req.json().catch(() => ({}));
  if (!isYm(b.ym)) return bad(c, 'Pick a month.');
  const dupe = await db.prepare('SELECT id FROM months WHERE ym = ? AND deleted_at IS NULL').bind(b.ym).first();
  if (dupe) return bad(c, `${monthLabel(b.ym)} already exists.`);
  const t = now();
  const m = await db.prepare("INSERT INTO months (ym, status, created_at, updated_at) VALUES (?, 'draft', ?, ?) RETURNING id").bind(b.ym, t, t).first();
  await logStmt(db, m.id, c.get('admin'), `Created ${monthLabel(b.ym)}`).run();
  return c.json({ id: m.id });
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
  return c.json({ ok: true });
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
     WHERE r.month_id = ? AND r.deleted_at IS NULL ORDER BY v.name COLLATE NOCASE`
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
      dropped: !!a.dropout_at, dropout_note: a.dropout_note, assigned_by: a.assigned_by,
    })),
    log,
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
  if (b.role === 'lead') { const o = await otherLead(db, s.id); if (o) return leadTaken(c, o); }
  const r = await db.prepare('INSERT INTO assignments (shift_id, volunteer_id, role, detail, assigned_by, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(s.id, v.id, b.role, b.role === 'partial' ? str(b.detail, 120) : '', c.get('admin'), now()).first();
  await logStmt(db, s.month_id, c.get('admin'), `Put ${v.name} on ${shiftName(s)} as ${ROLE_NAMES[b.role]}`).run();
  return c.json({ id: r.id });
});

// Only one Shift Lead per shift (not counting someone who said they can't make it).
async function otherLead(db, shiftId, exceptAssignmentId) {
  return db.prepare(
    `SELECT v.name FROM assignments a JOIN volunteers v ON v.id = a.volunteer_id
     WHERE a.shift_id = ? AND a.role = 'lead' AND a.removed_at IS NULL AND a.dropout_at IS NULL AND a.id != ?`
  ).bind(shiftId, exceptAssignmentId || 0).first();
}
const leadTaken = (c, who) => bad(c, `This shift already has a lead (${who.name}). Change them to Full shift or take them off first.`, 409);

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
    if (b.role === 'lead' && !a.dropout_at) { const o = await otherLead(db, a.shift_id, a.id); if (o) return leadTaken(c, o); }
    stmts.push(db.prepare('UPDATE assignments SET role = ?, detail = ? WHERE id = ?').bind(b.role, b.role === 'partial' ? str(b.detail ?? a.detail, 120) : '', a.id));
    stmts.push(logStmt(db, a.month_id, c.get('admin'), `${a.name} on ${dayLabel(a.date)} ${timeLabel(a.start_time)}: now ${ROLE_NAMES[b.role]}`));
  }
  if (b.keep === true && a.dropout_at) {
    if ((b.role || a.role) === 'lead') { const o = await otherLead(db, a.shift_id, a.id); if (o) return leadTaken(c, o); }
    stmts.push(db.prepare("UPDATE assignments SET dropout_at = NULL, dropout_note = '' WHERE id = ?").bind(a.id));
    stmts.push(logStmt(db, a.month_id, c.get('admin'), `Kept ${a.name} on ${dayLabel(a.date)} ${timeLabel(a.start_time)} (cleared “can’t make it”)`));
  }
  if (stmts.length) await db.batch(stmts);
  return c.json({ ok: true });
});

app.delete('/api/admin/assignments/:id', async (c) => {
  const db = c.env.DB;
  const a = await getAssignment(db, parseInt(c.req.param('id'), 10));
  if (!a) return bad(c, 'Not found.', 404);
  await db.batch([
    db.prepare('UPDATE assignments SET removed_at = ?, removed_by = ? WHERE id = ?').bind(now(), c.get('admin'), a.id),
    logStmt(db, a.month_id, c.get('admin'), `Took ${a.name} off ${dayLabel(a.date)} ${timeLabel(a.start_time)}`),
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

// Someone who didn't use the form (e.g. texted an organizer).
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

// ---------- Fallbacks ----------

app.notFound((c) => c.text('Not found', 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: 'Something went wrong. Please try again.' }, 500);
});

export default app;
