// In-app notifications (migration 016): "something happened that concerns
// you", with a link straight to where it happened.
//
// Made from the audit log: auditLog.js announces every entry it records and
// fromAudit() below turns the ones that matter into notifications for the
// people involved. So no route has to remember to notify anyone, and what
// people are told always matches what the audit log says happened.
//
// Who hears about what (never the person who did it):
//   the student's team  = their advisor, or the company's admins when no
//                         advisor is assigned
//   company admins      = admins of the student's own company (Flyurdream's
//                         superadmins only for Flyurdream's own students)
//   the lender          = the lender account the event is about
//   the student         = the applicant, in their portal
// Every notification belongs to the student's (or lender's) own company, so
// nothing crosses into another company. The text names the student, so it is
// encrypted at rest like the record itself.

const { query, isDbEnabled } = require('../db');
const { encrypt, decrypt, isEncryptionConfigured } = require('./dataCrypto');
const { events } = require('./auditEvents');
const { runWithScope, ownerOrgId } = require('./tenantScope');

const PAGE = 30;
const GROUP_WINDOW_MIN = 120; // repeats within 2 hours fold into one row
const KEEP_DAYS = 180;

const ROLE_LABELS = { superadmin: 'Admin', admin: 'Admin', advisor: 'Advisor', banker: 'Lender', student: 'Student' };
const LOAN_LABELS = { pending: 'Pending', inprocess: 'In process', sanctioned: 'Sanctioned', disbursed: 'Disbursed', rejected: 'Rejected', dropped: 'Dropped' };
const MESSAGE_TITLES = { message: 'New message', query: 'New query', document_request: 'Document requested', status: 'Status update', decision: 'Lender decision' };

