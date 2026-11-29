// HM Training Division — Cloudflare Worker (API) + D1.
// Trainers sign up, visit stores and evaluate staff; the admin sees everything. Static front-end lives in /public.

import { moduleRoutes } from "./modules.js";
import { workshopRoutes } from "./workshop.js";
import { emailBackup, backupFileRoute } from "./backup.js";
import * as Desig from "./designations.js";
import { lmsPublic, lmsRoutes } from "./lms.js";
import { lmsReminderRoutes } from "./lms-remind.js";

const COOKIE = "hm_session";
const SESSION_TTL = 60 * 60 * 12; // admin: 12 h
const TRAINER_TTL = 60 * 60 * 24 * 7; // trainers: 7 days
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW = 15 * 60; // seconds
const PBKDF2_ITERS = 4000;

// ---------- small helpers ----------
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const now = () => Math.floor(Date.now() / 1000);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

function str(v, max, field, { required = false, min = 0 } = {}) {
  const s = (v ?? "").toString().trim();
  if (required && !s) throw bad(`${field} is required`);
  if (s && s.length < min) throw bad(`${field} is too short (min ${min})`);
  if (s.length > max) throw bad(`${field} is too long (max ${max})`);
  return s;
}
// YYYY-MM-DD or null (used for date-range filters)
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : null);
// "YYYY-MM-DD HH:MM:SS" (UTC) or null — range bounds sent by the browser
const T_MIN = "0000-01-01 00:00:00", T_MAX = "9999-12-31 23:59:59";
const ts = (v) => (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(v || "") ? v.replace("T", " ") : null);

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

