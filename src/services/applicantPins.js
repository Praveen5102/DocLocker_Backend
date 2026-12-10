// Applicant PINs and applicant sessions.
//
// A student signs in with their email or mobile number plus a 6-digit PIN
// they chose at registration. Five wrong PINs lock the application, for
// longer each time (15 min, 1 h, 24 h, then until a new PIN is set).
// A PIN is only ever created or changed with a one-time code that proves
// the person owns the application: emailed to the address on file, or a
// setup code staff hand over (applicant_pin_codes, migration 014). Staff
// can reset a forgotten PIN; the student then sets a new one with a code. Sessions are JWTs with their own audience, so
// an applicant token is never accepted as a staff token or the other way
// round, and they carry the PIN version, so a reset ends every session.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../db');

const AUDIENCE = 'applicant';
const SESSION_TTL = '7d';
const MAX_FAILED = 5;
// Lock length by how many times the application has been locked in a row;
// past the last step it stays locked until a new PIN is set with a code.
const LOCK_STEPS = [15, 60, 24 * 60];
const LOCKED_FOR_GOOD = 100 * 365 * 24 * 60;

function pinProblem(pin) {
  const p = String(pin ?? '');
  if (!/^\d{6}$/.test(p)) return 'Your PIN must be exactly 6 digits';
  if (/^(\d)\1{5}$/.test(p)) return 'Choose a PIN that isn’t one digit repeated';
  if ('0123456789'.includes(p) || '9876543210'.includes(p)) return 'Choose a PIN that isn’t a simple sequence like 123456';
  return null;
}

async function getPinRow(orgId, studentKey) {
  const { rows } = await query(
    'SELECT pin_hash, pin_version, failed_count, locked_until, lock_level FROM applicant_pins WHERE org_id = $1 AND student_key = $2',
    [orgId, studentKey],
  );
  return rows[0] || null;
}

const hasPin = async (orgId, studentKey) => Boolean((await getPinRow(orgId, studentKey))?.pin_hash);

// Sets the PIN (registration, or after a code was checked). onlyIfUnset:
// succeed only when there is no PIN yet — checked in the same statement.
// Returns the new pin_version, or null when a PIN was already set.
async function setPin(orgId, studentKey, pin, { onlyIfUnset = false } = {}) {
  const hash = await bcrypt.hash(String(pin), 10);
  const { rows } = await query(
    `INSERT INTO applicant_pins (org_id, student_key, pin_hash, set_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, student_key) DO UPDATE
       SET pin_hash = EXCLUDED.pin_hash, pin_version = applicant_pins.pin_version + 1,
           failed_count = 0, locked_until = NULL, lock_level = 0, set_at = now(), updated_at = now()
     ${onlyIfUnset ? 'WHERE applicant_pins.pin_hash IS NULL' : ''}
     RETURNING pin_version`,
    [orgId, studentKey, hash],
  );
  return rows[0] ? rows[0].pin_version : null;
}

// → { ok, version } | { noPin } | { locked, minutes, untilReset? } | { wrong, attemptsLeft }
async function checkPin(orgId, studentKey, pin) {
  const row = await getPinRow(orgId, studentKey);
  if (!row?.pin_hash) return { noPin: true };
  const now = Date.now();
  if (row.locked_until && new Date(row.locked_until).getTime() > now) {
    const minutes = Math.ceil((new Date(row.locked_until).getTime() - now) / 60000);
    return { locked: true, minutes, untilReset: minutes > LOCK_STEPS[LOCK_STEPS.length - 1] };
  }
  if (await bcrypt.compare(String(pin ?? ''), row.pin_hash)) {
    if (row.failed_count || row.lock_level) {
      await query('UPDATE applicant_pins SET failed_count = 0, locked_until = NULL, lock_level = 0 WHERE org_id = $1 AND student_key = $2', [orgId, studentKey]);
    }
    return { ok: true, version: row.pin_version };
  }
  const failed = row.failed_count + 1;
  if (failed >= MAX_FAILED) {
    const level = (row.lock_level || 0) + 1;
    const minutes = LOCK_STEPS[level - 1] || LOCKED_FOR_GOOD;
    await query(
      `UPDATE applicant_pins SET failed_count = 0, lock_level = $3, locked_until = now() + make_interval(mins => $4), updated_at = now()
        WHERE org_id = $1 AND student_key = $2`,
      [orgId, studentKey, level, minutes],
    );
    return { locked: true, minutes, untilReset: minutes === LOCKED_FOR_GOOD };
  }
  await query('UPDATE applicant_pins SET failed_count = $3, updated_at = now() WHERE org_id = $1 AND student_key = $2', [orgId, studentKey, failed]);
  return { wrong: true, attemptsLeft: MAX_FAILED - failed };
}

// Staff reset: the PIN is cleared and every session ends.
async function resetPin(orgId, studentKey) {
  await query(
    `INSERT INTO applicant_pins (org_id, student_key, pin_hash, pin_version) VALUES ($1, $2, NULL, 2)
     ON CONFLICT (org_id, student_key) DO UPDATE
       SET pin_hash = NULL, pin_version = applicant_pins.pin_version + 1,
           failed_count = 0, locked_until = NULL, lock_level = 0, updated_at = now()`,
    [orgId, studentKey],
  );
}

