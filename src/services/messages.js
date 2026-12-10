// Messages on an application (migration 015). A formal record, not a chat:
// every message has a type, is kept for good (no edit, no delete), is
// encrypted at rest and is written to the audit log.
//
// Channels, and who may read and post in them:
//   student  -> the student, and staff who can see the student
//   lender   -> staff who can see the student, and the ONE lender that
//               thread belongs to (it must be a lender the application is
//               or was shared with). Each lender has its own thread.
//   internal -> staff only
// "Staff" = superadmin / admin of the company, or the advisor assigned to
// the student (services/access.js). The company scope keeps every query
// inside the student's own company.

const { query, isDbEnabled } = require('../db');
const { encrypt, decrypt, isEncryptionConfigured } = require('./dataCrypto');
const { readMeta } = require('./studentStore');

const CHANNELS = ['student', 'lender', 'internal'];
const MAX_BODY = 4000;
const PAGE = 200;

// Which message types each kind of author may use, per channel.
const KINDS = {
  student: { student: ['message'] },
  staff: { student: ['message', 'query', 'document_request', 'status'], lender: ['message', 'query', 'document_request', 'status'], internal: ['message'] },
  banker: { lender: ['message', 'query', 'document_request', 'decision'] },
};

class MessageError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

const isStaff = (role) => ['superadmin', 'admin', 'advisor'].includes(role);

function ensureReady() {
  if (!isDbEnabled() || !isEncryptionConfigured()) throw new MessageError('Messages aren’t available right now', 503);
}

// Who is acting: { type: 'staff'|'banker'|'student', reader, name, role, id }
function actorFromAdmin(admin) {
  return {
    type: admin.role === 'banker' ? 'banker' : 'staff',
    reader: `acct:${admin.id}`,
    name: admin.name,
    role: admin.role,
    id: String(admin.id),
  };
}
const STUDENT_ACTOR = (name) => ({ type: 'student', reader: 'student', name: name || 'Student', role: 'student', id: null });

// Lender threads this application has: lenders it is shared with now, plus
// any that already have messages (sharing may since have been withdrawn;
// staff keep the history, the lender doesn't).
async function lenderThreads(ref, meta) {
  const { rows } = await query(
    `SELECT DISTINCT lender FROM application_messages
      WHERE org_id = $1 AND student_key = $2 AND channel = 'lender'`,
    [ref.orgId, ref.key],
  );
  return [...new Set([...(meta.sharedBankers || []), ...rows.map((r) => r.lender)])].filter(Boolean);
}

// Checks the actor may use this thread; returns the normalised { channel, lender }.
async function checkThread(actor, ref, { channel, lender = '' }, meta) {
  if (!CHANNELS.includes(channel)) throw new MessageError('Unknown conversation', 400);
  if (actor.type === 'student') {
    if (channel !== 'student') throw new MessageError('Not found', 404);
    return { channel, lender: '' };
  }
  if (actor.type === 'banker') {
    // A lender only ever has its own thread, and only while the
    // application is shared with it.
    if (channel !== 'lender' || !(meta.sharedBankers || []).includes(actor.name)) throw new MessageError('Not found', 404);
    return { channel, lender: actor.name };
  }
  if (!isStaff(actor.role)) throw new MessageError('Not found', 404);
  if (channel !== 'lender') return { channel, lender: '' };
  const name = String(lender || '').trim();
  if (!name || !(await lenderThreads(ref, meta)).includes(name)) throw new MessageError('That lender has no conversation on this application', 404);
  return { channel, lender: name };
}

const decode = (buf) => {
  try { return decrypt(buf, 'messages').toString('utf8'); } catch { return '[This message could not be read]'; }
};

function publicMessage(row, actor) {
  return {
    id: row.id,
    kind: row.kind,
    body: decode(row.body),
    author: row.author_name,
    authorRole: row.author_role,
    mine: actor.type === 'student' ? row.author_role === 'student' : row.author_id === actor.id,
    createdAt: row.created_at,
  };
}

async function readsOf(ref, thread) {
  const { rows } = await query(
    `SELECT reader, reader_name, reader_role, last_read_at FROM application_message_reads
      WHERE org_id = $1 AND student_key = $2 AND channel = $3 AND lender = $4`,
    [ref.orgId, ref.key, thread.channel, thread.lender],
  );
  return rows;
}

// The thread's messages (oldest first) and who has read how far.
async function listThread(actor, ref, wanted) {
  ensureReady();
  const meta = await readMeta(ref).catch(() => ({}));
  const thread = await checkThread(actor, ref, wanted, meta);
  const { rows } = await query(
    `SELECT * FROM (
       SELECT id, kind, body, author_name, author_role, author_id, created_at FROM application_messages
        WHERE org_id = $1 AND student_key = $2 AND channel = $3 AND lender = $4
        ORDER BY created_at DESC LIMIT ${PAGE}) recent
      ORDER BY created_at`,
    [ref.orgId, ref.key, thread.channel, thread.lender],
  );
  const reads = (await readsOf(ref, thread))
    .filter((r) => r.reader !== actor.reader)
    .map((r) => ({ name: r.reader_name, role: r.reader_role, at: r.last_read_at }));
  return { ...thread, messages: rows.map((r) => publicMessage(r, actor)), seenBy: reads };
}