const ready = () => isDbEnabled() && isEncryptionConfigured();
const seal = (text) => encrypt(Buffer.from(String(text || ''), 'utf8'), 'notifications');
const open = (buf) => {
  if (!buf) return '';
  try { return decrypt(buf, 'notifications').toString('utf8'); } catch { return ''; }
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// ── Recipients ───────────────────────────────────────────────────────────────
// Required lazily: accounts/studentStore pull in a lot, and this file is
// loaded by auditLog.js.
const accounts = () => require('./accounts');
const store = () => require('./studentStore');

async function accountByName(name) {
  if (!name) return null;
  const a = await accounts().findByName(name).catch(() => null);
  return a && a.status === 'active' ? a : null;
}

async function companyAdmins(orgId) {
  const list = await accounts().listAccounts({ orgIds: [orgId], roles: ['admin', 'superadmin'] }).catch(() => []);
  return list.filter((a) => a.status === 'active');
}

// The advisor (same company, or a Flyurdream superadmin working as one).
async function advisorOf(meta, orgId) {
  const a = await accountByName(meta.advisor);
  if (!a || !['advisor', 'superadmin', 'admin'].includes(a.role)) return null;
  return a.orgId === orgId || a.role === 'superadmin' ? a : null;
}

async function teamOf(meta, orgId) {
  const advisor = await advisorOf(meta, orgId);
  return advisor ? [advisor] : companyAdmins(orgId);
}

async function lender(name) {
  const a = await accountByName(name);
  return a && a.role === 'banker' ? a : null;
}

// ── Writing ──────────────────────────────────────────────────────────────────
// Links, per kind of reader:
//   staff   {to:'student', studentKey, tab, channel?, lender?} | {to:'requests'} | {to:'lenders'}
//   lender  {to:'application', studentKey, section?} | {to:'profile'}
//   student {to:'portal', view}
async function deliver(n) {
  const { orgId, type, studentKey = null, actor = {}, group, make } = n;
  const rows = [];
  const seen = new Set();
  for (const r of n.to || []) {
    if (!r || !r.recipient || seen.has(r.recipient)) continue;
    // Never tell people about what they did themselves.
    if (r.account && same(r.account.name, actor.name) && actor.role !== 'student') continue;
    if (r.recipient.startsWith('student:') && actor.role === 'student') continue;
    seen.add(r.recipient);
    rows.push(r);
  }
  for (const r of rows) {
    let count = 1;
    if (group) {
      // Same thing again while the last one is still unread: fold it in.
      const { rows: prev } = await query(
        `DELETE FROM notifications
          WHERE id = (SELECT id FROM notifications
                       WHERE recipient = $1 AND org_id = $2 AND group_key = $3 AND read_at IS NULL
                         AND created_at > now() - make_interval(mins => $4)
                       ORDER BY id DESC LIMIT 1)
          RETURNING count`,
        [r.recipient, orgId, group, GROUP_WINDOW_MIN],
      );
      if (prev[0]) count = prev[0].count + 1;
    }
    const text = make(count, r.kind);
    await query(
      `INSERT INTO notifications (org_id, recipient, type, student_key, title, body, link, group_key, count, actor_name, actor_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [orgId, r.recipient, type, studentKey, seal(text.title), text.body ? seal(text.body) : null,
        r.link ? JSON.stringify(r.link) : null, group || null, count, actor.name || '', actor.role || ''],
    );
  }
  if (Math.random() < 0.02) {
    query(`DELETE FROM notifications WHERE created_at < now() - make_interval(days => $1)`, [KEEP_DAYS])
      .catch((err) => console.error('[notifications] prune failed:', err.message));
  }
}

const staffTo = (accts, link) => accts.filter(Boolean).map((a) => ({
  recipient: `acct:${a.id}`, account: a, kind: a.role === 'banker' ? 'lender' : 'staff',
  link: typeof link === 'function' ? link(a) : link,
}));
const studentTo = (ref, view) => ({ recipient: `student:${ref.key}`, kind: 'student', link: { to: 'portal', view } });
const profile = (ref, tab = 'overview', extra = {}) => ({ to: 'student', studentKey: ref.key, tab, ...extra });
const application = (ref, section) => ({ to: 'application', studentKey: ref.key, ...(section && { section }) });

// ── Events ───────────────────────────────────────────────────────────────────
// Each handler gets { entry, ref, meta, name } for student events and
// returns a notification for deliver(), or null.
const STUDENT_EVENTS = {
  'student.register': async ({ ref, meta, name }) => ({
    type: 'student_registered',
    to: staffTo(await teamOf(meta, ref.orgId), profile(ref)),
    make: () => ({ title: 'New student registered', body: `${name} has started an application.` }),
  }),

  'applicant.submit': async ({ ref, meta, name }) => ({
    type: 'application_submitted',
    to: staffTo(await teamOf(meta, ref.orgId), profile(ref)),
    make: () => ({ title: 'Application submitted', body: `${name} submitted their application for review.` }),
  }),

  'document.upload': async ({ entry, ref, meta, name }) => {
    const file = entry.details?.fileName || 'a document';
    if (entry.role === 'student') {
      return {
        type: 'document_uploaded', group: `docs:${ref.key}`,
        to: staffTo(await teamOf(meta, ref.orgId), profile(ref, 'documents')),
        make: (n) => ({
          title: n > 1 ? `${plural(n, 'new document')} uploaded` : 'New document uploaded',
          body: n > 1 ? `${name} uploaded ${plural(n, 'document')}, most recently ${file}.` : `${name} uploaded ${file}.`,
        }),
      };
    }
    return {
      type: 'document_added', group: `docs-added:${ref.key}`,
      to: [studentTo(ref, 'documents')],
      make: (n) => ({
        title: n > 1 ? `${plural(n, 'document')} added to your application` : 'A document was added to your application',
        body: n > 1 ? `Your team added ${plural(n, 'document')}, most recently ${file}.` : `Your team added ${file}.`,
      }),
    };
  },

  'document.replace': async ({ entry, ref }) => ({
    type: 'document_replaced',
    to: [studentTo(ref, 'documents')],
    make: () => ({ title: 'A document was replaced', body: `${entry.details?.previous || 'A document'} was replaced with ${entry.details?.fileName || 'a new copy'}.` }),
  }),

  'document.delete': async ({ entry, ref }) => ({
    type: 'document_removed',
    to: [studentTo(ref, 'documents')],
    make: () => ({ title: 'A document was removed', body: `${entry.details?.fileName || 'A document'} was removed from your application. You may be asked to upload it again.` }),
  }),

  'loan_status.update': async ({ entry, ref, meta, name }) => {
    const label = LOAN_LABELS[entry.details?.loanStatus] || entry.details?.loanStatus || 'updated';
    const team = await teamOf(meta, ref.orgId);
    return {
      type: 'loan_status',
      to: [
        studentTo(ref, 'home'),
        ...staffTo(team, profile(ref)),
        // When staff change it, the lenders on the file hear too.
        ...(entry.role === 'banker' ? [] : staffTo(await Promise.all((meta.sharedBankers || []).map(lender)), application(ref))),
      ],
      make: (_n, kind) => (kind === 'student'
        ? { title: 'Your loan status changed', body: `Your application is now ${label}.` }
        : { title: 'Loan status updated', body: `${name} is now ${label}${entry.actor ? ` (by ${entry.actor})` : ''}.` }),
    };
  },

  'sanction_letter.upload': async ({ ref, meta, name }) => ({
    type: 'sanction_letter',
    to: [studentTo(ref, 'documents'), ...staffTo(await teamOf(meta, ref.orgId), profile(ref, 'documents'))],
    make: (_n, kind) => (kind === 'student'
      ? { title: 'Your sanction letter is ready', body: 'Your lender has uploaded your sanction letter.' }
      : { title: 'Sanction letter uploaded', body: `A sanction letter was uploaded for ${name}.` }),
  }),

  'banker_access.request': async ({ entry, ref, name }) => ({
    type: 'lender_access_request',
    to: staffTo(await companyAdmins(ref.orgId), { to: 'requests' }),
    make: () => ({ title: 'Lender access requested', body: `${entry.actor} asked to share ${name} with ${entry.details?.banker || 'a lender'}.` }),
  }),

  'banker_access.approve': async ({ entry, ref, name }) => ({
    type: 'lender_access_approved',
    to: [
      ...staffTo([await accountByName(entry.details?.requestedBy)], profile(ref)),
      ...staffTo([await lender(entry.details?.banker)], application(ref)),
    ],
    make: (_n, kind) => (kind === 'lender'
      ? { title: 'New application shared with you', body: `${name}'s application is now available to you.` }
      : { title: 'Lender access approved', body: `${name} is now shared with ${entry.details?.banker}.` }),
  }),

  'banker_access.reject': async ({ entry, ref, name }) => ({
    type: 'lender_access_declined',
    to: staffTo([await accountByName(entry.details?.requestedBy)], profile(ref)),
    make: () => ({
      title: 'Lender access request declined',
      body: `Sharing ${name} with ${entry.details?.banker} was declined${entry.details?.note ? `: ${entry.details.note}` : '.'}`,
    }),
  }),

  'banker_access.grant': async ({ entry, ref, meta, name }) => ({
    type: 'lender_access_granted',
    to: [
      ...staffTo([await lender(entry.details?.banker)], application(ref)),
      ...staffTo([await advisorOf(meta, ref.orgId)], profile(ref)),
    ],
    make: (_n, kind) => (kind === 'lender'
      ? { title: 'New application shared with you', body: `${name}'s application is now available to you.` }
      : { title: 'Shared with a lender', body: `${name} was shared with ${entry.details?.banker}.` }),
  }),

  'banker_access.revoke': async ({ entry, ref, meta, name }) => ({
    type: 'lender_access_removed',
    to: [
      // No link for the lender: the application is no longer theirs to open.
      ...staffTo([await lender(entry.details?.banker)], null),
      ...staffTo([await advisorOf(meta, ref.orgId)], profile(ref)),
    ],
    make: (_n, kind) => (kind === 'lender'
      ? { title: 'Access to an application was removed', body: `${name}'s application is no longer shared with you.` }
      : { title: 'Lender access removed', body: `${name} is no longer shared with ${entry.details?.banker}.` }),
  }),

  'message.post': async ({ entry, ref, meta, name }) => {
    const { channel, lender: lenderName = '', kind = 'message' } = entry.details || {};
    const title = MESSAGE_TITLES[kind] || 'New message';
    const thread = { channel, ...(lenderName && { lender: lenderName }) };
    const fromStudent = entry.role === 'student';
    const fromLender = entry.role === 'banker';
    let to = [];
    if (channel === 'student') {
      to = fromStudent ? staffTo(await teamOf(meta, ref.orgId), profile(ref, 'messages', thread)) : [studentTo(ref, 'messages')];
    } else if (channel === 'lender') {
      to = fromLender
        ? staffTo(await teamOf(meta, ref.orgId), profile(ref, 'messages', thread))
        : staffTo([await lender(lenderName)], application(ref, 'messages'));
    } else if (channel === 'internal') {
      const team = [await advisorOf(meta, ref.orgId), ...(await companyAdmins(ref.orgId))];
      to = staffTo(team, profile(ref, 'messages', thread));
    }
    return {
      type: 'message', group: `msg:${ref.key}:${channel}:${lenderName}`, to,
      make: (n, k) => {
        if (k === 'student') return { title: n > 1 ? `${plural(n, 'new message')} from your team` : `${title} from your team`, body: 'Open Messages to read and reply.' };
        const where = channel === 'internal' ? ' (internal note)' : '';
        if (k === 'lender') return { title: n > 1 ? `${plural(n, 'new message')} on ${name}` : `${title} on ${name}`, body: `From ${entry.actor}.` };
        return { title: n > 1 ? `${plural(n, 'new message')} on ${name}${where}` : `${title} on ${name}${where}`, body: `From ${entry.actor}.` };
      },
    };
  },
};

