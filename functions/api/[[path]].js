// Hearthbeat API (formerly Lunch Buddy) (Cloudflare Pages Function, D1 binding `DB`).
// Family members hold a random member token (sent as `Authorization: Bearer ...`).
// Phones that aren't in a family hold a random personal backup ("vault") token instead.
// Only SHA-256 hashes of tokens are stored. No emails or passwords: just nicknames.
import { sendPush, isPushEndpoint } from '../../lib/webpush.js';

const MAX_MEMBERS = 12;
const MAX_PENDING = 5;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_BACKUP = 300000;          // characters of JSON per member
const MOVE_TTL = 15 * 60 * 1000;    // move codes work once, for 15 minutes
const VAULT_IDLE = 400 * 86400000;  // personal backups untouched this long are deleted
const KEEP_DAYS = 120;              // after-school plans and notes older than this are deleted
const ACT_RE = /^[a-z]{2,12}$/;

class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});

const now = () => Date.now();
const uid = () => crypto.randomUUID();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CAL_KINDS = ['bday', 'test', 'game', 'show', 'doctor', 'trip', 'school', 'party', 'other'];
function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function randomCode(n = 6) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
}

// Backup tables are created on first use, so an existing database needs no manual migration.
let tablesReady = null;
function ensureBackupTables(env) {
  if (!tablesReady) {
    tablesReady = env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS backups (member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE, family_id TEXT NOT NULL, data TEXT NOT NULL, size INTEGER NOT NULL, updated_at INTEGER NOT NULL)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS move_codes (code_hash TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS move_codes_member ON move_codes(member_id)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS vaults (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, data TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS vaults_updated ON vaults(updated_at)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS vault_codes (code_hash TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS vault_codes_vault ON vault_codes(vault_id)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS rate_ts ON rate(ts)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS plans (member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, family_id TEXT NOT NULL, day TEXT NOT NULL, blocks TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (member_id, day))'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS plans_family_day ON plans(family_id, day)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS item_notes (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, kid_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, day TEXT NOT NULL, k TEXT NOT NULL, author_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, text TEXT NOT NULL, created_at INTEGER NOT NULL)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS item_notes_kid_day ON item_notes(kid_id, day)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS item_reacts (kid_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, family_id TEXT NOT NULL, day TEXT NOT NULL, k TEXT NOT NULL, author_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, e TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (kid_id, day, k, author_id))'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS item_photos (kid_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, family_id TEXT NOT NULL, day TEXT NOT NULL, k TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (kid_id, day, k))'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS screen_asks (kid_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, family_id TEXT NOT NULL, day TEXT NOT NULL, a TEXT NOT NULL, st INTEGER NOT NULL, len INTEGER NOT NULL, status TEXT NOT NULL DEFAULT \'wait\', by_id TEXT, created_at INTEGER NOT NULL, answered_at INTEGER, PRIMARY KEY (kid_id, day))'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS plan_ok (member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, family_id TEXT NOT NULL, day TEXT NOT NULL, sig TEXT NOT NULL, kid_at INTEGER NOT NULL DEFAULT 0, parent_id TEXT, parent_at INTEGER NOT NULL DEFAULT 0, what TEXT, ask TEXT, ask_by TEXT, ask_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (member_id, day))'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, kid_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, parent_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, day TEXT NOT NULL, text TEXT NOT NULL, reply TEXT, reply_at INTEGER, kid_seen INTEGER NOT NULL DEFAULT 0, parent_seen INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (kid_id, parent_id, day))'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS notes_kid_day ON notes(kid_id, day)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS notes_parent ON notes(parent_id, parent_seen)')
    ]).catch((e) => { tablesReady = null; throw e; });
  }
  return tablesReady;
}
// Family Rhythm tables (the shared day on the Plan tab and the weekly review in the Nest), also created on first use.
let rhythmReady = null;
function ensureRhythmTables(env) {
  if (!rhythmReady) {
    rhythmReady = env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, day TEXT NOT NULL, title TEXT NOT NULL, tm TEXT NOT NULL DEFAULT '', est INTEGER NOT NULL DEFAULT 30, actual INTEGER NOT NULL DEFAULT 0, priority TEXT NOT NULL DEFAULT 'must', kind TEXT NOT NULL DEFAULT 'plan', pinned INTEGER NOT NULL DEFAULT 0, goal_id TEXT, done INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS tasks_family_day ON tasks(family_id, day)'),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS meals (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, day TEXT NOT NULL, slot TEXT NOT NULL, title TEXT NOT NULL, chosen INTEGER NOT NULL DEFAULT 0, votes TEXT NOT NULL DEFAULT '[]', created_by TEXT NOT NULL, created_at INTEGER NOT NULL)"),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS meals_family_day ON meals(family_id, day)'),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS credits (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, kid_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, day TEXT NOT NULL, item TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL, points INTEGER NOT NULL, by_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS credits_family_day ON credits(family_id, day)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS credits_kid_day ON credits(kid_id, day)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, week TEXT NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS goals_family_week ON goals(family_id, week)'),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS reflections (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, author_id TEXT NOT NULL, week TEXT NOT NULL, win TEXT NOT NULL DEFAULT '', adjust TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (member_id, author_id, week))"),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS reflections_family_week ON reflections(family_id, week)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS board (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, text TEXT NOT NULL, created_at INTEGER NOT NULL)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS board_family ON board(family_id, created_at)'),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS calendar (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, day TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'other', important INTEGER NOT NULL DEFAULT 0, tm TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS calendar_family_day ON calendar(family_id, day)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS family_settings (family_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL)'),
      // Meal chat: the family's conversation about one day's breakfast (or dinner). kind: pick (a kid's choice), idea (a parent's suggestion), msg.
      env.DB.prepare("CREATE TABLE IF NOT EXISTS meal_chat (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, day TEXT NOT NULL, slot TEXT NOT NULL, author_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, kind TEXT NOT NULL DEFAULT 'msg', text TEXT NOT NULL, created_at INTEGER NOT NULL)"),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS meal_chat_family_day ON meal_chat(family_id, day)')
    ]).catch((e) => { rhythmReady = null; throw e; });
  }
  return rhythmReady;
}
const CREDIT_ITEMS = ['breakfast', 'dinner', 'sleep', 'plan', ''];
// The family's credit rules for the afternoon plan: credits per finished passion activity, and screen time's cost per so many minutes.
const RATE_MINS = [10, 15, 20, 30, 60];
const ratesArg = (b) => ({ earn: intIn(b.earn, 0, 100, 10), cost: intIn(b.cost, 0, 100, 10), min: RATE_MINS.includes(Number(b.min)) ? Number(b.min) : 20 });
const TASK_KINDS = ['plan', 'family', 'activity'];
const TM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const intIn = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
const isMonday = (day) => new Date(day + 'T12:00:00Z').getUTCDay() === 1;
// The week a goal or reflection belongs to: its Monday.
function weekArg(v) {
  const w = dayArg(v);
  if (!isMonday(w)) throw new HttpError(400, 'bad_week', 'A week starts on a Monday');
  return w;
}
// An active member of the caller's family (anyone, not just kids).
async function memberIn(env, me, id) {
  const m = await env.DB.prepare("SELECT id, nickname, role FROM members WHERE id = ? AND family_id = ? AND status = 'active'").bind(String(id || ''), me.family_id).first();
  if (!m) throw new HttpError(404, 'no_member', 'That person isn’t in your family anymore.');
  return m;
}
// The kid a goal or reflection is about: kids only for themselves, parents for any kid.
async function goalKid(env, me, kidId) {
  if (me.role === 'kid') {
    if (kidId && kidId !== me.id) throw new HttpError(403, 'not_yours', 'You can only set your own goals.');
    return me;
  }
  return kidFor(env, me, kidId);
}
function backupText(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'bad_backup', 'Bad backup');
  const text = JSON.stringify(data);
  if (text.length > MAX_BACKUP) throw new HttpError(413, 'too_big', 'This backup is too big to save.');
  return text;
}
async function vaultAuth(env, request) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get('authorization') || '');
  const v = m && await env.DB.prepare('SELECT id FROM vaults WHERE token_hash = ?').bind(await sha256hex(m[1])).first();
  if (!v) throw new HttpError(401, 'no_vault', 'This backup was moved to another phone or has expired.');
  return v;
}
// Trim, collapse whitespace, drop control characters; reject empty or too long.
function clean(v, max, label) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) throw new HttpError(400, 'missing', `${label} is required`);
  if (s.length > max) throw new HttpError(400, 'too_long', `${label} must be ${max} characters or fewer`);
  return s;
}
function dayLabel(day) {
  const d = new Date(day + 'T12:00:00Z');
  return `${DOW[d.getUTCDay()]}, ${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
function listText(items) {
  if (items.length <= 2) return items.join(' and ');
  return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
}

async function limit(env, key, max, windowSec) {
  const t = now();
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM rate WHERE key = ? AND ts > ?').bind(key, t - windowSec * 1000).first();
  if (row.n >= max) throw new HttpError(429, 'slow_down', 'Too many tries. Wait a little and try again.');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO rate (key, ts) VALUES (?, ?)').bind(key, t),
    env.DB.prepare('DELETE FROM rate WHERE ts < ?').bind(t - 86400000)
  ]);
}
// A day's after-school plan: half-hour blocks {s: start slot 0-13, n: length, a: activity id, t: own name for "other", d: done}.
// Screen time is planned in 20-minute steps: such a block keeps the half hours it touches in s and n, and its exact time
// in o (minutes into slot s it starts: 10 or 20) and m (its length in minutes).
const blockStart = (b) => b.s * 30 + (b.m ? b.o || 0 : 0);
// Each block has a key k (its notes, cheers and photo hang on it). The phone makes one for a new activity; a block
// without one gets s<start><activity>, and a repeated key in a day gets a number. The app works this out the same way.
const KEY_RE = /^[a-z0-9]{2,16}$/;
function pickKey(k0, st, a, keys) {
  const base = `s${st}${a}`.slice(0, 16);
  let k = typeof k0 === 'string' && KEY_RE.test(k0) && !keys.has(k0) ? k0 : base;
  for (let i = 2; keys.has(k); i++) k = base.slice(0, 13) + i;
  keys.add(k);
  return k;
}
function withKeys(blocks) {
  const keys = new Set();
  return (Array.isArray(blocks) ? blocks : []).filter((b) => b && typeof b === 'object').map((b) => ({ ...b, k: pickKey(b.k, blockStart(b), String(b.a || ''), keys) }));
}
function cleanBlocks(v) {
  if (!Array.isArray(v) || v.length > 42) throw new HttpError(400, 'bad_plan', 'Bad plan');
  const used = Array(42).fill(false), out = [], keys = new Set();
  for (const b of v) {
    let s = Math.floor(Number(b && b.s)), n = Math.floor(Number(b && b.n));
    const a = String((b && b.a) || '');
    if (!(s >= 0 && n >= 1 && s + n <= 14) || !ACT_RE.test(a)) throw new HttpError(400, 'bad_plan', 'Bad plan');
    const m = Math.floor(Number(b.m)), o = Math.floor(Number(b.o)) || 0;
    let st = s * 30, len = n * 30;
    if (b.m != null && m >= 10 && m % 10 === 0 && [0, 10, 20].includes(o) && s * 30 + o + m <= 420) { st = s * 30 + o; len = m; s = Math.floor(st / 30); n = Math.ceil((st + len) / 30) - s; }
    for (let j = st / 10; j < (st + len) / 10; j++) { if (used[j]) throw new HttpError(400, 'bad_plan', 'Activities overlap'); used[j] = true; }
    const exact = st % 30 || len % 30;   // not a whole number of half hours
    const x = { s, n, ...(exact && st % 30 ? { o: st % 30 } : {}), ...(exact ? { m: len } : {}), a, d: b.d ? 1 : 0 };
    if (a === 'other') x.t = clean(b.t, 24, 'Activity name');
    if (a === 'passion' && b.t) x.t = clean(b.t, 24, 'Passion project');   // the kid's own project name
    if (typeof b.w === 'string' && UUID_RE.test(b.w)) x.w = b.w;   // added by a parent
    if (typeof b.y === 'string' && UUID_RE.test(b.y)) x.y = b.y;   // screen time the kid asked for, and this parent said yes to
    x.k = pickKey(b.k, st, a, keys);
    out.push(x);
  }
  return out.sort((p, q) => blockStart(p) - blockStart(q));
}
// The plan handshake: a kid sends a day's plan to their parents, a parent says yes or suggests a change, and once
// both have said yes the plan is set. sig is the plan they agree on (times and activities, not the check-offs),
// so checking things off keeps the agreement and any other change opens it again.
const planSig = (blocks) => blocks.map((b) => [blockStart(b), b.m || b.n * 30, b.a, b.t || ''].join(':')).sort().join('|');
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayName = (day) => WEEKDAY[new Date(day + 'T12:00:00Z').getUTCDay()];
const softText = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const dealOut = (r) => r ? { day: r.day, sig: r.sig, kidAt: r.kid_at || 0, parentId: r.parent_id || '', parentAt: r.parent_at || 0, what: r.what || '', ask: r.ask || '', askBy: r.ask_by || '', askAt: r.ask_at || 0 } : null;
const dealRow = (env, kidId, day) => env.DB.prepare('SELECT * FROM plan_ok WHERE member_id = ? AND day = ?').bind(kidId, day).first();
function dealPut(env, kidId, familyId, day, d) {
  return env.DB.prepare('INSERT INTO plan_ok (member_id, family_id, day, sig, kid_at, parent_id, parent_at, what, ask, ask_by, ask_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (member_id, day) DO UPDATE SET sig = excluded.sig, kid_at = excluded.kid_at, parent_id = excluded.parent_id, parent_at = excluded.parent_at, what = excluded.what, ask = excluded.ask, ask_by = excluded.ask_by, ask_at = excluded.ask_at, updated_at = excluded.updated_at')
    .bind(kidId, familyId, day, d.sig, d.kid_at || 0, d.parent_id || null, d.parent_at || 0, d.what || null, d.ask || null, d.ask_by || null, d.ask_at || null, now());
}
// Screen time requests: once a kid has sent their plan, extra screen time is asked for (one request per kid per day)
// and a parent says yes, which puts it on the plan, or not today. st and len are minutes after 3:00 PM.
const SCREEN_NAME = { gaming: 'Gaming', tv: 'Streaming' };
const durText = (m) => { const h = Math.floor(m / 60), r = m % 60; return !h ? `${r} min` : r ? `${h} hr ${r} min` : `${h} hr`; };
const clockOf = (m) => { const t = 900 + m; return `${Math.floor(t / 60) - 12}:${String(t % 60).padStart(2, '0')}`; };
const askOut = (r) => r ? { day: r.day, a: r.a, st: r.st, len: r.len, status: r.status, by: r.by_id || '', at: r.created_at || 0, answeredAt: r.answered_at || 0 } : null;
function slotFree(blocks, st, len) {
  return blocks.every((b) => { const b0 = blockStart(b), b1 = b0 + (b.m || b.n * 30); return b1 <= st || b0 >= st + len; });
}
async function planBlocks(env, kidId, day) {
  const row = await env.DB.prepare('SELECT blocks FROM plans WHERE member_id = ? AND day = ?').bind(kidId, day).first();
  try { return row ? withKeys(JSON.parse(row.blocks)) : []; } catch (e) { return []; }
}
const ACT_NAME = { passion: 'Passion project', study: 'Homework', reading: 'Reading', music: 'Music', drawing: 'Drawing', chores: 'Chores', tennis: 'Tennis', swimming: 'Swimming', football: 'Football', soccer: 'Soccer', basketball: 'Basketball', baseball: 'Baseball', running: 'Running', biking: 'Biking', outdoor: 'Play outside', friends: 'Friends', snack: 'Snack', dinner: 'Family dinner', shower: 'Shower', rest: 'Rest', bedtime: 'Bedtime', other: 'Something else', gaming: 'Gaming', tv: 'Streaming' };
const itemName = (b) => ((b.a === 'other' || b.a === 'passion') && b.t) || ACT_NAME[b.a] || 'an activity';
const CHEERS = ['❤️', '👏', '🔥', '💪'];
const PHOTO_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
// The kid and the plan item a thread request is about (kids: their own; parents: a kid in the family).
async function itemFor(env, me, body) {
  if (me.role !== 'kid' && me.role !== 'parent') throw new HttpError(403, 'not_allowed', 'Only kids and parents talk about plans.');
  const kid = await kidFor(env, me, me.role === 'kid' ? body.member || me.id : body.member), day = dayArg(body.day), k = String(body.k || '');
  const item = KEY_RE.test(k) && (await planBlocks(env, kid.id, day)).find((b) => b.k === k);
  if (!item) throw new HttpError(404, 'no_item', 'That activity isn’t on the plan anymore.');
  return { kid, day, k, item, url: '/?tab=plan' };
}
function dayArg(v) {
  const day = String(v || '');
  if (!DAY_RE.test(day) || isNaN(new Date(day + 'T12:00:00Z'))) throw new HttpError(400, 'bad_day', 'Bad date');
  return day;
}
function rangeArgs(url) {
  const start = dayArg(url.searchParams.get('start')), end = dayArg(url.searchParams.get('end'));
  if (end < start || (new Date(end + 'T12:00:00Z') - new Date(start + 'T12:00:00Z')) > 62 * 86400000) throw new HttpError(400, 'bad_range', 'Bad date range');
  return { start, end };
}
const oldDay = () => new Date(now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
// The kid a request is about: yourself if you're a kid, or (for parents) an active kid in your family.
async function kidFor(env, me, kidId) {
  if (me.role === 'kid') {
    if (kidId && kidId !== me.id) throw new HttpError(403, 'not_yours', 'You can only see your own plan.');
    return me;
  }
  const kid = await env.DB.prepare("SELECT id, nickname FROM members WHERE id = ? AND family_id = ? AND role = 'kid' AND status = 'active'").bind(String(kidId || ''), me.family_id).first();
  if (!kid) throw new HttpError(404, 'no_kid', 'That kid isn’t in your family anymore.');
  return kid;
}
async function notifyMember(env, memberId, payload, waitUntil) {
  if (!env.VAPID_PRIVATE_JWK) return;
  const { results } = await env.DB.prepare('SELECT * FROM push_subs WHERE member_id = ?').bind(memberId).all();
  if (results.length) waitUntil(Promise.all(results.map((s) => deliver(env, s, payload))));
}
const ipOf = (request) => request.headers.get('cf-connecting-ip') || 'local';

async function auth(env, request, { active = true, parent = false } = {}) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get('authorization') || '');
  if (!m) throw new HttpError(401, 'no_session', 'This device is not in a family yet.');
  const me = await env.DB.prepare(
    'SELECT m.*, f.name AS family_name, f.code AS family_code FROM members m JOIN families f ON f.id = m.family_id WHERE m.token_hash = ?'
  ).bind(await sha256hex(m[1])).first();
  if (!me) throw new HttpError(401, 'no_session', 'This device is no longer in a family.');
  if (active && me.status !== 'active') throw new HttpError(403, 'pending', 'Waiting for a parent to approve you.');
  if (parent && me.role !== 'parent') throw new HttpError(403, 'parents_only', 'Only parents can do that.');
  return me;
}

function addEvent(env, me, kind, data, day = null) {
  return env.DB.prepare('INSERT INTO events (family_id, member_id, kind, day, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(me.family_id, me.id, kind, day, JSON.stringify({ who: me.nickname, role: me.role, ...data }), now());
}

// Push to every active parent in the family except the person who acted.
async function notifyParents(env, me, payload, waitUntil) {
  if (!env.VAPID_PRIVATE_JWK) return;
  const { results } = await env.DB.prepare(
    "SELECT s.* FROM push_subs s JOIN members m ON m.id = s.member_id WHERE m.family_id = ? AND m.role = 'parent' AND m.status = 'active' AND m.id <> ?"
  ).bind(me.family_id, me.id).all();
  if (results.length) waitUntil(Promise.all(results.map((s) => deliver(env, s, payload))));
}
// Push to every active member of the family (kids and parents) except the person who acted.
async function notifyFamily(env, me, payload, waitUntil) {
  if (!env.VAPID_PRIVATE_JWK) return;
  const { results } = await env.DB.prepare(
    "SELECT s.* FROM push_subs s JOIN members m ON m.id = s.member_id WHERE m.family_id = ? AND m.status = 'active' AND m.id <> ?"
  ).bind(me.family_id, me.id).all();
  if (results.length) waitUntil(Promise.all(results.map((s) => deliver(env, s, payload))));
}
async function deliver(env, sub, payload) {
  try {
    const r = await sendPush(env, sub, payload);
    if (r.status === 404 || r.status === 410) {
      await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run();
    } else if (!r.ok) {
      console.error('push failed', r.status, await r.text());
    }
    return r.status;
  } catch (e) {
    console.error('push error', e);
    return 0;
  }
}

async function state(env, me) {
  const active = me.status === 'active';
  let members = [];
  let unread = 0;
  let pushOn = false;
  let notes = { notesNew: 0, notesDay: null, notesKid: null };
  if (active) {
    const q = me.role === 'parent'
      ? 'SELECT id, nickname, role, status FROM members WHERE family_id = ? ORDER BY status, created_at'
      : "SELECT id, nickname, role, status FROM members WHERE family_id = ? AND status = 'active' ORDER BY created_at";
    members = (await env.DB.prepare(q).bind(me.family_id).all()).results;
    unread = (await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE family_id = ? AND id > ? AND (member_id IS NULL OR member_id <> ?)')
      .bind(me.family_id, me.last_seen_event, me.id).first()).n;
    pushOn = !!(await env.DB.prepare('SELECT 1 AS x FROM push_subs WHERE member_id = ? LIMIT 1').bind(me.id).first());
    // New notes from home (kids) or new replies to your notes (parents), with the newest one's day to jump to.
    await ensureBackupTables(env);
    const nq = me.role === 'kid'
      ? 'SELECT COUNT(*) AS n, MAX(day) AS day, NULL AS kid FROM notes WHERE kid_id = ? AND kid_seen = 0'
      : 'SELECT COUNT(*) AS n, MAX(day) AS day, (SELECT kid_id FROM notes WHERE parent_id = ?1 AND parent_seen = 0 ORDER BY reply_at DESC LIMIT 1) AS kid FROM notes WHERE parent_id = ?1 AND parent_seen = 0';
    const nr = await env.DB.prepare(nq).bind(me.id).first();
    notes = { notesNew: nr.n, notesDay: nr.n ? nr.day : null, notesKid: nr.n ? nr.kid : null };
  }
  return {
    me: { id: me.id, nickname: me.nickname, role: me.role, status: me.status },
    family: { name: me.family_name, code: active ? me.family_code : null },
    members, unread, pushOn, ...notes,
    vapidKey: env.VAPID_PUBLIC_KEY || null
  };
}

async function reload(env, memberId) {
  return env.DB.prepare('SELECT m.*, f.name AS family_name, f.code AS family_code FROM members m JOIN families f ON f.id = m.family_id WHERE m.id = ?')
    .bind(memberId).first();
}

const ROUTES = {
  'GET health': async () => json({ ok: true, family: true }),

  'POST family/create': async ({ env, body, request }) => {
    await limit(env, 'create:' + ipOf(request), 5, 3600);
    const name = clean(body.familyName, 40, 'Family name');
    const nickname = clean(body.nickname, 24, 'Your name');
    let code = null;
    for (let i = 0; i < 6 && !code; i++) {
      const c = randomCode();
      if (!(await env.DB.prepare('SELECT 1 AS x FROM families WHERE code = ?').bind(c).first())) code = c;
    }
    if (!code) throw new HttpError(503, 'busy', 'Please try again.');
    const fam = uid(), mid = uid(), token = randomToken();
    const me = { id: mid, family_id: fam, nickname, role: 'parent' };
    await env.DB.batch([
      env.DB.prepare('INSERT INTO families (id, code, name, created_at) VALUES (?, ?, ?, ?)').bind(fam, code, name, now()),
      env.DB.prepare("INSERT INTO members (id, family_id, nickname, role, status, token_hash, created_at) VALUES (?, ?, ?, 'parent', 'active', ?, ?)")
        .bind(mid, fam, nickname, await sha256hex(token), now()),
      addEvent(env, me, 'created', { family: name })
    ]);
    return json({ token, ...(await state(env, await reload(env, mid))) });
  },

  'POST family/join': async ({ env, body, request, waitUntil }) => {
    await limit(env, 'join:' + ipOf(request), 15, 3600);
    const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) throw new HttpError(400, 'bad_code', 'Family codes have 6 letters and numbers.');
    const nickname = clean(body.nickname, 24, 'Your name');
    const role = body.role === 'parent' ? 'parent' : 'kid';
    const fam = await env.DB.prepare('SELECT * FROM families WHERE code = ?').bind(code).first();
    if (!fam) throw new HttpError(404, 'bad_code', 'No family has that code. Check it with a parent.');
    const counts = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(status = 'pending') AS p FROM members WHERE family_id = ?").bind(fam.id).first();
    if (counts.n >= MAX_MEMBERS) throw new HttpError(409, 'full', 'This family is full.');
    if ((counts.p || 0) >= MAX_PENDING) throw new HttpError(409, 'too_many_waiting', 'Too many people are waiting. Ask a parent to approve or decline them first.');
    const mid = uid(), token = randomToken();
    const me = { id: mid, family_id: fam.id, nickname, role };
    await env.DB.batch([
      env.DB.prepare("INSERT INTO members (id, family_id, nickname, role, status, token_hash, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
        .bind(mid, fam.id, nickname, role, await sha256hex(token), now()),
      addEvent(env, me, 'join_request', {})
    ]);
    await notifyParents(env, me, {
      title: `Hearthbeat · ${fam.name}`,
      body: `${nickname} wants to join as a ${role}. Tap to approve.`,
      tag: 'join-' + mid, url: '/?tab=family'
    }, waitUntil);
    return json({ token, ...(await state(env, await reload(env, mid))) });
  },

  'GET family/me': async ({ env, request }) => json(await state(env, await auth(env, request, { active: false }))),

  'POST family/approve': async ({ env, request, body }) => {
    const me = await auth(env, request, { parent: true });
    const who = await env.DB.prepare("SELECT * FROM members WHERE id = ? AND family_id = ? AND status = 'pending'").bind(String(body.memberId || ''), me.family_id).first();
    if (!who) throw new HttpError(404, 'gone', 'That request is no longer waiting.');
    if (body.approve) {
      await env.DB.batch([
        env.DB.prepare("UPDATE members SET status = 'active' WHERE id = ?").bind(who.id),
        addEvent(env, me, 'approved', { member: who.nickname, memberRole: who.role })
      ]);
    } else {
      await env.DB.prepare('DELETE FROM members WHERE id = ?').bind(who.id).run();
    }
    return json(await state(env, me));
  },

  'POST family/remove': async ({ env, request, body }) => {
    const me = await auth(env, request, { parent: true });
    const id = String(body.memberId || '');
    if (id === me.id) throw new HttpError(400, 'self', 'Use “Leave family” to remove yourself.');
    const who = await env.DB.prepare('SELECT * FROM members WHERE id = ? AND family_id = ?').bind(id, me.family_id).first();
    if (!who) throw new HttpError(404, 'gone', 'That person is not in the family.');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM members WHERE id = ?').bind(id),
      addEvent(env, me, 'removed', { member: who.nickname })
    ]);
    return json(await state(env, me));
  },

  // Leave (or cancel a pending request). The last parent leaving deletes the whole family.
  'POST family/leave': async ({ env, request }) => {
    const me = await auth(env, request, { active: false });
    if (me.status === 'active' && me.role === 'parent') {
      const others = await env.DB.prepare("SELECT COUNT(*) AS n FROM members WHERE family_id = ? AND role = 'parent' AND status = 'active' AND id <> ?").bind(me.family_id, me.id).first();
      if (others.n === 0) {
        await ensureRhythmTables(env);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM events WHERE family_id = ?').bind(me.family_id),
          // Meals aren't tied to a member, so they go with the family here (the other family tables follow their members).
          env.DB.prepare('DELETE FROM meals WHERE family_id = ?').bind(me.family_id),
          env.DB.prepare('DELETE FROM families WHERE id = ?').bind(me.family_id)
        ]);
        return json({ ok: true, deletedFamily: true });
      }
    }
    const stmts = [env.DB.prepare('DELETE FROM members WHERE id = ?').bind(me.id)];
    if (me.status === 'active') stmts.push(addEvent(env, { ...me, id: null }, 'left', { who: me.nickname, role: me.role }));
    await env.DB.batch(stmts);
    return json({ ok: true });
  },

  'GET family/events': async ({ env, request }) => {
    const me = await auth(env, request);
    const { results } = await env.DB.prepare('SELECT id, member_id, kind, day, data, created_at FROM events WHERE family_id = ? ORDER BY id DESC LIMIT 40').bind(me.family_id).all();
    return json({
      lastSeen: me.last_seen_event,
      events: results.map((e) => ({ id: e.id, mine: e.member_id === me.id, kind: e.kind, day: e.day, at: e.created_at, ...JSON.parse(e.data) }))
    });
  },

  'POST family/seen': async ({ env, request, body }) => {
    const me = await auth(env, request);
    const id = Math.max(0, Math.floor(Number(body.lastId) || 0));
    await env.DB.prepare('UPDATE members SET last_seen_event = MAX(last_seen_event, ?) WHERE id = ?').bind(id, me.id).run();
    return json({ ok: true });
  },

  // Save one day's add-on picks for this member; tells parents when a kid changes them.
  'PUT addons': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    const day = String(body.day || '');
    if (!DAY_RE.test(day)) throw new HttpError(400, 'bad_day', 'Bad date');
    if (!Array.isArray(body.items) || body.items.length > 15) throw new HttpError(400, 'bad_items', 'Up to 15 add-ons per day');
    const items = [...new Set(body.items.map((x) => clean(x, 80, 'Add-on')))];
    const row = await env.DB.prepare('SELECT items FROM addons WHERE member_id = ? AND day = ?').bind(me.id, day).first();
    const prev = row ? JSON.parse(row.items) : [];
    const added = items.filter((x) => !prev.includes(x));
    const removed = prev.filter((x) => !items.includes(x));
    if (!added.length && !removed.length) return json({ ok: true, changed: false });
    await env.DB.batch([
      items.length
        ? env.DB.prepare('INSERT INTO addons (member_id, family_id, day, items, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (member_id, day) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at')
          .bind(me.id, me.family_id, day, JSON.stringify(items), now())
        : env.DB.prepare('DELETE FROM addons WHERE member_id = ? AND day = ?').bind(me.id, day),
      addEvent(env, me, 'addons', { added, removed }, day),
      env.DB.prepare('DELETE FROM events WHERE family_id = ? AND created_at < ?').bind(me.family_id, now() - 60 * 86400000)
    ]);
    if (me.role === 'kid') {
      const parts = [];
      if (added.length) parts.push(`added ${listText(added)}`);
      if (removed.length) parts.push(`removed ${listText(removed)}`);
      await notifyParents(env, me, {
        title: `${me.nickname}'s lunch plan · ${dayLabel(day)}`,
        body: `${me.nickname} ${parts.join(' and ')}.`.slice(0, 240),
        tag: `addons-${me.id}-${day}`, url: '/?tab=family'
      }, waitUntil);
    }
    return json({ ok: true, changed: true });
  },

  // One-time upload of picks made before joining: shown in plans, no alert.
  'POST addons/sync': async ({ env, request, body }) => {
    const me = await auth(env, request);
    const days = body.days && typeof body.days === 'object' ? Object.entries(body.days).slice(0, 60) : [];
    const stmts = [];
    for (const [day, list] of days) {
      if (!DAY_RE.test(day) || !Array.isArray(list)) continue;
      const items = [...new Set(list.slice(0, 15).map((x) => clean(x, 80, 'Add-on')))];
      if (!items.length) continue;
      stmts.push(env.DB.prepare('INSERT INTO addons (member_id, family_id, day, items, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (member_id, day) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at')
        .bind(me.id, me.family_id, day, JSON.stringify(items), now()));
    }
    if (stmts.length) {
      stmts.push(addEvent(env, me, 'synced', { days: stmts.length }));
      await env.DB.batch(stmts);
    }
    return json({ ok: true, days: stmts.length ? stmts.length - 1 : 0 });
  },

  'GET addons': async ({ env, request, url }) => {
    const me = await auth(env, request);
    const start = url.searchParams.get('start') || '', end = url.searchParams.get('end') || '';
    if (!DAY_RE.test(start) || !DAY_RE.test(end) || end < start) throw new HttpError(400, 'bad_range', 'Bad dates');
    const { results } = await env.DB.prepare(
      "SELECT a.member_id, m.nickname, m.role, a.day, a.items FROM addons a JOIN members m ON m.id = a.member_id WHERE a.family_id = ? AND m.status = 'active' AND a.day BETWEEN ? AND ? ORDER BY m.created_at, a.day"
    ).bind(me.family_id, start, end).all();
    return json({ plans: results.map((r) => ({ memberId: r.member_id, nickname: r.nickname, role: r.role, day: r.day, items: JSON.parse(r.items), mine: r.member_id === me.id })) });
  },

  // Backup of this member's own saved app data (ideas, badges, game points…), replaced on every save.
  'PUT backup': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    const text = backupText(body.data);
    await limit(env, 'backup:' + me.id, 120, 600);
    const t = now();
    await env.DB.prepare('INSERT INTO backups (member_id, family_id, data, size, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET data = excluded.data, size = excluded.size, updated_at = excluded.updated_at')
      .bind(me.id, me.family_id, text, text.length, t).run();
    return json({ ok: true, updatedAt: t });
  },

  // A one-time code that moves a member to another phone. Members make one for themselves;
  // parents can make one for anyone in the family (for a lost or new phone).
  'POST move/create': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    await limit(env, 'move:' + me.id, 10, 3600);
    let target = me;
    const want = String(body.memberId || '');
    if (want && want !== me.id) {
      if (me.role !== 'parent') throw new HttpError(403, 'parents_only', 'Only parents can make a code for someone else.');
      target = await env.DB.prepare("SELECT * FROM members WHERE id = ? AND family_id = ? AND status = 'active'").bind(want, me.family_id).first();
      if (!target) throw new HttpError(404, 'gone', 'That person is not in the family.');
    }
    const code = randomCode(8), expiresAt = now() + MOVE_TTL;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM move_codes WHERE member_id = ? OR expires_at < ?').bind(target.id, now()),
      env.DB.prepare('INSERT INTO move_codes (code_hash, member_id, created_by, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256hex(code), target.id, me.id, expiresAt)
    ]);
    return json({ code: code.slice(0, 4) + '-' + code.slice(4), expiresAt, nickname: target.nickname, self: target.id === me.id });
  },

  // Use a move code on the new phone: this phone becomes the member, the old phone is signed out.
  'POST move/redeem': async ({ env, request, body }) => {
    await limit(env, 'redeem:' + ipOf(request), 30, 3600);
    await ensureBackupTables(env);
    const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 8) throw new HttpError(400, 'bad_code', 'Move codes have 8 letters and numbers.');
    const hash = await sha256hex(code);
    const row = await env.DB.prepare('SELECT * FROM move_codes WHERE code_hash = ?').bind(hash).first();
    if (!row) {
      // A personal backup's code: this phone takes over the backup; the old phone starts a new one.
      const vc = await env.DB.prepare('SELECT * FROM vault_codes WHERE code_hash = ?').bind(hash).first();
      if (!vc || vc.expires_at < now()) throw new HttpError(404, 'bad_code', 'That code didn’t work. Codes work once, for 15 minutes. Ask for a new one.');
      const token = randomToken();
      await env.DB.batch([
        env.DB.prepare('UPDATE vaults SET token_hash = ? WHERE id = ?').bind(await sha256hex(token), vc.vault_id),
        env.DB.prepare('DELETE FROM vault_codes WHERE vault_id = ?').bind(vc.vault_id)
      ]);
      const v = await env.DB.prepare('SELECT data, updated_at FROM vaults WHERE id = ?').bind(vc.vault_id).first();
      if (!v) throw new HttpError(404, 'bad_code', 'That code didn’t work. Ask for a new one.');
      return json({ vault: true, token, backup: { data: JSON.parse(v.data), updatedAt: v.updated_at } });
    }
    if (row.expires_at < now()) throw new HttpError(404, 'bad_code', 'That code didn’t work. Codes work once, for 15 minutes. Ask for a new one.');
    const who = await reload(env, row.member_id);
    if (!who || who.status !== 'active') throw new HttpError(404, 'bad_code', 'That code didn’t work. Ask for a new one.');
    const token = randomToken();
    await env.DB.batch([
      env.DB.prepare('UPDATE members SET token_hash = ? WHERE id = ?').bind(await sha256hex(token), who.id),
      env.DB.prepare('DELETE FROM move_codes WHERE member_id = ?').bind(who.id),
      env.DB.prepare('DELETE FROM push_subs WHERE member_id = ?').bind(who.id),
      addEvent(env, who, 'moved', {})
    ]);
    const b = await env.DB.prepare('SELECT data, updated_at FROM backups WHERE member_id = ?').bind(who.id).first();
    return json({
      token, ...(await state(env, await reload(env, who.id))),
      backup: b ? { data: JSON.parse(b.data), updatedAt: b.updated_at } : null
    });
  },

  // ── Personal backups, for phones that aren't in a family. No name or account: just a random key. ──
  'POST vault': async ({ env, request, body }) => {
    await ensureBackupTables(env);
    const text = backupText(body.data);
    await limit(env, 'vault:' + ipOf(request), 600, 3600);
    const id = uid(), token = randomToken(), t = now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO vaults (id, token_hash, data, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, await sha256hex(token), text, text.length, t, t),
      env.DB.prepare('DELETE FROM vaults WHERE updated_at < ?').bind(t - VAULT_IDLE)
    ]);
    return json({ token, updatedAt: t });
  },

  'PUT vault': async ({ env, request, body }) => {
    await ensureBackupTables(env);
    const v = await vaultAuth(env, request);
    const text = backupText(body.data);
    await limit(env, 'vbackup:' + v.id, 120, 600);
    const t = now();
    await env.DB.prepare('UPDATE vaults SET data = ?, size = ?, updated_at = ? WHERE id = ?').bind(text, text.length, t, v.id).run();
    return json({ ok: true, updatedAt: t });
  },

  'POST vault/move': async ({ env, request }) => {
    await ensureBackupTables(env);
    const v = await vaultAuth(env, request);
    await limit(env, 'vmove:' + v.id, 10, 3600);
    const code = randomCode(8), expiresAt = now() + MOVE_TTL;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM vault_codes WHERE vault_id = ? OR expires_at < ?').bind(v.id, now()),
      env.DB.prepare('INSERT INTO vault_codes (code_hash, vault_id, expires_at) VALUES (?, ?, ?)').bind(await sha256hex(code), v.id, expiresAt)
    ]);
    return json({ code: code.slice(0, 4) + '-' + code.slice(4), expiresAt, self: true, vault: true });
  },

  // Used when the phone joins a family (its family backup takes over) or moves to another backup.
  'POST vault/delete': async ({ env, request }) => {
    await ensureBackupTables(env);
    const v = await vaultAuth(env, request);
    await env.DB.prepare('DELETE FROM vaults WHERE id = ?').bind(v.id).run();
    return json({ ok: true });
  },

  'POST push/subscribe': async ({ env, request, body }) => {
    const me = await auth(env, request);
    const endpoint = String(body.endpoint || '');
    const keys = body.keys || {};
    if (!isPushEndpoint(endpoint) || endpoint.length > 1000) throw new HttpError(400, 'bad_endpoint', 'This browser’s push service is not supported.');
    const p256dh = String(keys.p256dh || ''), authKey = String(keys.auth || '');
    if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,30}$/.test(authKey)) throw new HttpError(400, 'bad_keys', 'Bad subscription');
    await env.DB.prepare('INSERT INTO push_subs (endpoint, member_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET member_id = excluded.member_id, p256dh = excluded.p256dh, auth = excluded.auth')
      .bind(endpoint, me.id, p256dh, authKey, now()).run();
    return json({ ok: true });
  },

  'POST push/unsubscribe': async ({ env, request, body }) => {
    const me = await auth(env, request, { active: false });
    await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND member_id = ?').bind(String(body.endpoint || ''), me.id).run();
    return json({ ok: true });
  },

  // ── Flight Plan: kids' after-school plans, and parents' notes of encouragement ──
  'PUT plans': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    if (me.role !== 'kid' && me.role !== 'parent') throw new HttpError(403, 'not_allowed', 'Only kids and parents plan afternoons.');
    await ensureBackupTables(env);
    const kid = me.role === 'kid' ? me : await kidFor(env, me, body.member);
    await limit(env, 'plan:' + me.id, 200, 600);
    const day = dayArg(body.day), blocks = cleanBlocks(body.blocks), byParent = kid.id !== me.id;
    const ob = await planBlocks(env, kid.id, day);
    // Only the kid checks things off: a parent's change keeps the kid's own Done marks.
    const was0 = (b) => ob.find((x) => x.k === b.k && x.a === b.a) || ob.find((x) => blockStart(x) === blockStart(b) && x.a === b.a);
    if (byParent) blocks.forEach((b) => { const o = was0(b); b.d = o && o.d ? 1 : 0; });
    // Only a parent's answer to a request marks screen time as said yes to: a kid keeps the mark only where it already was.
    else blocks.forEach((b) => { if (b.y && !ob.some((x) => x && x.y === b.y && blockStart(x) === blockStart(b) && x.a === b.a)) delete b.y; });
    // The handshake. A parent's change counts as their yes and asks the kid to look; the kid's "send" is the kid's yes;
    // any other change by the kid opens the plan again. With nothing planned there's nothing to agree on.
    const sig = planSig(blocks), was = await dealRow(env, kid.id, day), t = now();
    let deal = was, tell = null;
    if (!blocks.length) deal = was && was.ask && !byParent ? { ...was, sig, kid_at: 0, parent_id: null, parent_at: 0, what: null } : null;
    else if (byParent) {
      if (sig !== planSig(ob)) {
        const what = softText(body.what, 80);
        deal = { sig, kid_at: 0, parent_id: me.id, parent_at: t, what, ask: null, ask_by: null, ask_at: null };
        tell = () => notifyMember(env, kid.id, { title: `👪 ${me.nickname} ${what || 'changed your plan'}`, body: `${dayName(day)}: take a look, then tap 🤝 Sounds good.`, tag: 'plan-' + day, url: '/?tab=plan' }, waitUntil);
      }
    } else if (body.send) {
      const keep = !!(was && was.sig === sig && was.parent_at);   // a parent already said yes to this very plan
      deal = { ...(was || {}), sig, kid_at: t, ...(keep ? {} : { parent_id: null, parent_at: 0, what: null }) };
      tell = () => notifyParents(env, me, keep
        ? { title: `🤝 ${me.nickname}’s ${dayName(day)} plan is set`, body: `${me.nickname} said yes too.`, tag: `plan-${me.id}-${day}`, url: '/?tab=plan' }
        : { title: `📨 ${me.nickname} planned ${dayName(day)}`, body: `${blocks.length} ${blocks.length === 1 ? 'activity' : 'activities'}. Say yes or suggest a change.`, tag: `plan-${me.id}-${day}`, url: '/?tab=plan' }, waitUntil);
    } else if (was && was.sig !== sig) deal = { ...was, sig, kid_at: 0, parent_id: null, parent_at: 0, what: null };
    const stmts = [
      // A parent's change keeps the row, even an empty one, so the kid's phone picks it up.
      blocks.length || byParent
        ? env.DB.prepare('INSERT INTO plans (member_id, family_id, day, blocks, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (member_id, day) DO UPDATE SET blocks = excluded.blocks, updated_at = excluded.updated_at')
          .bind(kid.id, me.family_id, day, JSON.stringify(blocks), t)
        : env.DB.prepare('DELETE FROM plans WHERE member_id = ? AND day = ?').bind(me.id, day),
      env.DB.prepare('DELETE FROM plans WHERE member_id = ? AND day < ?').bind(kid.id, oldDay()),
      env.DB.prepare('DELETE FROM plan_ok WHERE member_id = ? AND day < ?').bind(kid.id, oldDay())
    ];
    if (deal !== was) stmts.push(deal ? dealPut(env, kid.id, me.family_id, day, deal) : env.DB.prepare('DELETE FROM plan_ok WHERE member_id = ? AND day = ?').bind(kid.id, day));
    await env.DB.batch(stmts);
    if (tell) await tell();
    // A kid checking things off (around today, not screen time) tells the parents, so they can cheer.
    if (!byParent && ob.length && Math.abs(new Date(day + 'T12:00:00Z') - t) < 2 * 86400000) {
      const fin = blocks.filter((b) => b.d && !SCREEN_NAME[b.a]).filter((b) => { const o = was0(b); return o && !o.d; }).map(itemName);
      if (fin.length) await notifyParents(env, me, { title: `✅ ${me.nickname} finished ${listText(fin)}`, body: 'Tap to cheer them on: ❤️ 👏 🔥 💪', tag: `done-${me.id}-${day}`, url: '/?tab=plan' }, waitUntil);
    }
    return json({ ok: true, blocks, deal: dealOut(deal && { ...deal, day }) });
  },

  // A parent says yes to the kid's plan they're looking at (sig: the plan on their screen).
  'POST plans/ok': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request, { parent: true });
    await ensureBackupTables(env);
    await limit(env, 'planok:' + me.id, 120, 600);
    const kid = await kidFor(env, me, body.member), day = dayArg(body.day), bl = await planBlocks(env, kid.id, day);
    if (!bl.length) throw new HttpError(400, 'empty_plan', `${kid.nickname} hasn’t planned this day yet.`);
    const sig = planSig(bl);
    if (String(body.sig ?? '') !== sig) throw new HttpError(409, 'plan_changed', `${kid.nickname} just changed this plan. Have a look first.`);
    const was = await dealRow(env, kid.id, day);
    const deal = { sig, kid_at: was && was.sig === sig ? was.kid_at : 0, parent_id: me.id, parent_at: now(), what: null, ask: null, ask_by: null, ask_at: null };
    await dealPut(env, kid.id, me.family_id, day, deal).run();
    await notifyMember(env, kid.id, deal.kid_at
      ? { title: `🤝 Your ${dayName(day)} plan is set!`, body: `${me.nickname} said yes. Have a great afternoon!`, tag: 'plan-' + day, url: '/?tab=plan' }
      : { title: `✅ ${me.nickname} said yes to your ${dayName(day)} plan`, body: 'When you’re done planning, tap 🤝 Set the plan.', tag: 'plan-' + day, url: '/?tab=plan' }, waitUntil);
    return json({ ok: true, deal: dealOut({ ...deal, day }) });
  },

  // A kid asks for extra screen time on a day whose plan they've sent (or takes the request back with cancel).
  'POST plans/screen': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    if (me.role !== 'kid') throw new HttpError(403, 'kids_only', 'Only kids ask for screen time.');
    await ensureBackupTables(env);
    const day = dayArg(body.day);
    if (body.cancel) {
      await env.DB.prepare("DELETE FROM screen_asks WHERE kid_id = ? AND day = ? AND status = 'wait'").bind(me.id, day).run();
      return json({ ok: true, ask: null });
    }
    await limit(env, 'screen:' + me.id, 30, 600);
    const a = String(body.a || ''), st = Math.floor(Number(body.st)), len = Math.floor(Number(body.len));
    if (!SCREEN_NAME[a] || !(st >= 0 && st % 10 === 0 && len >= 20 && len <= 120 && len % 20 === 0 && st + len <= 420)) throw new HttpError(400, 'bad_ask', 'Bad request');
    const bl = await planBlocks(env, me.id, day), deal = await dealRow(env, me.id, day);
    if (!bl.length || !deal || !deal.kid_at || deal.sig !== planSig(bl)) throw new HttpError(400, 'not_sent', 'Send your plan to your parents first.');
    if (!slotFree(bl, st, len)) throw new HttpError(409, 'slot_taken', 'That time is taken. Pick another start.');
    const t = now(), row = { day, a, st, len, status: 'wait', by_id: null, created_at: t, answered_at: null };
    await env.DB.batch([
      env.DB.prepare("INSERT INTO screen_asks (kid_id, family_id, day, a, st, len, status, by_id, created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, 'wait', NULL, ?, NULL) ON CONFLICT (kid_id, day) DO UPDATE SET a = excluded.a, st = excluded.st, len = excluded.len, status = 'wait', by_id = NULL, created_at = excluded.created_at, answered_at = NULL")
        .bind(me.id, me.family_id, day, a, st, len, t),
      env.DB.prepare('DELETE FROM screen_asks WHERE kid_id = ? AND day < ?').bind(me.id, oldDay())
    ]);
    await notifyParents(env, me, { title: `🙋 ${me.nickname} asks for ${durText(len)} more of ${SCREEN_NAME[a]}`, body: `${dayName(day)}, ${clockOf(st)}–${clockOf(st + len)} PM. Say yes or not today.`, tag: `screen-${me.id}-${day}`, url: '/?tab=plan' }, waitUntil);
    return json({ ok: true, ask: askOut(row) });
  },

  // A parent answers a screen time request: yes puts it on the kid's plan (the plan they agreed on stays agreed), or not today.
  'POST plans/answer': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request, { parent: true });
    await ensureBackupTables(env);
    await limit(env, 'planok:' + me.id, 120, 600);
    const kid = await kidFor(env, me, body.member), day = dayArg(body.day), yes = !!body.yes;
    const ask = await env.DB.prepare('SELECT * FROM screen_asks WHERE kid_id = ? AND day = ?').bind(kid.id, day).first();
    if (!ask || ask.status !== 'wait') throw new HttpError(409, 'answered', ask ? 'That request was already answered.' : `${kid.nickname} took that request back.`);
    const t = now(), was = await dealRow(env, kid.id, day);
    const stmts = [env.DB.prepare('UPDATE screen_asks SET status = ?, by_id = ?, answered_at = ? WHERE kid_id = ? AND day = ?').bind(yes ? 'yes' : 'no', me.id, t, kid.id, day)];
    let blocks = null, deal = was;
    if (yes) {
      const bl = await planBlocks(env, kid.id, day);
      if (!slotFree(bl, ask.st, ask.len)) throw new HttpError(409, 'slot_taken', `${kid.nickname}’s plan changed, and that time is taken now.`);
      const s0 = Math.floor(ask.st / 30);
      blocks = cleanBlocks([...bl, { s: s0, n: Math.ceil((ask.st + ask.len) / 30) - s0, o: ask.st % 30, m: ask.len, a: ask.a, d: 0, y: me.id }]);
      if (was && was.sig === planSig(bl)) deal = { ...was, sig: planSig(blocks) };
      stmts.push(env.DB.prepare('INSERT INTO plans (member_id, family_id, day, blocks, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (member_id, day) DO UPDATE SET blocks = excluded.blocks, updated_at = excluded.updated_at')
        .bind(kid.id, me.family_id, day, JSON.stringify(blocks), t));
      if (deal !== was) stmts.push(dealPut(env, kid.id, me.family_id, day, deal));
    }
    await env.DB.batch(stmts);
    const what = `${durText(ask.len)} more of ${SCREEN_NAME[ask.a] || 'screen time'}`;
    await notifyMember(env, kid.id, yes
      ? { title: `✅ ${me.nickname} said yes: ${what}`, body: `${dayName(day)}, ${clockOf(ask.st)}–${clockOf(ask.st + ask.len)} PM. It’s on your plan.`, tag: 'screen-' + day, url: '/?tab=plan' }
      : { title: `${me.nickname} said not today`, body: `No ${what} on ${dayName(day)} this time.`, tag: 'screen-' + day, url: '/?tab=plan' }, waitUntil);
    return json({ ok: true, ask: askOut({ ...ask, status: yes ? 'yes' : 'no', by_id: me.id, answered_at: t }), blocks, deal: dealOut(deal && { ...deal, day }) });
  },

  // A parent suggests a change to a kid's plan for a day: the kid changes it (or not) and sends it back.
  'POST plans/ask': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request, { parent: true });
    await ensureBackupTables(env);
    await limit(env, 'planok:' + me.id, 120, 600);
    const kid = await kidFor(env, me, body.member), day = dayArg(body.day), text = clean(body.text, 100, 'Your idea');
    const sig = planSig(await planBlocks(env, kid.id, day)), was = await dealRow(env, kid.id, day);
    if (was && was.ask === text && was.ask_by === me.id && was.sig === sig && !was.parent_at && !was.kid_at) return json({ ok: true, deal: dealOut(was) });
    const deal = { sig, kid_at: 0, parent_id: null, parent_at: 0, what: null, ask: text, ask_by: me.id, ask_at: now() };
    await dealPut(env, kid.id, me.family_id, day, deal).run();
    await notifyMember(env, kid.id, { title: `💬 ${me.nickname} has an idea for your ${dayName(day)}`, body: text, tag: 'plan-' + day, url: '/?tab=plan' }, waitUntil);
    return json({ ok: true, deal: dealOut({ ...deal, day }) });
  },

  'GET plans': async ({ env, request, url }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    const kid = await kidFor(env, me, url.searchParams.get('member') || me.id);
    const { start, end } = rangeArgs(url);
    const [{ results }, bk, dl, sa, nt, rc, ph] = await Promise.all([
      env.DB.prepare('SELECT day, blocks FROM plans WHERE member_id = ? AND day >= ? AND day <= ? ORDER BY day').bind(kid.id, start, end).all(),
      env.DB.prepare('SELECT data FROM backups WHERE member_id = ?').bind(kid.id).first(),
      env.DB.prepare('SELECT * FROM plan_ok WHERE member_id = ? AND day >= ? AND day <= ?').bind(kid.id, start, end).all(),
      env.DB.prepare('SELECT * FROM screen_asks WHERE kid_id = ? AND day >= ? AND day <= ?').bind(kid.id, start, end).all(),
      env.DB.prepare('SELECT * FROM item_notes WHERE kid_id = ? AND day >= ? AND day <= ? ORDER BY created_at').bind(kid.id, start, end).all(),
      env.DB.prepare('SELECT * FROM item_reacts WHERE kid_id = ? AND day >= ? AND day <= ? ORDER BY created_at').bind(kid.id, start, end).all(),
      env.DB.prepare('SELECT day, k, created_at FROM item_photos WHERE kid_id = ? AND day >= ? AND day <= ?').bind(kid.id, start, end).all()
    ]);
    // The kid's passion project name lives in their saved data (backed up a few seconds after each change).
    // Newer apps keep up to 4 projects in passions; passion (the first) is still sent for older apps.
    const cleanP = (v) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24) : '';
    let passion = '', passions = [];
    try {
      const d = bk ? JSON.parse(bk.data) : null;
      if (d && Array.isArray(d.passions)) passions = d.passions.map(cleanP).filter(Boolean).slice(0, 4);
      if (d) passion = cleanP(d.passion) || passions[0] || '';
      if (!passions.length && passion) passions = [passion];
    } catch (e) {}
    return json({
      plans: results.map((r) => ({ day: r.day, blocks: withKeys(JSON.parse(r.blocks)) })), deals: dl.results.map(dealOut), asks: sa.results.map(askOut),
      notes: nt.results.map((n) => ({ id: n.id, day: n.day, k: n.k, by: n.author_id, text: n.text, at: n.created_at })),
      reacts: rc.results.map((x) => ({ day: x.day, k: x.k, by: x.author_id, e: x.e })),
      photos: ph.results.map((x) => ({ day: x.day, k: x.k, at: x.created_at })), passion, passions
    });
  },

  // ── Item threads: on each plan item, short notes, one cheer per person, and (passion projects) a progress photo ──
  'POST plans/note': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    await limit(env, 'inote:' + me.id, 60, 600);
    const { kid, day, k, item, url } = await itemFor(env, me, body), text = clean(body.text, 80, 'Note');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM item_notes WHERE kid_id = ? AND day = ? AND k = ?').bind(kid.id, day, k).first();
    if (n.n >= 30) throw new HttpError(400, 'too_many', 'That activity has lots of notes already.');
    const id = uid(), t = now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO item_notes (id, family_id, kid_id, day, k, author_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, me.family_id, kid.id, day, k, me.id, text, t),
      env.DB.prepare('DELETE FROM item_notes WHERE kid_id = ? AND day < ?').bind(kid.id, oldDay())
    ]);
    const tag = `inote-${kid.id}-${day}-${k}`;
    if (me.role === 'kid') await notifyParents(env, me, { title: `💬 ${me.nickname} on ${itemName(item)}`, body: text, tag, url }, waitUntil);
    else await notifyMember(env, kid.id, { title: `💬 ${me.nickname} on your ${itemName(item)}`, body: text, tag, url }, waitUntil);
    return json({ ok: true, note: { id, day, k, by: me.id, text, at: t } });
  },
  'POST plans/unnote': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    await env.DB.prepare('DELETE FROM item_notes WHERE id = ? AND author_id = ?').bind(String(body.id || ''), me.id).run();
    return json({ ok: true });
  },
  // One cheer per person per item: e replaces it, an empty e takes it back. A parent's cheer pings the kid.
  'POST plans/react': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    await limit(env, 'ireact:' + me.id, 120, 600);
    const { kid, day, k, item, url } = await itemFor(env, me, body), e = String(body.e || '');
    if (e && !CHEERS.includes(e)) throw new HttpError(400, 'bad_cheer', 'Pick one of the cheers.');
    if (!e) { await env.DB.prepare('DELETE FROM item_reacts WHERE kid_id = ? AND day = ? AND k = ? AND author_id = ?').bind(kid.id, day, k, me.id).run(); return json({ ok: true, e: '' }); }
    const old = await env.DB.prepare('SELECT e FROM item_reacts WHERE kid_id = ? AND day = ? AND k = ? AND author_id = ?').bind(kid.id, day, k, me.id).first();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO item_reacts (kid_id, family_id, day, k, author_id, e, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (kid_id, day, k, author_id) DO UPDATE SET e = excluded.e, created_at = excluded.created_at')
        .bind(kid.id, me.family_id, day, k, me.id, e, now()),
      env.DB.prepare('DELETE FROM item_reacts WHERE kid_id = ? AND day < ?').bind(kid.id, oldDay())
    ]);
    if (me.role === 'parent' && (!old || old.e !== e)) await notifyMember(env, kid.id, { title: `${e} ${me.nickname} cheered your ${itemName(item)}`, body: 'Open your plan to see it.', tag: `ireact-${day}-${k}`, url }, waitUntil);
    return json({ ok: true, e });
  },
  // A kid's progress photo on a passion project item (one per item; sending again replaces it). Kept as a small JPEG.
  'PUT plans/photo': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    if (me.role !== 'kid') throw new HttpError(403, 'kids_only', 'Kids add the photos of their projects.');
    await ensureBackupTables(env);
    await limit(env, 'iphoto:' + me.id, 20, 600);
    const { kid, day, k, item, url } = await itemFor(env, me, body), data = String(body.data || '');
    if (item.a !== 'passion') throw new HttpError(400, 'not_passion', 'Photos go on passion projects.');
    if (data.length > 700000 || !PHOTO_RE.test(data)) throw new HttpError(400, 'bad_photo', 'That photo is too big or not a picture.');
    const t = now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO item_photos (kid_id, family_id, day, k, data, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (kid_id, day, k) DO UPDATE SET data = excluded.data, created_at = excluded.created_at')
        .bind(kid.id, me.family_id, day, k, data, t),
      env.DB.prepare('DELETE FROM item_photos WHERE kid_id = ? AND day < ?').bind(kid.id, oldDay())
    ]);
    await notifyParents(env, me, { title: `📸 ${me.nickname} added a photo of ${itemName(item)}`, body: 'Tap to see it and cheer them on.', tag: `iphoto-${kid.id}-${day}-${k}`, url }, waitUntil);
    return json({ ok: true, at: t });
  },
  'POST plans/unphoto': async ({ env, request, body }) => {
    const me = await auth(env, request);
    if (me.role !== 'kid') throw new HttpError(403, 'kids_only', 'Kids add the photos of their projects.');
    await ensureBackupTables(env);
    await env.DB.prepare('DELETE FROM item_photos WHERE kid_id = ? AND day = ? AND k = ?').bind(me.id, dayArg(body.day), String(body.k || '')).run();
    return json({ ok: true });
  },
  'GET plans/photo': async ({ env, request, url }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    const kid = await kidFor(env, me, url.searchParams.get('member') || me.id), day = dayArg(url.searchParams.get('day'));
    const row = await env.DB.prepare('SELECT data, created_at FROM item_photos WHERE kid_id = ? AND day = ? AND k = ?').bind(kid.id, day, String(url.searchParams.get('k') || '')).first();
    if (!row) throw new HttpError(404, 'no_photo', 'That photo was removed.');
    return json({ data: row.data, at: row.created_at });
  },

  // ── Family calendar: everyone adds events and sees everyone's; you change your own, parents change any ──
  'GET calendar': async ({ env, request }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const { results } = await env.DB.prepare("SELECT c.*, m.nickname FROM calendar c LEFT JOIN members m ON m.id = c.member_id WHERE c.family_id = ? AND (c.day >= ? OR c.kind = 'bday') ORDER BY c.day, c.tm, c.created_at LIMIT 800")
      .bind(me.family_id, oldDay()).all();
    return json({ events: results.map((e) => ({ id: e.id, day: e.day, t: e.title, k: e.kind, imp: e.important ? 1 : 0, tm: e.tm, by: e.member_id, byName: e.nickname || 'Someone' })) });
  },
  'PUT calendar': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    await limit(env, 'cal:' + me.id, 120, 600);
    const day = dayArg(body.day), k = CAL_KINDS.includes(body.k) ? body.k : 'other', title = clean(body.t, 40, 'Event');
    const imp = body.imp ? 1 : 0, tm = TM_RE.test(String(body.tm || '')) ? String(body.tm) : '', t = now();
    if (body.id) {
      const old = await env.DB.prepare('SELECT * FROM calendar WHERE id = ? AND family_id = ?').bind(String(body.id), me.family_id).first();
      if (!old) throw new HttpError(404, 'gone', 'That event was removed.');
      if (me.role !== 'parent' && old.member_id !== me.id) throw new HttpError(403, 'not_yours', 'You can only change events you added.');
      await env.DB.prepare('UPDATE calendar SET day = ?, title = ?, kind = ?, important = ?, tm = ?, updated_at = ? WHERE id = ?').bind(day, title, k, imp, tm, t, old.id).run();
      return json({ ok: true, id: old.id });
    }
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM calendar WHERE family_id = ? AND day = ?').bind(me.family_id, day).first();
    if (n.n >= 20) throw new HttpError(400, 'too_many', 'That day is full. Remove an event first.');
    const id = uid();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO calendar (id, family_id, member_id, day, title, kind, important, tm, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, me.family_id, me.id, day, title, k, imp, tm, t, t),
      env.DB.prepare("DELETE FROM calendar WHERE family_id = ? AND day < ? AND kind != 'bday'").bind(me.family_id, oldDay())
    ]);
    return json({ ok: true, id });
  },
  'POST calendar/delete': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const old = await env.DB.prepare('SELECT * FROM calendar WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!old) return json({ ok: true });
    if (me.role !== 'parent' && old.member_id !== me.id) throw new HttpError(403, 'not_yours', 'You can only remove events you added.');
    await env.DB.prepare('DELETE FROM calendar WHERE id = ?').bind(old.id).run();
    return json({ ok: true });
  },

  'GET notes': async ({ env, request, url }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    const kid = await kidFor(env, me, url.searchParams.get('kid') || me.id);
    const { start, end } = rangeArgs(url);
    const { results } = await env.DB.prepare(
      'SELECT n.*, m.nickname AS parent_name FROM notes n JOIN members m ON m.id = n.parent_id WHERE n.kid_id = ? AND n.day >= ? AND n.day <= ? ORDER BY n.day, n.created_at'
    ).bind(kid.id, start, end).all();
    return json({
      notes: results.map((n) => ({
        id: n.id, day: n.day, parent: n.parent_name, parentId: n.parent_id, text: n.text, reply: n.reply, replyAt: n.reply_at,
        mine: n.parent_id === me.id, isNew: me.role === 'kid' ? !n.kid_seen : n.parent_id === me.id && !n.parent_seen
      }))
    });
  },

  // A parent's note to one kid for one day (one per parent per kid per day; sending again replaces it).
  'PUT notes': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request, { parent: true });
    await ensureBackupTables(env);
    await limit(env, 'note:' + me.id, 60, 600);
    const kid = await kidFor(env, me, body.kid), day = dayArg(body.day), text = clean(body.text, 140, 'Note'), t = now();
    const had = await env.DB.prepare('SELECT 1 AS x FROM notes WHERE kid_id = ? AND parent_id = ? AND day = ?').bind(kid.id, me.id, day).first();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO notes (id, family_id, kid_id, parent_id, day, text, kid_seen, parent_seen, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?) ON CONFLICT (kid_id, parent_id, day) DO UPDATE SET text = excluded.text, kid_seen = 0, updated_at = excluded.updated_at')
        .bind(uid(), me.family_id, kid.id, me.id, day, text, t, t),
      env.DB.prepare('DELETE FROM notes WHERE kid_id = ? AND day < ?').bind(kid.id, oldDay())
    ]);
    if (!had) await notifyMember(env, kid.id, { title: `A note from ${me.nickname} 💌`, body: text, tag: 'note-' + day, url: '/?tab=plan' }, waitUntil);
    return json({ ok: true });
  },

  'POST notes/delete': async ({ env, request, body }) => {
    const me = await auth(env, request, { parent: true });
    await ensureBackupTables(env);
    await env.DB.prepare('DELETE FROM notes WHERE id = ? AND parent_id = ?').bind(String(body.id || ''), me.id).run();
    return json({ ok: true });
  },

  // A kid's reply to a note; tells the parent who wrote it.
  'POST notes/reply': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    if (me.role !== 'kid') throw new HttpError(403, 'kids_only', 'Only kids reply to notes.');
    await ensureBackupTables(env);
    await limit(env, 'reply:' + me.id, 60, 600);
    const reply = clean(body.reply, 80, 'Reply');
    const n = await env.DB.prepare('SELECT * FROM notes WHERE id = ? AND kid_id = ?').bind(String(body.id || ''), me.id).first();
    if (!n) throw new HttpError(404, 'no_note', 'That note was deleted.');
    if (n.reply === reply) return json({ ok: true });
    await env.DB.prepare('UPDATE notes SET reply = ?, reply_at = ?, parent_seen = 0, kid_seen = 1 WHERE id = ?').bind(reply, now(), n.id).run();
    await notifyMember(env, n.parent_id, { title: `${me.nickname} replied 💬`, body: `“${n.text.length > 60 ? n.text.slice(0, 57) + '…' : n.text}” → ${reply}`, tag: 'reply-' + n.id, url: '/?tab=plan' }, waitUntil);
    return json({ ok: true });
  },

  // Notes (kids) or replies (parents) the person has now read.
  'POST notes/seen': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    const ids = Array.isArray(body.ids) ? body.ids.slice(0, 50).map(String) : [];
    if (!ids.length) return json({ ok: true });
    const q = me.role === 'kid' ? 'UPDATE notes SET kid_seen = 1 WHERE kid_id = ? AND id IN ' : 'UPDATE notes SET parent_seen = 1 WHERE parent_id = ? AND id IN ';
    await env.DB.prepare(q + `(${ids.map(() => '?').join(',')})`).bind(me.id, ...ids).run();
    return json({ ok: true });
  },

  // ── Family Rhythm ──
  // One request for a week on screen: the family's schedule, meal plans and board; credits, goals and
  // reflections (a kid gets only their own, parents get every kid's); kids' Flight Plans and add-on picks (parents).
  'GET rhythm': async ({ env, request, url }) => {
    const me = await auth(env, request);
    await ensureBackupTables(env);
    await ensureRhythmTables(env);
    const { start, end } = rangeArgs(url), fid = me.family_id, kid = me.role === 'kid';
    const wkFrom = new Date(new Date(start + 'T12:00:00Z').getTime() - 6 * 86400000).toISOString().slice(0, 10);
    const who = kid ? ' AND kid_id = ?' : '', whoM = kid ? ' AND member_id = ?' : '', mine = kid ? [me.id] : [];
    const q = (sql, ...b) => env.DB.prepare(sql).bind(...b);
    const stmts = [
      q('SELECT * FROM tasks WHERE family_id = ? AND day BETWEEN ? AND ? ORDER BY day, tm, created_at', fid, start, end),
      q('SELECT * FROM meals WHERE family_id = ? AND day BETWEEN ? AND ? ORDER BY created_at', fid, start, end),
      q('SELECT c.*, b.nickname AS by_name FROM credits c LEFT JOIN members b ON b.id = c.by_id WHERE c.family_id = ? AND c.day BETWEEN ? AND ?' + (kid ? ' AND c.kid_id = ?' : '') + ' ORDER BY c.day, c.created_at', fid, start, end, ...mine),
      q('SELECT * FROM goals WHERE family_id = ? AND week BETWEEN ? AND ?' + whoM + ' ORDER BY created_at', fid, wkFrom, end, ...mine),
      q('SELECT r.*, a.nickname AS author_name FROM reflections r LEFT JOIN members a ON a.id = r.author_id WHERE r.family_id = ? AND r.week BETWEEN ? AND ?' + (kid ? ' AND r.member_id = ?' : '') + ' ORDER BY r.created_at', fid, wkFrom, end, ...mine),
      q('SELECT p.*, m.nickname FROM board p LEFT JOIN members m ON m.id = p.member_id WHERE p.family_id = ? ORDER BY p.created_at DESC LIMIT 30', fid),
      q('SELECT kid_id, SUM(points) AS pts FROM credits WHERE family_id = ?' + who + ' GROUP BY kid_id', fid, ...mine),
      q('SELECT data FROM family_settings WHERE family_id = ?', fid),
      q('SELECT c.*, m.nickname, m.role FROM meal_chat c LEFT JOIN members m ON m.id = c.author_id WHERE c.family_id = ? AND c.day BETWEEN ? AND ? ORDER BY c.created_at', fid, start, end)
    ];
    if (!kid) {
      stmts.push(q("SELECT p.member_id, p.day, p.blocks FROM plans p JOIN members m ON m.id = p.member_id WHERE p.family_id = ? AND m.role = 'kid' AND p.day BETWEEN ? AND ?", fid, start, end));
      stmts.push(q("SELECT a.member_id, a.day, a.items FROM addons a JOIN members m ON m.id = a.member_id WHERE a.family_id = ? AND m.role = 'kid' AND a.day BETWEEN ? AND ?", fid, start, end));
    }
    const r = (await env.DB.batch(stmts)).map((x) => x.results || []);
    const parse = (s, d) => { try { return JSON.parse(s); } catch (e) { return d; } };
    return json({
      start, end,
      tasks: r[0].map((t) => ({ id: t.id, memberId: t.member_id, day: t.day, title: t.title, tm: t.tm, est: t.est, actual: t.actual, pri: t.priority, type: t.kind, pinned: !!t.pinned, goal: t.goal_id || '', done: !!t.done, by: t.created_by })),
      meals: r[1].map((m) => ({ id: m.id, day: m.day, slot: m.slot, title: m.title, chosen: !!m.chosen, votes: parse(m.votes, []), by: m.created_by })),
      credits: r[2].map((c) => ({ id: c.id, kidId: c.kid_id, day: c.day, item: c.item, reason: c.reason, pts: c.points, by: c.by_id, byName: c.by_name || 'A parent' })),
      goals: r[3].map((g) => ({ id: g.id, memberId: g.member_id, week: g.week, title: g.title, done: !!g.done, by: g.created_by })),
      reflections: r[4].map((x) => ({ id: x.id, memberId: x.member_id, week: x.week, win: x.win, adjust: x.adjust, author: x.author_id, authorName: x.author_name || 'Someone', mine: x.author_id === me.id })),
      board: r[5].map((p) => ({ id: p.id, memberId: p.member_id, nickname: p.nickname || 'Someone', text: p.text, at: p.created_at })),
      totals: Object.fromEntries(r[6].map((x) => [x.kid_id, x.pts || 0])),
      rates: r[7][0] ? ratesArg(parse(r[7][0].data, {})) : null,
      chat: r[8].map((c) => ({ id: c.id, day: c.day, slot: c.slot, kind: c.kind, text: c.text, by: c.author_id, name: c.nickname || 'Someone', role: c.role || '', at: c.created_at })),
      plans: kid ? [] : r[9].map((p) => ({ memberId: p.member_id, day: p.day, blocks: parse(p.blocks, []) })),
      addons: kid ? [] : r[10].map((a) => ({ memberId: a.member_id, day: a.day, items: parse(a.items, []) }))
    });
  },

  // Add or change something on the day's schedule. Kids plan for themselves; parents for anyone.
  'POST rhythm/task': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    await limit(env, 'rhythm:' + me.id, 150, 600);
    const day = dayArg(body.day), title = clean(body.title, 80, 'Plan');
    let member = me;
    if (me.role === 'kid') { if (body.member && body.member !== me.id) throw new HttpError(403, 'not_yours', 'Kids can only add plans for themselves.'); }
    else member = await memberIn(env, me, body.member || me.id);
    const tm = TM_RE.test(String(body.tm || '')) ? String(body.tm) : '';
    const est = intIn(body.est, 1, 1440, 30), pri = body.pri === 'like' ? 'like' : 'must';
    const type = TASK_KINDS.includes(body.type) ? body.type : 'plan', pinned = body.pinned ? 1 : 0;
    let goal = String(body.goal || '');
    if (goal && !(await env.DB.prepare('SELECT 1 AS x FROM goals WHERE id = ? AND family_id = ?').bind(goal, me.family_id).first())) goal = '';
    const t = now(), stmts = [];
    if (pinned) stmts.push(env.DB.prepare('UPDATE tasks SET pinned = 0 WHERE family_id = ? AND day = ?').bind(me.family_id, day));
    if (body.id) {
      const old = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND family_id = ?').bind(String(body.id), me.family_id).first();
      if (!old) throw new HttpError(404, 'gone', 'That plan was removed.');
      if (me.role !== 'parent' && old.member_id !== me.id && old.created_by !== me.id) throw new HttpError(403, 'not_yours', 'You can only change your own plans.');
      stmts.push(env.DB.prepare('UPDATE tasks SET member_id = ?, day = ?, title = ?, tm = ?, est = ?, priority = ?, kind = ?, pinned = ?, goal_id = ?, updated_at = ? WHERE id = ?')
        .bind(member.id, day, title, tm, est, pri, type, pinned, goal || null, t, old.id));
    } else {
      const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM tasks WHERE family_id = ? AND day = ?').bind(me.family_id, day).first();
      if (n.n >= 40) throw new HttpError(400, 'too_many', 'That day is full. Remove a plan first.');
      stmts.push(env.DB.prepare('INSERT INTO tasks (id, family_id, member_id, day, title, tm, est, actual, priority, kind, pinned, goal_id, done, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?, ?)')
        .bind(uid(), me.family_id, member.id, day, title, tm, est, pri, type, pinned, goal || null, me.id, t, t));
      stmts.push(env.DB.prepare('DELETE FROM tasks WHERE family_id = ? AND day < ?').bind(me.family_id, oldDay()));
    }
    await env.DB.batch(stmts);
    return json({ ok: true });
  },
  'POST rhythm/task/done': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const old = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!old) throw new HttpError(404, 'gone', 'That plan was removed.');
    if (me.role !== 'parent' && old.member_id !== me.id && old.created_by !== me.id) throw new HttpError(403, 'not_yours', 'Only the person it’s for can check it off.');
    const done = body.done === undefined ? old.done : (body.done ? 1 : 0), actual = body.actual === undefined ? old.actual : intIn(body.actual, 0, 1440, old.actual);
    await env.DB.prepare('UPDATE tasks SET done = ?, actual = ?, updated_at = ? WHERE id = ?').bind(done, done ? actual : 0, now(), old.id).run();
    return json({ ok: true });
  },
  'POST rhythm/task/delete': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const old = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!old) return json({ ok: true });
    if (me.role !== 'parent' && old.member_id !== me.id && old.created_by !== me.id) throw new HttpError(403, 'not_yours', 'You can only remove your own plans.');
    await env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(old.id).run();
    return json({ ok: true });
  },

  // Breakfast and dinner plans: anyone suggests a dish, votes ♡ as themselves, or picks the one to make.
  'POST rhythm/meal': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    await limit(env, 'rhythm:' + me.id, 150, 600);
    const day = dayArg(body.day), slot = body.slot === 'breakfast' ? 'breakfast' : body.slot === 'dinner' ? 'dinner' : null;
    if (!slot) throw new HttpError(400, 'bad_slot', 'Pick breakfast or dinner');
    const title = clean(body.title, 60, 'Dish'), idea = !!body.idea, t = now();
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM meals WHERE family_id = ? AND day = ? AND slot = ?').bind(me.family_id, day, slot).first();
    if (n.n >= 12) throw new HttpError(400, 'too_many', 'That meal has lots of ideas already. Remove one first.');
    const stmts = [];
    if (!idea) stmts.push(env.DB.prepare('UPDATE meals SET chosen = 0 WHERE family_id = ? AND day = ? AND slot = ?').bind(me.family_id, day, slot));
    stmts.push(env.DB.prepare("INSERT INTO meals (id, family_id, day, slot, title, chosen, votes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)")
      .bind(uid(), me.family_id, day, slot, title, idea ? 0 : 1, me.id, t));
    stmts.push(env.DB.prepare('DELETE FROM meals WHERE family_id = ? AND day < ?').bind(me.family_id, oldDay()));
    await env.DB.batch(stmts);
    return json({ ok: true });
  },
  'POST rhythm/meal/vote': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const m = await env.DB.prepare('SELECT * FROM meals WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!m) throw new HttpError(404, 'gone', 'That dish was removed.');
    let votes = []; try { votes = JSON.parse(m.votes); } catch (e) {}
    votes = votes.includes(me.id) ? votes.filter((v) => v !== me.id) : [...votes, me.id].slice(-MAX_MEMBERS);
    await env.DB.prepare('UPDATE meals SET votes = ? WHERE id = ?').bind(JSON.stringify(votes), m.id).run();
    return json({ ok: true });
  },
  'POST rhythm/meal/choose': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const m = await env.DB.prepare('SELECT * FROM meals WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!m) throw new HttpError(404, 'gone', 'That dish was removed.');
    await env.DB.batch([
      env.DB.prepare('UPDATE meals SET chosen = 0 WHERE family_id = ? AND day = ? AND slot = ?').bind(me.family_id, m.day, m.slot),
      env.DB.prepare('UPDATE meals SET chosen = ? WHERE id = ?').bind(m.chosen ? 0 : 1, m.id)
    ]);
    return json({ ok: true });
  },
  'POST rhythm/meal/delete': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const m = await env.DB.prepare('SELECT * FROM meals WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!m) return json({ ok: true });
    if (me.role !== 'parent' && m.created_by !== me.id) throw new HttpError(403, 'not_yours', 'Only the person who added it, or a parent, can remove it.');
    await env.DB.prepare('DELETE FROM meals WHERE id = ?').bind(m.id).run();
    return json({ ok: true });
  },

  // Meal chat: anyone in the family writes on a day's breakfast (or dinner). A kid's dish is a pick, a parent's
  // a suggestion; everything else is a message. Everyone else in the family gets an alert.
  'POST rhythm/chat': async ({ env, request, body, waitUntil }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    await limit(env, 'mchat:' + me.id, 60, 600);
    const day = dayArg(body.day), slot = body.slot === 'dinner' ? 'dinner' : 'breakfast';
    const kind = body.kind === 'pick' || body.kind === 'idea' ? (me.role === 'kid' ? 'pick' : 'idea') : 'msg';
    const text = clean(body.text, kind === 'msg' ? 200 : 40, kind === 'msg' ? 'Message' : 'Dish');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM meal_chat WHERE family_id = ? AND day = ? AND slot = ?').bind(me.family_id, day, slot).first();
    if (n.n >= 80) throw new HttpError(400, 'too_many', 'This chat is full for the day.');
    const id = uid(), t = now();
    const stmts = [
      env.DB.prepare('INSERT INTO meal_chat (id, family_id, day, slot, author_id, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, me.family_id, day, slot, me.id, kind, text, t),
      env.DB.prepare('DELETE FROM meal_chat WHERE family_id = ? AND day < ?').bind(me.family_id, oldDay())
    ];
    if (kind !== 'msg') stmts.push(addEvent(env, me, 'mchat', { k: kind, slot, text }, day));
    await env.DB.batch(stmts);
    const meal = slot === 'dinner' ? 'dinner' : 'breakfast', when = `${meal[0].toUpperCase() + meal.slice(1)} on ${dayLabel(day)}`;
    const title = kind === 'pick' ? `🙋 ${me.nickname} wants ${text}` : kind === 'idea' ? `💡 ${me.nickname} suggests ${text}` : `💬 ${me.nickname} · ${meal} chat`;
    const msgBody = kind === 'msg' ? text : `${when}. Tap to reply.`;
    await notifyFamily(env, me, { title, body: msgBody, tag: `mchat-${slot}-${day}`, url: `/?tab=menu&mchat=${day}${slot === 'dinner' ? '&mslot=dinner' : ''}` }, waitUntil);
    return json({ ok: true, msg: { id, day, slot, kind, text, by: me.id, name: me.nickname, role: me.role, at: t } });
  },
  // The writer can take a message back; parents can remove any.
  'POST rhythm/chat/delete': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const c = await env.DB.prepare('SELECT * FROM meal_chat WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!c) return json({ ok: true });
    if (me.role !== 'parent' && c.author_id !== me.id) throw new HttpError(403, 'not_yours', 'Only the person who wrote it, or a parent, can remove it.');
    await env.DB.prepare('DELETE FROM meal_chat WHERE id = ?').bind(c.id).run();
    return json({ ok: true });
  },

  // Credits: points a parent gives a kid for one day (−3 to +3, with a reason). Parents only.
  // Parents set the family's credit rules; everyone's plan reads them from GET rhythm.
  'PUT rhythm/rates': async ({ env, request, body }) => {
    const me = await auth(env, request, { parent: true });
    await ensureRhythmTables(env);
    await limit(env, 'rhythm:' + me.id, 150, 600);
    const rates = ratesArg(body || {});
    await env.DB.prepare('INSERT INTO family_settings (family_id, data, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(family_id) DO UPDATE SET data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
      .bind(me.family_id, JSON.stringify(rates), me.id, now()).run();
    return json({ rates });
  },

  'PUT credits': async ({ env, request, body }) => {
    const me = await auth(env, request, { parent: true });
    await ensureRhythmTables(env);
    await limit(env, 'rhythm:' + me.id, 150, 600);
    const kid = await kidFor(env, me, body.kid), day = dayArg(body.day);
    if (day > new Date(now() + 86400000).toISOString().slice(0, 10)) throw new HttpError(400, 'future', 'Credits can be given once the day comes.');
    const item = CREDIT_ITEMS.includes(body.item) ? body.item : '';
    const reason = clean(body.reason, 80, 'Reason'), pts = Math.round(Number(body.pts));
    if (!(pts >= -3 && pts <= 3)) throw new HttpError(400, 'bad_points', 'Points go from −3 to +3');
    const t = now();
    if (body.id) {
      const r = await env.DB.prepare('UPDATE credits SET kid_id = ?, day = ?, item = ?, reason = ?, points = ?, by_id = ?, updated_at = ? WHERE id = ? AND family_id = ?')
        .bind(kid.id, day, item, reason, pts, me.id, t, String(body.id), me.family_id).run();
      if (!r.meta.changes) throw new HttpError(404, 'gone', 'That credit was removed.');
    } else {
      const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM credits WHERE kid_id = ? AND day = ?').bind(kid.id, day).first();
      if (n.n >= 20) throw new HttpError(400, 'too_many', 'That day has lots of credits already.');
      await env.DB.prepare('INSERT INTO credits (id, family_id, kid_id, day, item, reason, points, by_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(uid(), me.family_id, kid.id, day, item, reason, pts, me.id, t, t).run();
    }
    return json({ ok: true });
  },
  'POST credits/delete': async ({ env, request, body }) => {
    const me = await auth(env, request, { parent: true });
    await ensureRhythmTables(env);
    await env.DB.prepare('DELETE FROM credits WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).run();
    return json({ ok: true });
  },

  // Weekly goals: kids set their own, parents can set one for any kid. Up to 5 a week.
  'POST rhythm/goal': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    await limit(env, 'rhythm:' + me.id, 150, 600);
    const kid = await goalKid(env, me, body.kid), week = weekArg(body.week), title = clean(body.title, 80, 'Goal');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM goals WHERE member_id = ? AND week = ?').bind(kid.id, week).first();
    if (n.n >= 5) throw new HttpError(400, 'too_many', 'Five goals a week is plenty!');
    await env.DB.batch([
      env.DB.prepare('INSERT INTO goals (id, family_id, member_id, week, title, done, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)').bind(uid(), me.family_id, kid.id, week, title, me.id, now()),
      env.DB.prepare('DELETE FROM goals WHERE family_id = ? AND week < ?').bind(me.family_id, oldDay())
    ]);
    return json({ ok: true });
  },
  'POST rhythm/goal/done': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const g = await env.DB.prepare('SELECT * FROM goals WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!g) throw new HttpError(404, 'gone', 'That goal was removed.');
    if (me.role !== 'parent' && g.member_id !== me.id) throw new HttpError(403, 'not_yours', 'You can only check off your own goals.');
    await env.DB.prepare('UPDATE goals SET done = ? WHERE id = ?').bind(body.done ? 1 : 0, g.id).run();
    return json({ ok: true });
  },
  'POST rhythm/goal/delete': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const g = await env.DB.prepare('SELECT * FROM goals WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!g) return json({ ok: true });
    if (me.role !== 'parent' && g.member_id !== me.id) throw new HttpError(403, 'not_yours', 'You can only remove your own goals.');
    await env.DB.prepare('DELETE FROM goals WHERE id = ?').bind(g.id).run();
    return json({ ok: true });
  },

  // A weekly reflection about a kid's week, by the kid or a parent (one each per week; saving again replaces it).
  'PUT rhythm/reflection': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    await limit(env, 'rhythm:' + me.id, 150, 600);
    const kid = await goalKid(env, me, body.kid), week = weekArg(body.week);
    const win = String(body.win || '').trim() ? clean(body.win, 400, 'What went well') : '';
    const adjust = String(body.adjust || '').trim() ? clean(body.adjust, 400, 'What to adjust') : '';
    if (!win && !adjust) throw new HttpError(400, 'missing', 'Write a few words first');
    const t = now();
    await env.DB.prepare('INSERT INTO reflections (id, family_id, member_id, author_id, week, win, adjust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (member_id, author_id, week) DO UPDATE SET win = excluded.win, adjust = excluded.adjust, updated_at = excluded.updated_at')
      .bind(uid(), me.family_id, kid.id, me.id, week, win, adjust, t, t).run();
    return json({ ok: true });
  },

  // The family board: short updates anyone can post. Authors remove their own; parents can remove any.
  'POST rhythm/board': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    await limit(env, 'rhythm:' + me.id, 150, 600);
    const text = clean(body.text, 280, 'Update');
    await env.DB.batch([
      env.DB.prepare('INSERT INTO board (id, family_id, member_id, text, created_at) VALUES (?, ?, ?, ?, ?)').bind(uid(), me.family_id, me.id, text, now()),
      env.DB.prepare('DELETE FROM board WHERE family_id = ?1 AND id NOT IN (SELECT id FROM board WHERE family_id = ?1 ORDER BY created_at DESC LIMIT 50)').bind(me.family_id)
    ]);
    return json({ ok: true });
  },
  'POST rhythm/board/delete': async ({ env, request, body }) => {
    const me = await auth(env, request);
    await ensureRhythmTables(env);
    const p = await env.DB.prepare('SELECT * FROM board WHERE id = ? AND family_id = ?').bind(String(body.id || ''), me.family_id).first();
    if (!p) return json({ ok: true });
    if (me.role !== 'parent' && p.member_id !== me.id) throw new HttpError(403, 'not_yours', 'You can only remove your own posts.');
    await env.DB.prepare('DELETE FROM board WHERE id = ?').bind(p.id).run();
    return json({ ok: true });
  },

  'POST push/test': async ({ env, request }) => {
    const me = await auth(env, request);
    await limit(env, 'pushtest:' + me.id, 5, 600);
    if (!env.VAPID_PRIVATE_JWK) throw new HttpError(503, 'push_off', 'Phone alerts are not set up on the server yet.');
    const { results } = await env.DB.prepare('SELECT * FROM push_subs WHERE member_id = ?').bind(me.id).all();
    if (!results.length) throw new HttpError(400, 'no_sub', 'Phone alerts are not turned on for this device.');
    const statuses = await Promise.all(results.map((s) => deliver(env, s, {
      title: 'Hearthbeat', body: `Phone alerts work! You'll hear about ${me.family_name} lunch plans here.`, tag: 'test', url: '/?tab=family'
    })));
    return json({ ok: statuses.some((s) => s >= 200 && s < 300), statuses });
  }
};

export async function onRequest(ctx) {
  const { request, env, params } = ctx;
  const path = [].concat(params.path || []).join('/');
  const route = ROUTES[request.method + ' ' + path];
  if (!route) return json({ error: 'not_found', message: 'No such endpoint' }, 404);
  if (!env.DB) return json({ error: 'not_configured', message: 'Family sharing is not set up on this server.' }, 503);
  try {
    let body = {};
    if (request.method !== 'GET') {
      try { body = await request.json(); } catch (e) { throw new HttpError(400, 'bad_json', 'Send JSON'); }
      if (!body || typeof body !== 'object') body = {};
    }
    return await route({ request, env, body, url: new URL(request.url), waitUntil: (p) => ctx.waitUntil(p) });
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
    console.error(e);
    return json({ error: 'server_error', message: 'Something went wrong. Please try again.' }, 500);
  }
}