async function markRead(actor, ref, wanted) {
  ensureReady();
  const meta = await readMeta(ref).catch(() => ({}));
  const thread = await checkThread(actor, ref, wanted, meta);
  await query(
    `INSERT INTO application_message_reads (org_id, student_key, channel, lender, reader, reader_name, reader_role, last_read_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (org_id, student_key, channel, lender, reader) DO UPDATE
       SET last_read_at = now(), reader_name = EXCLUDED.reader_name, reader_role = EXCLUDED.reader_role`,
    [ref.orgId, ref.key, thread.channel, thread.lender, actor.reader, actor.name, actor.role],
  );
  return thread;
}

async function postMessage(actor, ref, { channel, lender, kind = 'message', body }) {
  ensureReady();
  const text = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new MessageError('Write a message first', 400);
  if (text.length > MAX_BODY) throw new MessageError(`Keep messages under ${MAX_BODY} characters`, 400);
  const meta = await readMeta(ref).catch(() => ({}));
  const thread = await checkThread(actor, ref, { channel, lender }, meta);
  const allowed = KINDS[actor.type]?.[thread.channel] || [];
  if (!allowed.includes(kind)) throw new MessageError('That message type isn’t available here', 400);

  const { rows } = await query(
    `INSERT INTO application_messages (org_id, student_key, channel, lender, kind, body, author_name, author_role, author_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, kind, body, author_name, author_role, author_id, created_at`,
    [ref.orgId, ref.key, thread.channel, thread.lender, kind, encrypt(Buffer.from(text, 'utf8'), 'messages'),
      actor.name, actor.role, actor.id],
  );
  // Posting counts as reading the thread up to now.
  await markRead(actor, ref, thread).catch(() => {});
  return { thread, meta, message: publicMessage(rows[0], actor) };
}

// Threads on one application that this actor can open, with unread counts.
async function threadSummary(actor, ref) {
  ensureReady();
  const meta = await readMeta(ref).catch(() => ({}));
  let threads;
  if (actor.type === 'student') threads = [{ channel: 'student', lender: '' }];
  else if (actor.type === 'banker') threads = (meta.sharedBankers || []).includes(actor.name) ? [{ channel: 'lender', lender: actor.name }] : [];
  else {
    threads = [
      { channel: 'student', lender: '' },
      ...(await lenderThreads(ref, meta)).map((name) => ({ channel: 'lender', lender: name })),
      { channel: 'internal', lender: '' },
    ];
  }
  const { rows } = await query(
    `SELECT m.channel, m.lender, count(*)::int AS total,
            count(*) FILTER (WHERE m.created_at > COALESCE(r.last_read_at, 'epoch') AND COALESCE(m.author_id, '') <> $4
                             AND NOT ($3 = 'student' AND m.author_role = 'student'))::int AS unread,
            max(m.created_at) AS last_at
       FROM application_messages m
       LEFT JOIN application_message_reads r
         ON r.org_id = m.org_id AND r.student_key = m.student_key AND r.channel = m.channel AND r.lender = m.lender AND r.reader = $3
      WHERE m.org_id = $1 AND m.student_key = $2
      GROUP BY m.channel, m.lender`,
    [ref.orgId, ref.key, actor.reader, actor.id || ''],
  );
  const byKey = new Map(rows.map((r) => [`${r.channel}|${r.lender}`, r]));
  return threads.map((t) => {
    const r = byKey.get(`${t.channel}|${t.lender}`);
    return { ...t, total: r?.total || 0, unread: r?.unread || 0, lastAt: r?.last_at || null };
  });
}

// A deleted student leaves nothing behind here: their messages, read
// markers, PIN and any sign-in codes go too. Best effort; never throws.
async function forgetStudent(orgId, studentKey) {
  if (!isDbEnabled() || !orgId || !studentKey) return;
  for (const table of ['application_messages', 'application_message_reads', 'applicant_pin_codes', 'applicant_pins', 'notifications']) {
    await query(`DELETE FROM ${table} WHERE org_id = $1 AND student_key = $2`, [orgId, studentKey])
      .catch((err) => console.error(`[messages] clearing ${table} for a deleted student failed:`, err.message));
  }
}

module.exports = {
  forgetStudent,
  listThread, postMessage, markRead, threadSummary, actorFromAdmin, STUDENT_ACTOR, MessageError, KINDS,
};