// Lender account events (target = the lender's account name).
const LENDER_EVENTS = {
  'lender.document_reject': async ({ entry, account }) => ({
    orgId: account.orgId, type: 'lender_document_rejected',
    to: staffTo([account], { to: 'profile' }),
    make: () => ({
      title: 'A document of yours was not accepted',
      body: `${entry.details?.fileName || 'Your document'}${entry.details?.reason ? `: ${entry.details.reason}` : ''}. Please upload a new one.`,
    }),
  }),
  'lender.document_upload': async ({ entry, account }) => (entry.details?.self ? {
    orgId: account.orgId, type: 'lender_document_uploaded', group: `lender-docs:${account.id}`,
    to: staffTo(await companyAdmins(account.orgId), { to: 'lenders' }),
    make: (n) => ({
      title: 'Lender document to review',
      body: n > 1 ? `${account.name} uploaded ${plural(n, 'document')}.` : `${account.name} uploaded ${entry.details?.fileName || 'a document'}.`,
    }),
  } : null),
};

async function fromAudit({ entry, scope }) {
  if (!ready()) return;
  const studentHandler = STUDENT_EVENTS[entry.action];
  const lenderHandler = LENDER_EVENTS[entry.action];
  if (!studentHandler && !lenderHandler) return;
  const run = async () => {
    if (lenderHandler) {
      const account = await lender(entry.target);
      if (!account) return;
      const n = await lenderHandler({ entry, account });
      if (n) await deliver({ ...n, actor: { name: entry.actor, role: entry.role } });
      return;
    }
    const ref = await store().resolveStudent(entry.target).catch(() => null);
    if (!ref) return;
    const meta = await store().readMeta(ref).catch(() => ({}));
    const name = meta.name || String(ref.key).split('__')[0] || 'A student';
    const n = await studentHandler({ entry, ref, meta, name });
    if (n) await deliver({ ...n, orgId: ref.orgId, studentKey: ref.key, actor: { name: entry.actor, role: entry.role } });
  };
  // The lookups need the same company scope as the request that acted.
  await (scope ? runWithScope(scope, run) : runWithScope({ orgIds: [await ownerOrgId()], homeOrgId: await ownerOrgId() }, run));
}