async function safeEqual(secret, a, b) {
  const [x, y] = await Promise.all([hmac(secret, a), hmac(secret, b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

// ---------- trainer passwords (hashed, never recoverable) ----------
// password -> HMAC(PASSWORD_KEY secret) -> PBKDF2. The secret lives in Cloudflare, not in the database, so a leaked database
// cannot be brute-forced offline. The iteration count is deliberately modest to stay inside the Workers Free ~10 ms CPU budget
// and is stored in every hash, so it can be raised later (e.g. on the paid plan).
async function pwBits(env, password, salt, iters, peppered) {
  if (peppered && !env.PASSWORD_KEY) throw new HttpError(500, "PASSWORD_KEY is not configured");
  const material = peppered ? await hmac(env.PASSWORD_KEY, password) : enc.encode(password);
  const key = await crypto.subtle.importKey("raw", material, "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iters }, key, 256));
}
async function hashPassword(env, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2p$${PBKDF2_ITERS}$${b64u(salt)}$${b64u(await pwBits(env, password, salt, PBKDF2_ITERS, true))}`;
}
async function verifyPassword(env, password, stored) {
  const [alg, iters, salt, hash] = (stored || "").split("$");
  if ((alg !== "pbkdf2" && alg !== "pbkdf2p") || !hash) return false;
  const bits = await pwBits(env, password, unb64u(salt), +iters, alg === "pbkdf2p");
  const want = unb64u(hash);
  let d = bits.length ^ want.length;
  for (let i = 0; i < bits.length; i++) d |= bits[i] ^ (want[i] ?? 0);
  return d === 0;
}
const TEMP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
function tempPassword(len = 10) {
  const r = crypto.getRandomValues(new Uint8Array(len + 2));
  const chars = Array.from(r.slice(0, len), (x) => TEMP_ALPHABET[x % TEMP_ALPHABET.length]);
  // always satisfy the password rule: at least one letter and one number
  chars[r[len] % len] = "ABCDEFGHJKLMNPQRSTUVWXYZ"[r[len] % 24];
  chars[(r[len] + 1 + (r[len + 1] % (len - 1))) % len] = "23456789"[r[len + 1] % 8];
  return chars.join("");
}
function checkPassword(p) {
  if (p.length < 8) throw bad("Password must be at least 8 characters");
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) throw bad("Password needs at least one letter and one number");
}

// ---------- sessions ----------
async function signSession(env, payload, ttl = SESSION_TTL) {
  const body = b64u(enc.encode(JSON.stringify({ ...payload, exp: now() + ttl })));
  return `${body}.${b64u(await hmac(env.SESSION_SECRET, body))}`;
}

async function readSession(env, request) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`));
  if (!m) return null;
  const [body, sig] = m[1].split(".");
  if (!body || !sig || !(await safeEqual(env.SESSION_SECRET, b64u(await hmac(env.SESSION_SECRET, body)), sig))) return null;
  let p;
  try { p = JSON.parse(new TextDecoder().decode(unb64u(body))); } catch { return null; }
  if (!p || p.exp < now()) return null;
  if (p.role === "trainer") {
    // Re-checked on every request: disabling a trainer or resetting a password takes effect immediately.
    const t = await env.DB.prepare("SELECT id,employee_id,name,designation,status,pw_version FROM trainers WHERE id=?").bind(p.tid).first();
    if (!t || t.status !== "approved" || t.pw_version !== p.pv) return null;
    return { role: "trainer", trainer: { id: t.id, employee_id: t.employee_id, name: t.name, designation: t.designation } };
  }
  if (p.role === "admin") return { role: "admin" };
  return null;
}

function cookieHeader(request, value, maxAge) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

// ---------- auth routes ----------
async function login(env, request, ctx) {
  const body = await request.json().catch(() => ({}));
  const username = str(body.username, 80, "Employee ID", { required: true });
  const password = str(body.password, 200, "Password", { required: true });
  const key = username.toLowerCase();
  const since = now() - ATTEMPT_WINDOW;
  // one round trip: purge old attempts, count recent failures, load the trainer
  const [, attempts, found] = await env.DB.batch([
    env.DB.prepare("DELETE FROM login_attempts WHERE at < ?").bind(since),
    env.DB.prepare("SELECT COUNT(*) n FROM login_attempts WHERE key=? AND at>=?").bind(key, since),
    env.DB.prepare("SELECT id,name,designation,employee_id,password_hash,status,pw_version FROM trainers WHERE employee_id=?").bind(username),
  ]);
  if (attempts.results[0].n >= MAX_ATTEMPTS) throw new HttpError(429, "Too many failed attempts. Try again in 15 minutes.");
  const fail = () => {
    ctx.waitUntil(env.DB.prepare("INSERT INTO login_attempts (key,at) VALUES (?,?)").bind(key, now()).run());
    throw new HttpError(401, "Wrong employee ID or password");
  };

  const adminUser = (env.ADMIN_USERNAME || "admin").toLowerCase();
  if (key === adminUser) {
    if (!env.ADMIN_PASSWORD || !(await safeEqual(env.SESSION_SECRET, password, env.ADMIN_PASSWORD))) return fail();
    const token = await signSession(env, { role: "admin" });
    return json({ role: "admin" }, 200, { "set-cookie": cookieHeader(request, token, SESSION_TTL) });
  }
  const t = found.results[0];
  if (!t || !(await verifyPassword(env, password, t.password_hash))) return fail();
  if (t.status === "pending") throw new HttpError(403, "Your account is waiting for admin approval.");
  if (t.status !== "approved") throw new HttpError(403, "This account is disabled. Please contact the admin.");
  ctx.waitUntil(env.DB.prepare("UPDATE trainers SET last_login=CURRENT_TIMESTAMP WHERE id=?").bind(t.id).run());
  const token = await signSession(env, { role: "trainer", tid: t.id, pv: t.pw_version }, TRAINER_TTL);
  return json({ role: "trainer", trainer: { id: t.id, name: t.name, designation: t.designation, employee_id: t.employee_id } }, 200, { "set-cookie": cookieHeader(request, token, TRAINER_TTL) });
}

async function signup(env, request, ctx) {
  const b = await request.json().catch(() => ({}));
  const name = str(b.name, 80, "Name", { required: true, min: 2 });
  const employeeId = str(b.employee_id, 30, "Employee ID", { required: true, min: 2 });
  const designation = await Desig.checkDesignation(env, "trainer", b.designation, { required: true, bad });
  const password = str(b.password, 100, "Password", { required: true });
  if (!/^[A-Za-z0-9._-]+$/.test(employeeId)) throw bad("Employee ID can only contain letters, numbers, dots, dashes and underscores");
  if (employeeId.toLowerCase() === (env.ADMIN_USERNAME || "admin").toLowerCase() || employeeId.toUpperCase() === "LEGACY") throw bad("This employee ID is reserved");
  checkPassword(password);
  // light abuse guard: 10 sign-ups per 15 min per address
  const ip = request.headers.get("cf-connecting-ip") || "local", since = now() - ATTEMPT_WINDOW, key = `signup:${ip}`;
  const [, cnt] = await env.DB.batch([
    env.DB.prepare("DELETE FROM login_attempts WHERE at < ?").bind(since),
    env.DB.prepare("SELECT COUNT(*) n FROM login_attempts WHERE key=? AND at>=?").bind(key, since),
  ]);
  if (cnt.results[0].n >= 10) throw new HttpError(429, "Too many sign-ups from this device. Try again later.");
  ctx.waitUntil(env.DB.prepare("INSERT INTO login_attempts (key,at) VALUES (?,?)").bind(key, now()).run());
  try {
    await env.DB.prepare("INSERT INTO trainers (employee_id,name,designation,password_hash) VALUES (?,?,?,?)").bind(employeeId, name, designation, await hashPassword(env, password)).run();
  } catch (e) {
    if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, "This employee ID is already registered. Try signing in instead.");
    throw e;
  }
  return json({ ok: true, status: "pending" }, 201);
}

// ---------- questions ----------
async function positionTree(env, positionId) {
  const [pos, secs, items] = await env.DB.batch([
    env.DB.prepare("SELECT id,name FROM positions WHERE id=? AND active=1").bind(positionId),
    env.DB.prepare("SELECT id,title,picker FROM sections WHERE position_id=? AND active=1 ORDER BY sort,id").bind(positionId),
    env.DB.prepare("SELECT i.id,i.section_id,i.kind,i.text FROM items i JOIN sections s ON s.id=i.section_id WHERE s.position_id=? AND s.active=1 AND i.active=1 ORDER BY i.sort,i.id").bind(positionId),
  ]);
  if (!pos.results[0]) throw new HttpError(404, "Position not found");
  const by = new Map(secs.results.map((s) => [s.id, { ...s, items: [] }]));
  for (const it of items.results) by.get(it.section_id)?.items.push({ id: it.id, kind: it.kind, text: it.text });
  return { ...pos.results[0], sections: [...by.values()] };
}

async function listPositions(env) {
  return (await env.DB.prepare(
    `SELECT p.id,p.name,
       (SELECT COUNT(*) FROM sections s WHERE s.position_id=p.id AND s.active=1) sections,
       (SELECT COUNT(*) FROM items i JOIN sections s ON s.id=i.section_id WHERE s.position_id=p.id AND s.active=1 AND i.active=1 AND i.kind='question') questions
     FROM positions p WHERE p.active=1 ORDER BY p.sort,p.id`
  ).all()).results;
}

// ---------- evaluations ----------
const isOwner = (session, ev) => session.role === "admin" || (session.role === "trainer" && ev.trainer_id === session.trainer.id);

// Evaluation detail, with sections/answers. Submitted evaluations keep showing questions that were answered, even if later removed.
async function evaluationDetail(env, session, id) {
  const [evRes, secRes, itemRes, coachRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT e.*, p.name position_name, st.name store_name, st.username store_code, st.area_manager, st.rom, st.region, st.city,
              t.name trainer_name, t.employee_id trainer_employee_id, t.designation trainer_designation, v.started_at visit_started_at, v.status visit_status
       FROM evaluations e JOIN positions p ON p.id=e.position_id JOIN stores st ON st.id=e.store_id
       LEFT JOIN trainers t ON t.id=e.trainer_id LEFT JOIN visits v ON v.id=e.visit_id WHERE e.id=?`
    ).bind(id),
    env.DB.prepare("SELECT id,title,active,picker FROM sections WHERE position_id=(SELECT position_id FROM evaluations WHERE id=?) ORDER BY sort,id").bind(id),
    env.DB.prepare(
      "SELECT i.id,i.section_id,i.kind,i.text,i.active FROM items i JOIN sections s ON s.id=i.section_id WHERE s.position_id=(SELECT position_id FROM evaluations WHERE id=?) ORDER BY i.sort,i.id"
    ).bind(id),
    env.DB.prepare("SELECT id,pct FROM records WHERE module='coaching' AND created_by=(SELECT trainer_id FROM evaluations WHERE id=?1) AND json_extract(data,'$.evaluation_id')=?1 LIMIT 1").bind(id),
  ]);
  const ev = evRes.results[0];
  if (!ev || !isOwner(session, ev)) throw new HttpError(404, "Evaluation not found");

  const stored = JSON.parse(ev.answers_json || "{}");
  const answers = new Map(Object.entries(stored).map(([k, v]) => [+k, { trained: v[0], performed: v[1] }]));
  const skips = new Set(JSON.parse(ev.skips_json || "[]"));
  const submitted = ev.status === "submitted";
  const secs = secRes.results, items = itemRes.results;

  const sections = [];
  for (const s of secs) {
    const mine = items.filter((i) => i.section_id === s.id).filter((i) => {
      if (i.kind !== "question") return i.active && s.active;
      return submitted ? answers.has(i.id) : i.active && s.active;
    });
    if (!mine.some((i) => i.kind === "question")) continue;
    const out = mine.map((i) => ({ id: i.id, kind: i.kind, text: i.text, ...(i.kind === "question" ? { trained: answers.get(i.id)?.trained ?? null, performed: answers.get(i.id)?.performed ?? null } : {}) }));
    const qs = out.filter((i) => i.kind === "question");
    const skipped = skips.has(s.id);
    sections.push({
      id: s.id, title: s.title, picker: s.picker ? 1 : 0, skipped, items: out,
      score: skipped ? null : qs.reduce((n, q) => n + (q.performed === 1 ? 1 : 0), 0),
      max: skipped ? null : qs.length,
    });
  }
  const { answers_json, skips_json, ...rest } = ev;
  return { ...rest, sections, coaching: coachRes.results[0] || null };
}

async function submitEvaluation(env, session, id, body) {
  const ev = await evaluationDetail(env, session, id);
  if (ev.status === "submitted") throw bad("Already submitted");
  const incomplete = [], perSection = [];
  let score = 0, max = 0, trained = 0;
  for (const s of ev.sections) {
    if (s.skipped) continue;
    const qs = s.items.filter((i) => i.kind === "question");
    const open = qs.filter((q) => q.performed === null || q.trained === null).length;
    if (open) incomplete.push(`${s.title} (${open} unanswered)`);
    for (const q of qs) { max++; score += q.performed === 1 ? 1 : 0; trained += q.trained === 1 ? 1 : 0; }
    perSection.push([s.id, qs.filter((q) => q.performed === 1).length, qs.length]);
  }
  if (max === 0) throw bad("Every section is marked not applicable — nothing to score.");
  if (incomplete.length) throw new HttpError(400, `Please answer every question first: ${incomplete.slice(0, 5).join("; ")}${incomplete.length > 5 ? "…" : ""}`);
  const notes = body && body.improvement_notes != null ? str(body.improvement_notes, 2000, "Areas for improvement") || null : null;
  // Two submits racing past the check above must not both write: every statement only acts while the evaluation is still a draft.
  // The batch runs as one transaction, so the section rows go in first (while it is a draft) and the status flip comes last.
  const res = await env.DB.batch([
    ...perSection.map(([sid, sc, mx]) => env.DB.prepare("INSERT OR REPLACE INTO eval_sections (evaluation_id,section_id,score,max) SELECT ?1,?2,?3,?4 WHERE EXISTS (SELECT 1 FROM evaluations WHERE id=?1 AND status='draft')").bind(id, sid, sc, mx)),
    env.DB.prepare("UPDATE evaluations SET status='submitted',score=?,max_score=?,trained_count=?,submitted_at=CURRENT_TIMESTAMP,improvement_notes=COALESCE(?,improvement_notes) WHERE id=? AND status='draft'").bind(score, max, trained, notes, id),
  ]);
  if (!res[res.length - 1].meta.changes) throw bad("Already submitted");   // same answer as the check at the top
  return evaluationDetail(env, session, id);
}

async function saveAnswers(env, session, id, body) {
  // Item ids are not checked against the question list (keeps saves to one query); evaluationDetail/submit only ever read known items.
  const tri = (v) => (v === 1 || v === 0 ? v : null);
  const patch = {};
  let n = 0;
  for (const a of (body.answers || []).slice(0, 500)) {
    if (!Number.isInteger(a.item_id) || a.item_id < 1) continue;
    patch[a.item_id] = [tri(a.trained), tri(a.performed)];
    n++;
  }
  const skips = Array.isArray(body.skip) ? JSON.stringify(body.skip.filter((x) => Number.isInteger(x)).slice(0, 100)) : null;
  const notes = body.improvement_notes != null ? str(body.improvement_notes, 2000, "Areas for improvement") : null;
  const r = await env.DB.prepare(
    `UPDATE evaluations SET answers_json=json_patch(answers_json, ?1), skips_json=COALESCE(?2, skips_json), improvement_notes=COALESCE(?5, improvement_notes)
     WHERE id=?3 AND trainer_id=?4 AND status='draft' AND length(answers_json) < 100000`
  ).bind(JSON.stringify(patch), skips, id, session.trainer.id, notes).run();
  if (!r.meta.changes) throw new HttpError(404, "Evaluation not found, or it is already submitted");
  return { saved: n };
}

// ---------- reports (admin) ----------
// ?1 = from (inclusive), ?2 = to (exclusive), UTC timestamps; either may be NULL = unbounded
// wide = no period chosen (all time). Lists sorted by id then read newest-first instead of walking the whole date index;
// the unary "+" only tells SQLite not to use the date index for this filter (same rows, same result).
const RV = (a = "v", wide = false) => `${wide ? "+" : ""}${a}.started_at >= ?1 AND ${wide ? "+" : ""}${a}.started_at < ?2`;
const RE = (a = "e") => `${a}.status='submitted' AND ${a}.submitted_at >= ?1 AND ${a}.submitted_at < ?2`;

const VISITS_SQL = `SELECT v.id,v.status,v.started_at,v.ended_at,v.notes,v.follow_up,v.follow_up_date,v.trainer_id,
    t.name trainer_name,t.employee_id trainer_employee_id,t.designation trainer_designation,
    st.id store_id,st.name store_name,st.username store_code,st.area_manager,st.rom,st.region,st.city,
    (SELECT json_array(SUM(e.status='submitted'), SUM(e.status='draft'), COUNT(DISTINCT CASE WHEN e.status='submitted' THEN lower(e.staff_name) END),
       SUM(CASE WHEN e.status='submitted' THEN e.score END), SUM(CASE WHEN e.status='submitted' THEN e.max_score END)) FROM evaluations e WHERE e.visit_id=v.id) agg
  FROM visits v JOIN trainers t ON t.id=v.trainer_id JOIN stores st ON st.id=v.store_id`;
// The per-visit counts come back as one small JSON array (one pass over the visit's evaluations instead of five).
const visitRows = (rows) => rows.map(({ agg, ...v }) => {
  const [evals, drafts, staff, sum_score, sum_max] = JSON.parse(agg || "[]");
  return { ...v, evals: evals || 0, drafts: drafts || 0, staff: staff || 0, sum_score: sum_score || 0, sum_max: sum_max || 0 };
});
// Long lists are served in pages of PAGE rows (newest first, ?before=<last id>) so no single response grows with history.
const PAGE = 500;
const beforeId = (url) => { const n = Math.floor(Number(url.searchParams.get("before"))); return n > 0 ? n : Number.MAX_SAFE_INTEGER; };

// Weakest areas / notes look at the latest 2,000 submitted evaluations in the period (date-indexed), so their cost stays small however much data builds up.
// (answers are summed per section first, then the 8 results get their names: looking names up for every answer doubled the reads)
const WEAK_SQL = (extra = "") => `SELECT p.name position, s.title section, x.answered, x.pct
    FROM (SELECT es.section_id, SUM(es.max) answered, ROUND(100.0*SUM(es.score)/SUM(es.max),1) pct
          FROM (SELECT e.id FROM evaluations e WHERE ${RE()} ${extra} ORDER BY e.submitted_at DESC LIMIT 2000) r
          JOIN eval_sections es ON es.evaluation_id=r.id GROUP BY es.section_id HAVING SUM(es.max)>=5 ORDER BY pct ASC LIMIT 8) x
    JOIN sections s ON s.id=x.section_id JOIN positions p ON p.id=s.position_id ORDER BY x.pct ASC`;

const NOTES_SQL = (extra = "") => `SELECT e.id,e.staff_name,e.improvement_notes,e.submitted_at,p.name position,t.name trainer_name,st.name store_name,st.username store_code
    FROM evaluations e JOIN positions p ON p.id=e.position_id JOIN stores st ON st.id=e.store_id LEFT JOIN trainers t ON t.id=e.trainer_id
    WHERE ${RE()} AND e.improvement_notes IS NOT NULL AND e.improvement_notes<>'' ${extra} ORDER BY e.submitted_at DESC LIMIT 12`;

// One pass over the visits and one over the evaluations in the period (indexed by date), grouped; everything else is derived in memory.
// (Per-trainer / per-store correlated sub-queries re-scanned the same rows dozens of times.)
async function aggregate(env, from, to, trainerId = null) {
  const A = [from, to, trainerId];
  const who = "AND (?3 IS NULL OR e.trainer_id=?3)";
  const [trainers, stores, positions, visitAgg, evalAgg, posAgg, weakest, notes, misc, trPosAgg] = await env.DB.batch([
    env.DB.prepare("SELECT id,employee_id,name,designation,status,created_at,approved_at,last_login,last_visit_at FROM trainers WHERE (?1 IS NULL OR id=?1)").bind(trainerId),
    env.DB.prepare("SELECT id,name,username,area_manager,rom,region,city,active,last_visit_at FROM stores WHERE active=1 ORDER BY username COLLATE NOCASE"),   // every active store: a cap here silently dropped stores from the totals and the per-store table
    env.DB.prepare("SELECT id,name FROM positions WHERE active=1 ORDER BY sort,id"),
    env.DB.prepare(`SELECT v.trainer_id, v.store_id, COUNT(*) n FROM visits v WHERE ${RV()} AND (?3 IS NULL OR v.trainer_id=?3) GROUP BY v.trainer_id, v.store_id`).bind(...A),
    // grouped by (trainer, store) — at most trainers x stores rows — so the Worker's own loop stays tiny
    env.DB.prepare(`SELECT e.trainer_id, e.store_id, COUNT(*) n, SUM(e.score) sc, SUM(e.max_score) mx, SUM(e.trained_count) tr, COUNT(DISTINCT lower(e.staff_name)) staff
                    FROM evaluations e WHERE ${RE()} ${who} GROUP BY e.trainer_id, e.store_id`).bind(...A),
    // per position: people verified (a person = name at a store), training received, fully trained, strong / needs coaching
    env.DB.prepare(`SELECT e.position_id, COUNT(*) n, SUM(e.score) sc, SUM(e.max_score) mx, SUM(e.trained_count) tr,
                      COUNT(DISTINCT e.store_id || '|' || lower(trim(e.staff_name))) staff, COUNT(DISTINCT e.store_id) stores,
                      SUM(CASE WHEN e.trained_count >= e.max_score THEN 1 ELSE 0 END) full_trained,
                      SUM(CASE WHEN e.score * 100 >= 85 * e.max_score THEN 1 ELSE 0 END) strong,
                      SUM(CASE WHEN e.score * 100 < 65 * e.max_score THEN 1 ELSE 0 END) low
                    FROM evaluations e WHERE ${RE()} ${who} GROUP BY e.position_id`).bind(...A),
    env.DB.prepare(WEAK_SQL(who)).bind(...A),
    env.DB.prepare(NOTES_SQL(who)).bind(...A),
    env.DB.prepare("SELECT (SELECT COUNT(*) FROM trainers WHERE status='pending') pending, (SELECT COUNT(*) FROM trainers WHERE status='approved') approved, (SELECT COUNT(*) FROM evaluations WHERE status='draft') drafts"),
    // verification by trainer and position: evaluations, people and average score for each pair
    env.DB.prepare(`SELECT e.trainer_id, e.position_id, COUNT(*) n, SUM(e.score) sc, SUM(e.max_score) mx, COUNT(DISTINCT e.store_id || '|' || lower(trim(e.staff_name))) staff
                    FROM evaluations e WHERE ${RE()} ${who} GROUP BY e.trainer_id, e.position_id`).bind(...A),
  ]);

  const T = new Map(trainers.results.map((t) => [t.id, { ...t, last_visit: t.last_visit_at, visits: 0, stores: new Set(), evaluations: 0, staff_evaluated: 0, sum_score: 0, sum_max: 0, sum_trained: 0 }]));
  const S = new Map(stores.results.map((x) => [x.id, { ...x, last_visit: x.last_visit_at, visits: 0, evaluations: 0, sum_score: 0, sum_max: 0 }]));
  const P = new Map(positions.results.map((x) => [x.id, { id: x.id, name: x.name, evaluations: 0, sc: 0, mx: 0, tr: 0, staff: 0, stores: 0, full_trained: 0, strong: 0, low: 0 }]));
  const tot = { visits: 0, evaluations: 0, sc: 0, mx: 0, tr: 0 };
  for (const r of visitAgg.results) {
    tot.visits += r.n;
    const t = T.get(r.trainer_id); if (t) { t.visits += r.n; t.stores.add(r.store_id); }
    const st = S.get(r.store_id); if (st) st.visits += r.n;
  }
  for (const r of evalAgg.results) {
    tot.evaluations += r.n; tot.sc += r.sc || 0; tot.mx += r.mx || 0; tot.tr += r.tr || 0;
    const t = T.get(r.trainer_id); if (t) { t.evaluations += r.n; t.staff_evaluated += r.staff; t.sum_score += r.sc || 0; t.sum_max += r.mx || 0; t.sum_trained += r.tr || 0; }
    const st = S.get(r.store_id); if (st) { st.evaluations += r.n; st.sum_score += r.sc || 0; st.sum_max += r.mx || 0; }
  }
  for (const r of posAgg.results) { const p = P.get(r.position_id); if (p) { p.evaluations += r.n; p.sc += r.sc || 0; p.mx += r.mx || 0; p.tr += r.tr || 0; p.staff += r.staff || 0; p.stores += r.stores || 0; p.full_trained += r.full_trained || 0; p.strong += r.strong || 0; p.low += r.low || 0; } }
  const r1 = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
  const byStore = [...S.values()];
  return {
    totals: {
      stores: byStore.length, trainers: misc.results[0].approved, pending: misc.results[0].pending, drafts: misc.results[0].drafts,
      visits: tot.visits, stores_visited: byStore.filter((x) => x.visits > 0).length, evaluations: tot.evaluations,
      avg_pct: r1(tot.sc, tot.mx), trained_pct: r1(tot.tr, tot.mx), score: tot.sc, max: tot.mx, trained: tot.tr,
    },
    byTrainer: [...T.values()].map(({ stores: set, last_visit_at, ...t }) => ({ ...t, stores_visited: set.size })),
    byPosition: [...P.values()].map((p) => ({ id: p.id, name: p.name, evaluations: p.evaluations, avg_pct: r1(p.sc, p.mx), trained_pct: r1(p.tr, p.mx), staff: p.staff, stores: p.stores, full_trained: p.full_trained, strong: p.strong, low: p.low })),
    byTrainerPosition: trPosAgg.results.map((r) => ({ trainer_id: r.trainer_id, position_id: r.position_id, evaluations: r.n, staff: r.staff, score: r.sc || 0, max: r.mx || 0, avg_pct: r1(r.sc || 0, r.mx || 0) })),
    byStore, weakest: weakest.results, notes: notes.results,
  };
}

async function summary(env, from, to) {
  return aggregate(env, from, to);
}

async function trainerDetail(env, id, from, to) {
  const [agg, visits] = await Promise.all([
    aggregate(env, from, to, id),
    env.DB.prepare(`${VISITS_SQL} WHERE v.trainer_id=?3 AND ${RV()} ORDER BY v.id DESC LIMIT 1000`).bind(from, to, id).all(),
  ]);
  if (!agg.byTrainer[0]) throw new HttpError(404, "Trainer not found");
  return { trainer: agg.byTrainer[0], visits: visitRows(visits.results), weakest: agg.weakest, notes: agg.notes, storesTotal: agg.totals.stores };
}

// ----- admin: ordering -----
async function move(env, table, id, dir, scopeCol) {
  const row = await env.DB.prepare(`SELECT id,sort,${scopeCol} scope FROM ${table} WHERE id=?`).bind(id).first();
  if (!row) throw new HttpError(404, "Not found");
  const op = dir === "up" ? "<" : ">";
  const order = dir === "up" ? "DESC" : "ASC";
  const nb = await env.DB.prepare(`SELECT id,sort FROM ${table} WHERE ${scopeCol}=? AND active=1 AND (sort ${op} ? OR (sort = ? AND id ${op} ?)) ORDER BY sort ${order}, id ${order} LIMIT 1`).bind(row.scope, row.sort, row.sort, row.id).first();
  if (!nb) return { moved: false };
  // Give distinct sort values then swap, so equal sorts never stall.
  const a = row.sort === nb.sort ? (dir === "up" ? nb.sort - 1 : nb.sort + 1) : nb.sort;
  await env.DB.batch([
    env.DB.prepare(`UPDATE ${table} SET sort=? WHERE id=?`).bind(a, row.id),
    env.DB.prepare(`UPDATE ${table} SET sort=? WHERE id=?`).bind(row.sort, nb.id),
  ]);
  return { moved: true };
}

async function nextSort(env, table, col, val) {
  const r = await env.DB.prepare(`SELECT COALESCE(MAX(sort),0)+1 n FROM ${table} WHERE ${col}=?`).bind(val).first();
  return r.n;
}

const STORE_FIELDS = (b) => ({
  name: b.name != null ? str(b.name, 120, "Store name", { required: true }) : null,
  code: b.code != null ? str(b.code, 40, "Store ID").replace(/\s+/g, "").toUpperCase() : null,
  area_manager: b.area_manager != null ? str(b.area_manager, 80, "Area manager") : null,
  rom: b.rom != null ? str(b.rom, 80, "ROM") : null,
  region: b.region != null ? str(b.region, 80, "Region") : null,
  city: b.city != null ? str(b.city, 80, "City") : null,
});

// ---------- router ----------
async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;
  if (method !== "GET" && method !== "HEAD" && !(request.headers.get("content-type") || "").includes("application/json")) throw bad("Expected JSON");
  let m;

  if (path.startsWith("/api/backup-file/") && method === "GET") { const r = await backupFileRoute(path, env); if (r) return r; throw new HttpError(404, "Not found"); }
  if (path === "/api/designations" && method === "GET") return Desig.publicList(env, url, json);
  if (path.startsWith("/api/quiz/")) { const r = await lmsPublic({ path, method, request, env, ctx, bad, HttpError, json, str }); if (r) return r; throw new HttpError(404, "Not found"); }
  if (path === "/api/login" && method === "POST") return login(env, request, ctx);
  if (path === "/api/signup" && method === "POST") return signup(env, request, ctx);
  if (path === "/api/logout" && method === "POST") return json({ ok: true }, 200, { "set-cookie": cookieHeader(request, "", 0) });

  const session = await readSession(env, request);
  // features: switches set per Worker (LMS_UPLOAD=1 turns on the LMS upload tab; it is on for the test site only until approved)
  if (path === "/api/me") return json(session ? { role: session.role, trainer: session.trainer || null, features: { lmsUpload: env.LMS_UPLOAD === "1" } } : { role: null });
  if (!session) throw new HttpError(401, "Please sign in");
  const isAdmin = session.role === "admin";
  const needAdmin = () => { if (!isAdmin) throw new HttpError(403, "Admin only"); };
  const needTrainer = () => { if (isAdmin) throw new HttpError(403, "This action is done from a trainer account"); };
  const body = () => request.json().catch(() => { throw bad("Invalid JSON"); });
  // No period = all time. Open-ended bounds are filled in (instead of "?1 IS NULL OR ...") so SQLite can use the date indexes:
  // "x IS NULL OR col >= x" makes it scan the whole table, which would grow the reads with every month of history.
  const from = ts(url.searchParams.get("from")) || T_MIN, to = ts(url.searchParams.get("to")) || T_MAX;
  const wide = from === T_MIN && to === T_MAX;

  // --- onboarding / NPD / coaching / people development / store visit reports ---
  if (/^\/api\/(modules|records|coaching|home|sv|npd-products)(\/|$)/.test(path)) {
    const r = await moduleRoutes({ path, method, url, env, session, isAdmin, from, to, wide, page: PAGE, before: beforeId(url), body, bad, HttpError, json, str, evaluation: (id) => evaluationDetail(env, session, id) });
    if (r) return r;
  }

  // --- verification by topic (read-only): which topics (form sections) were verified, by whom, for how many staff, how well ---
  // Admin: everyone, or ?trainer=<id>. Trainer: always only their own. Skipped / not-applicable sections have no result row, so they never count.
  if (path === "/api/verify/topics" && method === "GET") {
    const tid = isAdmin ? (Math.floor(Number(url.searchParams.get("trainer"))) || null) : session.trainer.id;
    const A = [from, to, tid];
    // One pass over the answers, grouped by trainer and topic; the per-topic totals and the trainer list are added up from it
    // (three separate passes, each looking up names for every answer, used ~15k reads per call; this uses ~9k)
    const [cells, catalog] = await env.DB.batch([
      env.DB.prepare(`SELECT x.trainer_id, t.name trainer_name, x.section_id, s.title, p.id position_id, p.name position, x.n, x.sc, x.mx
        FROM (SELECT e.trainer_id, es.section_id, COUNT(*) n, SUM(es.score) sc, SUM(es.max) mx FROM evaluations e JOIN eval_sections es ON es.evaluation_id=e.id
              WHERE ${RE()} AND (?3 IS NULL OR e.trainer_id=?3) GROUP BY e.trainer_id, es.section_id) x
        JOIN sections s ON s.id=x.section_id JOIN positions p ON p.id=s.position_id LEFT JOIN trainers t ON t.id=x.trainer_id`).bind(...A),
      // every active topic of the positions this trainer (or anyone) evaluated in the period: lets the page show topics not verified yet
      env.DB.prepare(`SELECT s.id section_id, s.title, p.id position_id, p.name position, s.sort FROM sections s JOIN positions p ON p.id=s.position_id
                      WHERE s.active=1 AND p.active=1 AND p.id IN (SELECT DISTINCT e.position_id FROM evaluations e WHERE ${RE()} AND (?3 IS NULL OR e.trainer_id=?3))
                      AND EXISTS (SELECT 1 FROM items i WHERE i.section_id=s.id AND i.active=1 AND i.kind='question') ORDER BY p.sort, s.sort`).bind(...A),
    ]);
    const r1 = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
    const bySec = new Map(), names = new Map();
    for (const c of cells.results) {
      if (c.trainer_id != null) names.set(c.trainer_id, c.trainer_name);
      const t = bySec.get(c.section_id) || { section_id: c.section_id, title: c.title, position_id: c.position_id, position: c.position, staff: 0, trainers: 0, sc: 0, mx: 0 };
      t.staff += c.n; t.trainers += 1; t.sc += c.sc || 0; t.mx += c.mx || 0; bySec.set(c.section_id, t);
    }
    return json({
      topics: [...bySec.values()].map((t) => ({ ...t, pct: r1(t.sc, t.mx) })),
      matrix: cells.results.map((m) => ({ trainer_id: m.trainer_id, section_id: m.section_id, n: m.n, sc: m.sc, mx: m.mx, pct: r1(m.sc, m.mx) })),
      trainers: [...names].map(([id, name]) => ({ id, name })).sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base" })),
      catalog: catalog.results,
    });
  }

  // --- dashboard charts (read-only): weekly trend, per-store scores, weakest areas, coaching topics, workshop per trainer ---
  if (path === "/api/home/charts" && method === "GET") {
    const tid = isAdmin ? null : session.trainer.id;
    const A = [from, to, tid];
    const wk = (col) => `date(${col}, 'weekday 6', '-6 days')`;            // week starting Sunday (Sunday–Saturday)
    const [trendEv, trendSv, trendRec, stores, evStore, svStore, visStore, weakest, topics, workshop] = await env.DB.batch([
      env.DB.prepare(`SELECT ${wk("e.submitted_at")} wk, COUNT(*) n, SUM(e.score) sc, SUM(e.max_score) mx FROM evaluations e WHERE ${RE()} AND (?3 IS NULL OR e.trainer_id=?3) GROUP BY wk ORDER BY wk`).bind(...A),
      env.DB.prepare(`SELECT ${wk("r.created_at")} wk, COUNT(r.overall_score) n, SUM(r.overall_score) sm FROM sv_reports r WHERE r.created_at >= ?1 AND r.created_at < ?2 AND (?3 IS NULL OR r.trainer_id=?3) GROUP BY wk ORDER BY wk`).bind(...A),
      env.DB.prepare(`SELECT ${wk("r.created_at")} wk, COUNT(r.pct) n, SUM(r.pct) sm FROM records r WHERE r.created_at >= ?1 AND r.created_at < ?2 AND (?3 IS NULL OR r.created_by=?3) GROUP BY wk ORDER BY wk`).bind(...A),
      env.DB.prepare("SELECT id, username code, name, region, area_manager FROM stores WHERE active=1"),
      env.DB.prepare(`SELECT e.store_id, COUNT(*) n, SUM(e.score) sc, SUM(e.max_score) mx FROM evaluations e WHERE ${RE()} AND (?3 IS NULL OR e.trainer_id=?3) GROUP BY e.store_id`).bind(...A),
      env.DB.prepare(`SELECT r.store_id, COUNT(r.overall_score) n, SUM(r.overall_score) sm FROM sv_reports r WHERE r.created_at >= ?1 AND r.created_at < ?2 AND (?3 IS NULL OR r.trainer_id=?3) GROUP BY r.store_id`).bind(...A),
      env.DB.prepare(`SELECT v.store_id, COUNT(*) n FROM visits v WHERE ${RV()} AND (?3 IS NULL OR v.trainer_id=?3) GROUP BY v.store_id`).bind(...A),
      env.DB.prepare(WEAK_SQL("AND (?3 IS NULL OR e.trainer_id=?3)")).bind(...A),
      env.DB.prepare(`SELECT json_extract(r.data,'$.topic') topic, COUNT(*) n, ROUND(AVG(r.pct),1) avg FROM records r WHERE r.module='coaching' AND r.created_at >= ?1 AND r.created_at < ?2 AND (?3 IS NULL OR r.created_by=?3) GROUP BY lower(trim(json_extract(r.data,'$.topic'))) ORDER BY n DESC LIMIT 10`).bind(...A),
      env.DB.prepare(`SELECT w.trainer_id tid, COUNT(*) n FROM workshop_entries w WHERE w.created_at >= ?1 AND w.created_at < ?2 AND (?3 IS NULL OR w.trainer_id=?3) GROUP BY w.trainer_id`).bind(...A),
    ]);
    const weeks = new Map();
    const W = (k) => { if (!weeks.has(k)) weeks.set(k, { wk: k, ver: null, sv: null, rec: null, n_ver: 0, n_sv: 0, n_rec: 0 }); return weeks.get(k); };
    const r1 = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
    for (const r of trendEv.results) { const w = W(r.wk); w.ver = r1(r.sc, r.mx); w.n_ver = r.n; }
    for (const r of trendSv.results) if (r.n) { const w = W(r.wk); w.sv = Math.round((10 * r.sm) / r.n) / 10; w.n_sv = r.n; }
    for (const r of trendRec.results) if (r.n) { const w = W(r.wk); w.rec = Math.round((10 * r.sm) / r.n) / 10; w.n_rec = r.n; }
    const ev = new Map(evStore.results.map((r) => [r.store_id, r])), sv = new Map(svStore.results.map((r) => [r.store_id, r])), vi = new Map(visStore.results.map((r) => [r.store_id, r.n]));
    return json({
      trend: [...weeks.values()].sort((a, b) => a.wk.localeCompare(b.wk)),
      stores: stores.results.map((s) => ({ ...s, visits: vi.get(s.id) || 0, evals: ev.get(s.id)?.n || 0, ev_pct: ev.get(s.id) ? r1(ev.get(s.id).sc, ev.get(s.id).mx) : null,
        sv_n: sv.get(s.id)?.n || 0, sv_pct: sv.get(s.id)?.n ? Math.round((10 * sv.get(s.id).sm) / sv.get(s.id).n) / 10 : null })),
      weakest: weakest.results, topics: topics.results.filter((t) => t.topic), workshop: workshop.results,
    });
  }

  // --- LMS quizzes (admin writes them, trainers run them by QR code) ---
  if (path === "/api/lms-reminders" || path === "/api/lms-reminders/preview") { const r = await lmsReminderRoutes({ path, method, env, isAdmin, body, bad, HttpError, json, str }); if (r) return r; throw new HttpError(404, "Not found"); }
  if (path.startsWith("/api/lms/") || path.startsWith("/api/admin/lms/")) { const r = await lmsRoutes({ path, method, url, env, session, isAdmin, body, bad, HttpError, json, str, from, to }); if (r) return r; throw new HttpError(404, "Not found"); }
  // --- workshop / projects (own table; not part of any dashboard) ---
  if (path === "/api/workshop" || path.startsWith("/api/workshop/")) return workshopRoutes({ path, method, url, env, session, isAdmin, body, bad, HttpError, json, str });

  // --- shared reads ---
  if (path === "/api/positions" && method === "GET") return json(await listPositions(env));
  if ((m = path.match(/^\/api\/positions\/(\d+)$/)) && method === "GET") return json(await positionTree(env, +m[1]));

  // --- stores (read-only list for the dropdown) ---
  if (path === "/api/stores" && method === "GET") {
    const [st, mine] = await env.DB.batch([
      env.DB.prepare("SELECT id,username code,name,region,city,area_manager,rom FROM stores WHERE active=1 ORDER BY name COLLATE NOCASE"),
      env.DB.prepare("SELECT store_id, COUNT(*) n, MAX(started_at) last_at FROM visits WHERE trainer_id=?1 GROUP BY store_id").bind(isAdmin ? null : session.trainer.id),
    ]);
    const by = new Map(mine.results.map((r) => [r.store_id, r]));
    return json(st.results.map((x) => ({ ...x, my_visits: by.get(x.id)?.n || 0, my_last_visit: by.get(x.id)?.last_at || null })));
  }
  if (path === "/api/my/stats" && method === "GET") {
    needTrainer();
    const [v, e] = await env.DB.batch([
      // last 30 days only (date-indexed), so the home page stays cheap however long someone has been visiting
      env.DB.prepare("SELECT COUNT(*) visits, COUNT(DISTINCT store_id) stores FROM visits WHERE trainer_id=? AND started_at >= datetime('now','-30 days')").bind(session.trainer.id),
      env.DB.prepare("SELECT COUNT(*) evaluations, COALESCE(SUM(score),0) sum_score, COALESCE(SUM(max_score),0) sum_max FROM evaluations WHERE trainer_id=? AND status='submitted' AND submitted_at >= datetime('now','-30 days')").bind(session.trainer.id),
    ]);
    return json({ ...v.results[0], ...e.results[0] });
  }
  if ((m = path.match(/^\/api\/stores\/(\d+)\/staff$/)) && method === "GET") {
    return json((await env.DB.prepare(
      `SELECT staff_name name, MAX(staff_code) code, position_id, COUNT(*) times, MAX(created_at) last_at
       FROM evaluations WHERE store_id=? GROUP BY lower(staff_name), position_id ORDER BY last_at DESC LIMIT 300`
    ).bind(+m[1]).all()).results);
  }

  // --- visits ---
  if (path === "/api/visits" && method === "GET") {
    const tid = isAdmin ? (url.searchParams.get("trainer") ? +url.searchParams.get("trainer") : null) : session.trainer.id;
    const more = url.searchParams.get("all") === "1";
    const limit = more ? PAGE : isAdmin ? 300 : 60;   // newest first; older rows load on request, a page at a time (keeps every response small)
    return json(visitRows((await env.DB.prepare(`${VISITS_SQL} WHERE (?3 IS NULL OR v.trainer_id=?3) AND ${RV("v", wide)} AND v.id < ?4 ORDER BY v.id DESC LIMIT ${limit}`).bind(from, to, tid, beforeId(url)).all()).results));
  }
  if (path === "/api/visits" && method === "POST") {
    needTrainer();
    const b = await body();
    const store = await env.DB.prepare("SELECT id FROM stores WHERE id=? AND active=1").bind(+b.store_id).first();
    if (!store) throw bad("Choose a store");
    // continue an open visit to the same store (same shift) instead of creating a duplicate
    const open = await env.DB.prepare("SELECT id FROM visits WHERE trainer_id=? AND store_id=? AND status='open' AND started_at >= datetime('now','-18 hours') ORDER BY id DESC LIMIT 1").bind(session.trainer.id, store.id).first();
    if (open) return json({ id: open.id, existing: true });
    const [r] = await env.DB.batch([
      env.DB.prepare("INSERT INTO visits (trainer_id,store_id) VALUES (?,?)").bind(session.trainer.id, store.id),
      env.DB.prepare("UPDATE trainers SET last_visit_at=CURRENT_TIMESTAMP WHERE id=?").bind(session.trainer.id),
      env.DB.prepare("UPDATE stores SET last_visit_at=CURRENT_TIMESTAMP WHERE id=?").bind(store.id),
    ]);
    return json({ id: r.meta.last_row_id }, 201);
  }
  if ((m = path.match(/^\/api\/visits\/(\d+)$/))) {
    const id = +m[1];
    if (method === "GET") {
      const [v, evs, staff, coach, weak] = await env.DB.batch([
        env.DB.prepare(`${VISITS_SQL} WHERE v.id=?`).bind(id),
        env.DB.prepare(
          `SELECT e.id,e.staff_name,e.staff_code,e.status,e.score,e.max_score,e.trained_count,e.submitted_at,e.created_at,e.improvement_notes,p.name position_name
           FROM evaluations e JOIN positions p ON p.id=e.position_id WHERE e.visit_id=? ORDER BY e.id`).bind(id),
        // people already evaluated at this store, to suggest names (and their usual position) when adding staff
        env.DB.prepare(
          `SELECT staff_name name, MAX(staff_code) code, position_id, MAX(created_at) last_at FROM evaluations
           WHERE store_id=(SELECT store_id FROM visits WHERE id=?) GROUP BY lower(staff_name), position_id ORDER BY last_at DESC LIMIT 300`).bind(id),
        // coaching needs raised in this visit (they live in the Coaching tab)
        env.DB.prepare(`SELECT id, name, emp_id, pct, json_extract(data,'$.topic') topic, json_extract(data,'$.details') details, json_extract(data,'$.evaluation_id') evaluation_id, created_at FROM records WHERE module='coaching' AND json_extract(data,'$.visit_id')=? ORDER BY id`).bind(id),
        // the weakest topics of each evaluation in this visit, to suggest what coaching is needed
        env.DB.prepare(`SELECT es.evaluation_id, s.title, es.score, es.max FROM eval_sections es JOIN sections s ON s.id=es.section_id JOIN evaluations e ON e.id=es.evaluation_id
           WHERE e.visit_id=? AND e.status='submitted' AND es.max > 0 AND es.score < es.max ORDER BY es.evaluation_id, 1.0*es.score/es.max`).bind(id),
      ]);
      const visit = visitRows(v.results)[0];
      if (!visit || (!isAdmin && visit.trainer_id !== session.trainer.id)) throw new HttpError(404, "Visit not found");
      const gaps = new Map();
      for (const w of weak.results) { if (!gaps.has(w.evaluation_id)) gaps.set(w.evaluation_id, []); gaps.get(w.evaluation_id).push({ title: w.title, pct: Math.round((1000 * w.score) / w.max) / 10 }); }
      return json({ visit, evaluations: evs.results.map((e) => ({ ...e, gaps: (gaps.get(e.id) || []).slice(0, 3) })), staff: staff.results, coaching: coach.results });
    }
    const own = await env.DB.prepare("SELECT trainer_id,store_id,status FROM visits WHERE id=?").bind(id).first();
    if (!own || (!isAdmin && own.trainer_id !== session.trainer.id)) throw new HttpError(404, "Visit not found");
    if (method === "PATCH") {
      const b = await body();
      const fu = b.follow_up ? 1 : 0;
      await env.DB.prepare("UPDATE visits SET notes=?, follow_up=?, follow_up_date=? WHERE id=?")
        .bind(str(b.notes, 3000, "Notes") || null, fu, fu ? day(b.follow_up_date) : null, id).run();
      return json({ ok: true });
    }
    if (method === "DELETE") {
      const { n } = await env.DB.prepare("SELECT COUNT(*) n FROM evaluations WHERE visit_id=? AND status='submitted'").bind(id).first();
      if (!isAdmin && n) throw new HttpError(403, "This visit has submitted evaluations. Ask an admin to remove it.");
      await env.DB.batch([
        env.DB.prepare("DELETE FROM eval_sections WHERE evaluation_id IN (SELECT id FROM evaluations WHERE visit_id=?)").bind(id),
        env.DB.prepare("DELETE FROM evaluations WHERE visit_id=?").bind(id),
        env.DB.prepare("DELETE FROM visits WHERE id=?").bind(id),
        env.DB.prepare("UPDATE trainers SET last_visit_at=(SELECT MAX(started_at) FROM visits WHERE trainer_id=trainers.id) WHERE id=?").bind(own.trainer_id),
        env.DB.prepare("UPDATE stores SET last_visit_at=(SELECT MAX(started_at) FROM visits WHERE store_id=stores.id) WHERE id=?").bind(own.store_id),
      ]);
      return json({ ok: true });
    }
  }
  // coaching given on the spot during a Verification visit: becomes a Coaching record of the visiting trainer (done, with its verification %)
  if ((m = path.match(/^\/api\/visits\/(\d+)\/coaching$/)) && method === "POST") {
    const id = +m[1];
    const v = await env.DB.prepare(`SELECT v.trainer_id, t.name trainer_name, s.username code, s.name store, s.area_manager, s.rom, s.city, s.region
      FROM visits v JOIN trainers t ON t.id=v.trainer_id JOIN stores s ON s.id=v.store_id WHERE v.id=?`).bind(id).first();
    if (!v || (!isAdmin && v.trainer_id !== session.trainer.id)) throw new HttpError(404, "Visit not found");
    const b = await body();
    const name = str(b.name, 120, "Employee name", { required: true }), topic = str(b.topic, 120, "Coaching topic", { required: true });
    const pctV = b.pct === "" || b.pct == null ? NaN : Number(b.pct);
    if (!Number.isFinite(pctV) || pctV < 0 || pctV > 100) throw bad("Verification % after coaching must be a number from 0 to 100");
    const d = Object.fromEntries(Object.entries({ branch: `${v.code} · ${v.store}`, am: v.area_manager, rom: v.rom, city: v.city, region: v.region, topic, details: str(b.details, 1000, "Coaching given"), visit_id: id })
      .filter(([, x]) => x !== "" && x != null));
    const r = await env.DB.prepare("INSERT INTO records (module,kind,emp_id,name,pct,data,created_by,created_by_name) VALUES ('coaching','',?,?,?,?,?,?)")
      .bind(str(b.emp_id, 40, "Employee ID") || null, name, Math.round(pctV * 10) / 10, JSON.stringify(d), v.trainer_id, v.trainer_name).run();
    return json({ id: r.meta.last_row_id }, 201);
  }
  if ((m = path.match(/^\/api\/visits\/(\d+)\/finish$/)) && method === "POST") {
    needTrainer();
    const id = +m[1];
    const [v, d] = await env.DB.batch([
      env.DB.prepare("SELECT status FROM visits WHERE id=? AND trainer_id=?").bind(id, session.trainer.id),
      env.DB.prepare("SELECT COUNT(*) n FROM evaluations WHERE visit_id=? AND status='draft'").bind(id),
    ]);
    if (!v.results[0]) throw new HttpError(404, "Visit not found");
    if (d.results[0].n) throw bad(`Finish or delete the ${d.results[0].n} unsubmitted evaluation${d.results[0].n === 1 ? "" : "s"} first`);
    const b = await request.json().catch(() => ({}));
    const fu = b.follow_up ? 1 : 0;
    await env.DB.prepare("UPDATE visits SET status='completed', ended_at=COALESCE(ended_at,CURRENT_TIMESTAMP), notes=COALESCE(?,notes), follow_up=?, follow_up_date=? WHERE id=?")
      .bind(b.notes != null ? str(b.notes, 3000, "Notes") || null : null, fu, fu ? day(b.follow_up_date) : null, id).run();
    return json({ ok: true });
  }

  // --- evaluations ---
  // staff evaluated for one position in the period (same rules as the dashboard: submitted, by submission date), newest first, paged
  if (path === "/api/evals" && method === "GET" && url.searchParams.get("position")) {
    const pos = Math.floor(Number(url.searchParams.get("position"))) || 0;
    return json((await env.DB.prepare(
      `SELECT e.id,e.staff_name,e.staff_code,e.score,e.max_score,e.trained_count,e.submitted_at,e.store_id,st.name store_name,st.username store_code,t.name trainer_name
       FROM evaluations e JOIN stores st ON st.id=e.store_id LEFT JOIN trainers t ON t.id=e.trainer_id
       WHERE e.position_id=?4 AND (?2 IS NULL OR e.trainer_id=?2) AND e.status='submitted' AND e.submitted_at >= ?1 AND e.submitted_at < ?3 AND e.id < ?5
       ORDER BY e.id DESC LIMIT ${PAGE}`
    ).bind(from, isAdmin ? null : session.trainer.id, to, pos, beforeId(url)).all()).results);
  }
  if (path === "/api/evals" && method === "GET") {
    const full = url.searchParams.get("full") === "1";
    return json((await env.DB.prepare(
      `SELECT e.id,e.staff_name,e.staff_code,e.status,e.score,e.max_score,e.trained_count,e.created_at,e.submitted_at,${full ? "e.improvement_notes" : "substr(e.improvement_notes,1,200) improvement_notes"},e.position_id,e.visit_id,e.trainer_id,p.name position_name,
              st.id store_id,st.name store_name,st.username store_code,st.area_manager,st.rom,st.region,st.city,t.name trainer_name,t.employee_id trainer_employee_id
       FROM evaluations e JOIN positions p ON p.id=e.position_id JOIN stores st ON st.id=e.store_id LEFT JOIN trainers t ON t.id=e.trainer_id
       WHERE (?2 IS NULL OR e.trainer_id=?2) AND ${wide ? "+" : ""}e.created_at >= ?1 AND ${wide ? "+" : ""}e.created_at < ?3 AND e.id < ?4 ORDER BY e.id DESC LIMIT ${full || url.searchParams.get("all") === "1" ? PAGE : 300}`
    ).bind(from, isAdmin ? null : session.trainer.id, to, beforeId(url)).all()).results);
  }
  if (path === "/api/evals" && method === "POST") {
    needTrainer();
    const b = await body();
    const r = await env.DB.prepare(
      `INSERT INTO evaluations (store_id,position_id,staff_name,staff_code,visit_id,trainer_id,evaluator)
       SELECT v.store_id,p.id,?1,?2,v.id,v.trainer_id,?3 FROM visits v, positions p WHERE v.id=?4 AND v.trainer_id=?5 AND v.status='open' AND p.id=?6 AND p.active=1`
    ).bind(str(b.staff_name, 100, "Staff name", { required: true }), str(b.staff_code, 40, "Staff ID") || null, session.trainer.name, +b.visit_id, session.trainer.id, +b.position_id).run();
    if (!r.meta.changes) throw bad("This visit is finished or the position is not valid");
    // drinks are picked per evaluation: start with every drink excluded
    await env.DB.prepare("UPDATE evaluations SET skips_json=(SELECT COALESCE(json_group_array(id),'[]') FROM sections WHERE position_id=?1 AND active=1 AND picker=1) WHERE id=?2").bind(+b.position_id, r.meta.last_row_id).run();
    return json({ id: r.meta.last_row_id }, 201);
  }
  if ((m = path.match(/^\/api\/evals\/(\d+)$/))) {
    const id = +m[1];
    if (method === "GET") return json(await evaluationDetail(env, session, id));
    if (method === "DELETE") {
      const ev = await env.DB.prepare("SELECT trainer_id,status FROM evaluations WHERE id=?").bind(id).first();
      if (!ev || !isOwner(session, ev)) throw new HttpError(404, "Not found");
      if (!isAdmin && ev.status !== "draft") throw new HttpError(403, "Only drafts can be deleted. Ask an admin to remove a submitted evaluation.");
      await env.DB.batch([
        env.DB.prepare("DELETE FROM eval_sections WHERE evaluation_id=?").bind(id),
        env.DB.prepare("DELETE FROM evaluations WHERE id=?").bind(id),
      ]);
      return json({ ok: true });
    }
  }
  if ((m = path.match(/^\/api\/evals\/(\d+)\/answers$/)) && method === "PUT") { needTrainer(); return json(await saveAnswers(env, session, +m[1], await body())); }
  if ((m = path.match(/^\/api\/evals\/(\d+)\/meta$/)) && method === "PATCH") {
    needTrainer();
    const b = await body();
    const r = await env.DB.prepare("UPDATE evaluations SET staff_name=?,staff_code=?,improvement_notes=? WHERE id=? AND trainer_id=? AND status='draft'")
      .bind(str(b.staff_name, 100, "Staff name", { required: true }), str(b.staff_code, 40, "Staff ID") || null, str(b.improvement_notes, 2000, "Areas for improvement") || null, +m[1], session.trainer.id).run();
    if (!r.meta.changes) throw new HttpError(404, "Not found");
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/evals\/(\d+)\/submit$/)) && method === "POST") {
    needTrainer();
    return json(await submitEvaluation(env, session, +m[1], await request.json().catch(() => ({}))));
  }

  // --- admin-only ---
  if (!path.startsWith("/api/admin/")) throw new HttpError(404, "Not found");
  needAdmin();

  if (path === "/api/admin/summary" && method === "GET") return json(await summary(env, from, to));
  // visit coverage and repeats: where trainers keep going back, who is evaluated again and again, and which stores get no visit
  if (path === "/api/admin/coverage" && method === "GET") {
    const A = [from, to];
    const P = "e.store_id || '|' || lower(trim(e.staff_name))";
    const [stores, pairs, staff, trainers, evStore] = await env.DB.batch([
      env.DB.prepare(`SELECT s.id, s.username code, s.name, s.region, s.city, s.area_manager, s.last_visit_at,
          COUNT(v.id) visits, COUNT(DISTINCT v.trainer_id) trainers, MAX(v.started_at) last_in_period
        FROM stores s LEFT JOIN visits v ON v.store_id=s.id AND ${RV()} WHERE s.active=1 GROUP BY s.id`).bind(...A),
      // the same trainer at the same store more than once
      env.DB.prepare(`SELECT v.trainer_id, t.name trainer, v.store_id, s.username code, s.name store, COUNT(*) visits, MIN(v.started_at) first_at, MAX(v.started_at) last_at
        FROM visits v JOIN trainers t ON t.id=v.trainer_id JOIN stores s ON s.id=v.store_id WHERE ${RV()} GROUP BY v.trainer_id, v.store_id HAVING COUNT(*) > 1 ORDER BY visits DESC, last_at DESC LIMIT 200`).bind(...A),
      // the same person evaluated more than once
      env.DB.prepare(`SELECT MAX(e.staff_name) name, e.store_id, s.username code, s.name store, COUNT(*) times, COUNT(DISTINCT e.visit_id) visits,
          GROUP_CONCAT(DISTINCT p.name) positions, GROUP_CONCAT(DISTINCT t.name) trainers, ROUND(100.0*SUM(e.score)/NULLIF(SUM(e.max_score),0),1) pct,
          MIN(e.submitted_at) first_at, MAX(e.submitted_at) last_at
        FROM evaluations e JOIN stores s ON s.id=e.store_id JOIN positions p ON p.id=e.position_id JOIN trainers t ON t.id=e.trainer_id
        WHERE ${RE()} GROUP BY ${P} HAVING COUNT(*) > 1 ORDER BY times DESC, last_at DESC LIMIT 300`).bind(...A),
      env.DB.prepare(`SELECT t.id, t.name, COUNT(v.id) visits, COUNT(DISTINCT v.store_id) stores FROM trainers t JOIN visits v ON v.trainer_id=t.id AND ${RV()} GROUP BY t.id`).bind(...A),
      env.DB.prepare(`SELECT e.store_id, e.trainer_id, COUNT(*) n, COUNT(DISTINCT ${P}) people FROM evaluations e WHERE ${RE()} GROUP BY e.store_id, e.trainer_id`).bind(...A),
    ]);
    const evByStore = new Map(), evByTrainer = new Map();
    for (const r of evStore.results) {
      const s = evByStore.get(r.store_id) || { n: 0, people: 0 }; s.n += r.n; s.people += r.people; evByStore.set(r.store_id, s);
      const t = evByTrainer.get(r.trainer_id) || { n: 0, people: 0 }; t.n += r.n; t.people += r.people; evByTrainer.set(r.trainer_id, t);
    }
    const top = new Map();   // each trainer's most-visited store
    for (const p of pairs.results) if (!top.has(p.trainer_id)) top.set(p.trainer_id, p);
    return json({
      stores: stores.results.map((s) => ({ ...s, evaluations: evByStore.get(s.id)?.n || 0, people: evByStore.get(s.id)?.people || 0 })),
      pairs: pairs.results, staff: staff.results,
      trainers: trainers.results.map((t) => ({ ...t, repeat_visits: t.visits - t.stores, top_store: top.get(t.id) ? `${top.get(t.id).code} · ${top.get(t.id).store}` : null, top_visits: top.get(t.id)?.visits || 1,
        evaluations: evByTrainer.get(t.id)?.n || 0, people: evByTrainer.get(t.id)?.people || 0 })),
    });
  }
  if (path === "/api/admin/designations" || path.startsWith("/api/admin/designations/")) return Desig.adminRoutes({ path, method, env, body, bad, HttpError, json, str });
  if (path === "/api/admin/backup" && method === "POST") {
    try { return json(await emailBackup(env, "manual", url.origin)); } catch (e) { throw new HttpError(502, `The backup was not sent: ${e.message}`); }
  }

  // trainers
  if (path === "/api/admin/trainers" && method === "GET") {
    return json((await aggregate(env, from, to)).byTrainer.sort((a, b) => (b.status === "pending") - (a.status === "pending") || a.name.localeCompare(b.name)));
  }
  if ((m = path.match(/^\/api\/admin\/trainers\/(\d+)$/))) {
    const id = +m[1];
    if (method === "GET") return json(await trainerDetail(env, id, from, to));
    if (method === "PATCH") {
      const b = await body();
      const status = ["pending", "approved", "disabled"].includes(b.status) ? b.status : null;
      if (b.designation != null) {   // from the list; a trainer may keep a designation typed before the list existed
        const cur = await env.DB.prepare("SELECT designation FROM trainers WHERE id=?").bind(id).first();
        b.designation = await Desig.checkDesignation(env, "trainer", b.designation, { current: cur?.designation, required: true, bad });
      }
      let eid = null;
      if (b.employee_id != null) {
        eid = str(b.employee_id, 30, "Employee ID", { required: true, min: 2 });
        if (!/^[A-Za-z0-9._-]+$/.test(eid)) throw bad("Employee ID can only contain letters, numbers, dots, dashes and underscores");
      }
      try {
        await env.DB.prepare(
          `UPDATE trainers SET name=COALESCE(?1,name), designation=COALESCE(?2,designation), employee_id=COALESCE(?3,employee_id), status=COALESCE(?4,status),
             approved_at=CASE WHEN ?4='approved' AND approved_at IS NULL THEN CURRENT_TIMESTAMP ELSE approved_at END,
             pw_version=CASE WHEN ?4 IS NOT NULL AND ?4<>'approved' THEN pw_version+1 ELSE pw_version END
           WHERE id=?5 AND employee_id<>'LEGACY'`
        ).bind(b.name != null ? str(b.name, 80, "Name", { required: true, min: 2 }) : null, b.designation != null ? str(b.designation, 60, "Designation", { required: true, min: 2 }) : null, eid, status, id).run();
      } catch (e) {
        if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, "That employee ID is already used");
        throw e;
      }
      return json({ ok: true });
    }
    if (method === "DELETE") {
      const { n } = await env.DB.prepare("SELECT COUNT(*) n FROM visits WHERE trainer_id=?").bind(id).first();
      if (n) throw new HttpError(409, "This trainer has visits. Disable the account instead of deleting it.");
      await env.DB.prepare("DELETE FROM trainers WHERE id=? AND employee_id<>'LEGACY'").bind(id).run();
      return json({ ok: true });
    }
  }
  if ((m = path.match(/^\/api\/admin\/trainers\/(\d+)\/reset-password$/)) && method === "POST") {
    const b = await body().catch(() => ({}));
    const password = str(b.password, 100, "Password") || tempPassword();
    checkPassword(password);
    // bumping pw_version signs the trainer out everywhere
    await env.DB.prepare("UPDATE trainers SET password_hash=?, pw_version=pw_version+1 WHERE id=? AND employee_id<>'LEGACY'").bind(await hashPassword(env, password), +m[1]).run();
    return json({ password });
  }

  // stores
  if (path === "/api/admin/stores" && method === "GET") {
    const [last, stores, vc] = await env.DB.batch([
      env.DB.prepare("SELECT at,total,added,disabled FROM sync_log ORDER BY id DESC LIMIT 1"),
      env.DB.prepare("SELECT s.id,s.username code,s.name,s.region,s.city,s.area_manager,s.rom,s.active,s.manual,s.locked,s.last_visit_at last_visit FROM stores s ORDER BY s.name COLLATE NOCASE"),
      env.DB.prepare("SELECT store_id, COUNT(*) n FROM visits GROUP BY store_id"),
    ]);
    const counts = new Map(vc.results.map((r) => [r.store_id, r.n]));
    stores.results = stores.results.map((x) => ({ ...x, visits: counts.get(x.id) || 0 }));
    return json({ lastSync: last.results[0] || null, stores: stores.results });
  }
  if (path === "/api/admin/stores" && method === "POST") {
    const f = STORE_FIELDS(await body());
    if (!f.name) throw bad("Store name is required");
    let code = f.code;
    if (!code) { // next free S### number for hand-added stores
      const { m: mx } = await env.DB.prepare("SELECT MAX(CAST(SUBSTR(username,2) AS INTEGER)) m FROM stores WHERE username GLOB 'S[0-9]*'").first();
      code = `S${String((mx || 0) + 1).padStart(3, "0")}`;
    }
    try {
      const r = await env.DB.prepare("INSERT INTO stores (name,code,username,area_manager,rom,region,city,manual,locked,active) VALUES (?,?,?,?,?,?,?,1,1,1)")
        .bind(f.name, code, code, f.area_manager || null, f.rom || null, f.region || null, f.city || null).run();
      return json({ id: r.meta.last_row_id }, 201);
    } catch (e) {
      if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, `Store ID “${code}” already exists`);
      throw e;
    }
  }
  if ((m = path.match(/^\/api\/admin\/stores\/(\d+)$/))) {
    const id = +m[1];
    if (method === "PATCH") {
      const b = await body();
      const f = STORE_FIELDS(b);
      if (f.code) {
        const cur = await env.DB.prepare("SELECT manual,username FROM stores WHERE id=?").bind(id).first();
        if (!cur) throw new HttpError(404, "Store not found");
        if (!cur.manual && f.code.toLowerCase() !== cur.username.toLowerCase()) throw bad("The Store ID of a store from the mapping file can't be changed (the weekly sync uses it)");
        if (f.code.toLowerCase() === cur.username.toLowerCase()) f.code = null;
      }
      try {
        await env.DB.prepare(
          `UPDATE stores SET name=COALESCE(?1,name), username=COALESCE(?2,username), code=COALESCE(?2,code), area_manager=COALESCE(?3,area_manager), rom=COALESCE(?4,rom),
             region=COALESCE(?5,region), city=COALESCE(?6,city), active=COALESCE(?7,active),
             locked=CASE WHEN ?1 IS NOT NULL OR ?2 IS NOT NULL OR ?3 IS NOT NULL OR ?4 IS NOT NULL OR ?5 IS NOT NULL OR ?6 IS NOT NULL THEN 1 ELSE locked END
           WHERE id=?8`
        ).bind(f.name, f.code || null, f.area_manager, f.rom, f.region, f.city, b.active != null ? (b.active ? 1 : 0) : null, id).run();
      } catch (e) {
        if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, "That Store ID already exists");
        throw e;
      }
      return json({ ok: true });
    }
    if (method === "DELETE") {
      const { n } = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM visits WHERE store_id=?1)+(SELECT COUNT(*) FROM evaluations WHERE store_id=?1) n").bind(id).first();
      if (n) throw new HttpError(409, "This store has visits. Disable it instead of deleting.");
      await env.DB.prepare("DELETE FROM stores WHERE id=?").bind(id).run();
      return json({ ok: true });
    }
  }

  // positions
  if (path === "/api/admin/positions" && method === "POST") {
    const b = await body();
    const name = str(b.name, 80, "Position name", { required: true });
    const n = (await env.DB.prepare("SELECT COALESCE(MAX(sort),0)+1 n FROM positions").first()).n;
    const r = await env.DB.prepare("INSERT INTO positions (name,sort) VALUES (?,?)").bind(name, n).run();
    return json({ id: r.meta.last_row_id }, 201);
  }
  if ((m = path.match(/^\/api\/admin\/positions\/(\d+)$/))) {
    if (method === "PATCH") { const b = await body(); await env.DB.prepare("UPDATE positions SET name=? WHERE id=?").bind(str(b.name, 80, "Position name", { required: true }), +m[1]).run(); return json({ ok: true }); }
    if (method === "DELETE") { await env.DB.prepare("UPDATE positions SET active=0 WHERE id=?").bind(+m[1]).run(); return json({ ok: true }); }
  }
  if ((m = path.match(/^\/api\/admin\/positions\/(\d+)\/sections$/)) && method === "POST") {
    const b = await body();
    const r = await env.DB.prepare("INSERT INTO sections (position_id,title,sort) VALUES (?,?,?)")
      .bind(+m[1], str(b.title, 200, "Section title", { required: true }), await nextSort(env, "sections", "position_id", +m[1])).run();
    return json({ id: r.meta.last_row_id }, 201);
  }
  // sections
  if ((m = path.match(/^\/api\/admin\/sections\/(\d+)$/))) {
    if (method === "PATCH") {
      const b = await body();
      if (b.picker !== undefined) await env.DB.prepare("UPDATE sections SET picker=? WHERE id=?").bind(b.picker ? 1 : 0, +m[1]).run();
      if (b.title !== undefined) await env.DB.prepare("UPDATE sections SET title=? WHERE id=?").bind(str(b.title, 200, "Section title", { required: true }), +m[1]).run();
      return json({ ok: true });
    }
    if (method === "DELETE") { await env.DB.prepare("UPDATE sections SET active=0 WHERE id=?").bind(+m[1]).run(); return json({ ok: true }); }
  }
  if ((m = path.match(/^\/api\/admin\/sections\/(\d+)\/move$/)) && method === "POST") return json(await move(env, "sections", +m[1], (await body()).dir === "up" ? "up" : "down", "position_id"));
  if ((m = path.match(/^\/api\/admin\/sections\/(\d+)\/items$/)) && method === "POST") {
    const b = await body();
    const kind = ["question", "heading", "note"].includes(b.kind) ? b.kind : "question";
    const r = await env.DB.prepare("INSERT INTO items (section_id,kind,text,sort) VALUES (?,?,?,?)")
      .bind(+m[1], kind, str(b.text, 1500, "Question text", { required: true }), await nextSort(env, "items", "section_id", +m[1])).run();
    return json({ id: r.meta.last_row_id }, 201);
  }
  // items
  if ((m = path.match(/^\/api\/admin\/items\/(\d+)$/))) {
    if (method === "PATCH") {
      const b = await body();
      const kind = ["question", "heading", "note"].includes(b.kind) ? b.kind : null;
      await env.DB.prepare("UPDATE items SET text=?, kind=COALESCE(?,kind) WHERE id=?").bind(str(b.text, 1500, "Question text", { required: true }), kind, +m[1]).run();
      return json({ ok: true });
    }
    if (method === "DELETE") { await env.DB.prepare("UPDATE items SET active=0 WHERE id=?").bind(+m[1]).run(); return json({ ok: true }); }
  }
  if ((m = path.match(/^\/api\/admin\/items\/(\d+)\/move$/)) && method === "POST") return json(await move(env, "items", +m[1], (await body()).dir === "up" ? "up" : "down", "section_id"));

  throw new HttpError(404, "Not found");
}

// The heaviest dashboard reads are reused for 60 seconds for the same person and the same period (D1 free plan: 5M rows read a day).
// Any change (POST/PATCH/PUT/DELETE) handled here clears them, so people see their own changes straight away.
const MEMO = new Map(), MEMO_MS = 60000;
const MEMO_PATHS = new Set(["/api/verify/topics", "/api/home/charts", "/api/home/summary", "/api/admin/summary", "/api/admin/coverage"]);

export default {
  async fetch(request, env, ctx) {
    const { pathname, search } = new URL(request.url);
    if (!pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method !== "GET") MEMO.clear();
    const memoKey = request.method === "GET" && MEMO_PATHS.has(pathname) ? `${pathname}${search}|${request.headers.get("cookie") || ""}` : null;
    if (memoKey) {
      const hit = MEMO.get(memoKey);
      if (hit && Date.now() - hit.at < MEMO_MS) return new Response(hit.body, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    try {
      if (!env.SESSION_SECRET) throw new HttpError(500, "SESSION_SECRET is not configured");
      const res = await handle(request, env, ctx);
      if (memoKey && res.status === 200) {
        if (MEMO.size > 300) MEMO.clear();
        MEMO.set(memoKey, { at: Date.now(), body: await res.clone().text() });
      }
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Something went wrong" }, 500);
    }
  },
  // nightly backup (cron in wrangler.jsonc)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(emailBackup(env).then((r) => console.log("backup sent", JSON.stringify(r)), (e) => console.error("backup failed", e?.message || e)));
  },
};