// ── One-time codes ──────────────────────────────────────────────────────────
const CODE_RULES = {
  email: { minutes: 10, resendSeconds: 60 },
  setup: { minutes: 48 * 60, resendSeconds: 0 },
};
const MAX_CODE_TRIES = 5;
const SETUP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

const normalizeCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function codeHash(orgId, studentKey, kind, code) {
  return crypto.createHmac('sha256', `applicant-pin-code:${process.env.JWT_SECRET}`)
    .update(`${orgId}|${studentKey}|${kind}|${normalizeCode(code)}`).digest('hex');
}
function newCode(kind) {
  if (kind === 'email') return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  let s = '';
  for (let i = 0; i < 8; i++) s += SETUP_ALPHABET[crypto.randomInt(0, SETUP_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

class CodeError extends Error {
  constructor(message, status, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

// A new code of this kind (replacing any earlier one). Returns the code in
// plain text, once; only its HMAC is stored. Email codes can be re-sent
// once a minute.
async function issueCode(orgId, studentKey, kind, { createdBy = null } = {}) {
  const rule = CODE_RULES[kind];
  if (!rule) throw new Error(`Unknown code kind: ${kind}`);
  if (rule.resendSeconds) {
    const { rows } = await query(
      `SELECT EXTRACT(EPOCH FROM (now() - sent_at)) AS age FROM applicant_pin_codes
        WHERE org_id = $1 AND student_key = $2 AND kind = $3`,
      [orgId, studentKey, kind],
    );
    const wait = rows[0] ? Math.ceil(rule.resendSeconds - Number(rows[0].age)) : 0;
    if (wait > 0) throw new CodeError(`A code was just sent. You can ask for another in ${wait} seconds.`, 429, { retryAfter: wait });
  }
  const code = newCode(kind);
  const { rows } = await query(
    `INSERT INTO applicant_pin_codes (org_id, student_key, kind, code_hash, expires_at, attempts, sent_at, created_by)
     VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5), 0, now(), $6)
     ON CONFLICT (org_id, student_key, kind) DO UPDATE
       SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0,
           sent_at = now(), created_by = EXCLUDED.created_by
     RETURNING expires_at`,
    [orgId, studentKey, kind, codeHash(orgId, studentKey, kind, code), rule.minutes, createdBy],
  );
  return { code, expiresAt: rows[0].expires_at };
}

// Checks a code typed by the applicant against the live codes for this
// application. → the kind that matched ('email' | 'setup'); the code is used
// up. Throws a CodeError when it doesn't match (each live code loses a try;
// after five it is deleted) or when there is no live code.
async function useCode(orgId, studentKey, code) {
  const typed = normalizeCode(code);
  const { rows } = await query(
    `SELECT kind, code_hash, attempts FROM applicant_pin_codes
      WHERE org_id = $1 AND student_key = $2 AND expires_at > now()`,
    [orgId, studentKey],
  );
  if (!rows.length || !typed) {
    throw new CodeError('That code has expired or was already used. Ask for a new one.', 400, { codeExpired: true });
  }
  for (const row of rows) {
    const want = Buffer.from(row.code_hash, 'hex');
    const got = Buffer.from(codeHash(orgId, studentKey, row.kind, typed), 'hex');
    if (want.length === got.length && crypto.timingSafeEqual(want, got)) {
      await query('DELETE FROM applicant_pin_codes WHERE org_id = $1 AND student_key = $2 AND kind = $3', [orgId, studentKey, row.kind]);
      return row.kind;
    }
  }
  await query(
    `UPDATE applicant_pin_codes SET attempts = attempts + 1 WHERE org_id = $1 AND student_key = $2 AND expires_at > now()`,
    [orgId, studentKey],
  );
  await query(
    'DELETE FROM applicant_pin_codes WHERE org_id = $1 AND student_key = $2 AND attempts >= $3',
    [orgId, studentKey, MAX_CODE_TRIES],
  );
  const left = MAX_CODE_TRIES - 1 - Math.max(...rows.map((r) => r.attempts));
  if (left <= 0) throw new CodeError('Too many wrong codes. Ask for a new one.', 400, { codeExpired: true });
  throw new CodeError(`That code isn’t right. ${left} tr${left === 1 ? 'y' : 'ies'} left.`, 400, { codeAttemptsLeft: left });
}

function signApplicantToken({ orgId, studentKey, version }) {
  return jwt.sign({ org: orgId, sk: studentKey, pv: version }, process.env.JWT_SECRET, { audience: AUDIENCE, expiresIn: SESSION_TTL });
}

// The session's claims, or null for a missing / invalid / staff token.
function readApplicantToken(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  try {
    const claims = jwt.verify(header.split(' ')[1], process.env.JWT_SECRET, { audience: AUDIENCE });
    return claims.org && claims.sk ? claims : null;
  } catch {
    return null;
  }
}

module.exports = {
  pinProblem, hasPin, setPin, checkPin, resetPin, getPinRow, issueCode, useCode, CodeError,
  signApplicantToken, readApplicantToken, AUDIENCE,
};