// One at a time, in the order things happened: repeats that arrive together
// (several files uploaded at once) then fold into one row reliably.
let chain = Promise.resolve();
events.on('entry', (payload) => {
  chain = chain
    .then(() => fromAudit(payload))
    .catch((err) => console.error(`[notifications] ${payload.entry?.action} failed:`, err.message));
});

// ── Reading ──────────────────────────────────────────────────────────────────
const toItem = (r) => ({
  id: String(r.id),
  type: r.type,
  title: open(r.title) || 'Notification',
  body: open(r.body),
  link: r.link || null,
  count: r.count,
  actor: r.actor_name ? { name: r.actor_name, role: ROLE_LABELS[r.actor_role] || '' } : null,
  at: r.created_at.toISOString(),
  read: Boolean(r.read_at),
});

// recipient: 'acct:<id>' or 'student:<key>'; orgIds: the companies the
// reader may see (null = any), a second fence besides the recipient itself.
async function list({ recipient, orgIds = null }, { before, unreadOnly = false } = {}) {
  if (!ready()) return { items: [], unread: 0, more: false };
  const params = [recipient, orgIds];
  const where = ['recipient = $1', '($2::uuid[] IS NULL OR org_id = ANY($2::uuid[]))'];
  if (unreadOnly) where.push('read_at IS NULL');
  if (/^\d+$/.test(String(before || ''))) { params.push(Number(before)); where.push(`id < $${params.length}`); }
  const { rows } = await query(
    `SELECT id, type, title, body, link, count, actor_name, actor_role, created_at, read_at
       FROM notifications WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${PAGE + 1}`,
    params,
  );
  return { items: rows.slice(0, PAGE).map(toItem), more: rows.length > PAGE, unread: await unreadCount({ recipient, orgIds }) };
}

async function unreadCount({ recipient, orgIds = null }) {
  if (!ready()) return 0;
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM notifications
      WHERE recipient = $1 AND ($2::uuid[] IS NULL OR org_id = ANY($2::uuid[])) AND read_at IS NULL`,
    [recipient, orgIds],
  );
  return rows[0].n;
}

// ids: the ones to mark read; all: every unread one.
async function markRead({ recipient, orgIds = null }, { ids, all = false } = {}) {
  if (!ready()) return;
  const fence = 'recipient = $1 AND ($2::uuid[] IS NULL OR org_id = ANY($2::uuid[])) AND read_at IS NULL';
  if (all) {
    await query(`UPDATE notifications SET read_at = now() WHERE ${fence}`, [recipient, orgIds]);
    return;
  }
  const clean = (Array.isArray(ids) ? ids : []).map(String).filter((id) => /^\d+$/.test(id)).slice(0, 200).map(Number);
  if (!clean.length) return;
  await query(`UPDATE notifications SET read_at = now() WHERE ${fence} AND id = ANY($3::bigint[])`, [recipient, orgIds, clean]);
}

// Reading a conversation also settles the notifications about it.
async function markThreadRead({ recipient }, { orgId, studentKey, channel, lender = '' }) {
  if (!ready()) return;
  await query(
    `UPDATE notifications SET read_at = now()
      WHERE recipient = $1 AND org_id = $2 AND group_key = $3 AND read_at IS NULL`,
    [recipient, orgId, `msg:${studentKey}:${channel}:${lender}`],
  ).catch((err) => console.error('[notifications] mark thread read failed:', err.message));
}

module.exports = { list, unreadCount, markRead, markThreadRead, fromAudit, ROLE_LABELS };
