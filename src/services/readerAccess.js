// Document Reader access for lenders: a free trial first, a subscription later.
//
// - Off by default. Only the Flyurdream superadmin switches a lender on,
//   changes their free limit, marks them subscribed or switches them off.
// - Lenders can read every type except 10th (ssc) and 12th (certificate).
// - One successful read = one use, however many files it had. Failed reads
//   are free. Nothing the lender uploads is stored, only that a read happened.
const { query, isDbEnabled } = require('../db');
const { findById } = require('./accounts');

const LENDER_DOC_TYPES = ['passport', 'aadhaar', 'pan', 'bank_statement', 'itr'];
const DEFAULT_FREE_LIMIT = 25;

class ReaderAccessError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Reads that have started but not finished, per lender, so three reads
// started together can't all slip past the last free one.
const pending = new Map(); // accountId -> count

const toAccess = (row, used, accountId) => {
  const enabled = Boolean(row?.enabled);
  const plan = row?.plan || 'trial';
  const freeLimit = row?.free_limit ?? DEFAULT_FREE_LIMIT;
  const remaining = plan === 'subscribed' ? null : Math.max(0, freeLimit - used);
  return {
    accountId,
    enabled,
    plan,
    freeLimit,
    used,
    remaining, // null = no limit
    canRead: enabled && (remaining === null || remaining > 0),
    docTypes: LENDER_DOC_TYPES,
  };
};

async function getAccess(accountId) {
  if (!isDbEnabled()) return toAccess(null, 0, accountId);
  const [{ rows: acc }, { rows: cnt }] = await Promise.all([
    query('SELECT enabled, plan, free_limit FROM reader_access WHERE account_id = $1', [accountId]),
    query('SELECT count(*)::int AS used, max(created_at) AS last_used FROM reader_usage WHERE account_id = $1', [accountId]),
  ]);
  return { ...toAccess(acc[0], cnt[0].used, accountId), lastUsed: cnt[0].last_used };
}

// Before a lender's read: allowed type, switched on, a free read left.
// Returns a release() to call when the read ends (success or not).
async function reserveRead(account, docType) {
  if (!LENDER_DOC_TYPES.includes(docType)) {
    throw new ReaderAccessError(403, 'This document type isn’t available in your Document Reader.');
  }
  const access = await getAccess(account.id);
  if (!access.enabled) throw new ReaderAccessError(403, 'The Document Reader isn’t switched on for your account.', { readerAccess: access });
  const inFlight = pending.get(account.id) || 0;
  if (access.remaining !== null && access.remaining - inFlight <= 0) {
    throw new ReaderAccessError(402, `You’ve used all ${access.freeLimit} free reads. Contact Flyurdream to keep using the Document Reader.`, { readerAccess: access });
  }
  pending.set(account.id, inFlight + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (pending.get(account.id) || 1) - 1;
    if (n <= 0) pending.delete(account.id); else pending.set(account.id, n);
  };
}

async function recordRead(account, docType, { fileCount = 1, seconds = null } = {}) {
  if (!isDbEnabled()) return;
  await query(
    'INSERT INTO reader_usage (account_id, org_id, doc_type, file_count, seconds) VALUES ($1, $2, $3, $4, $5)',
    [account.id, account.orgId, docType, fileCount, seconds],
  );
}

// ── Superadmin ───────────────────────────────────────────────────────────────
async function lenderAccount(accountId) {
  const acct = await findById(accountId);
  if (!acct || acct.role !== 'banker') throw new ReaderAccessError(404, 'Lender not found');
  return acct;
}

// Full picture for the admin card: access, totals by type, recent reads.
async function getLenderUsage(accountId) {
  await lenderAccount(accountId);
  const access = await getAccess(accountId);
  if (!isDbEnabled()) return { ...access, byType: {}, recent: [] };
  const [{ rows: byType }, { rows: recent }] = await Promise.all([
    query('SELECT doc_type, count(*)::int AS n FROM reader_usage WHERE account_id = $1 GROUP BY doc_type', [accountId]),
    query('SELECT doc_type, file_count, seconds, created_at FROM reader_usage WHERE account_id = $1 ORDER BY created_at DESC LIMIT 10', [accountId]),
  ]);
  return {
    ...access,
    byType: Object.fromEntries(byType.map((r) => [r.doc_type, r.n])),
    recent: recent.map((r) => ({ docType: r.doc_type, fileCount: r.file_count, seconds: r.seconds === null ? null : Number(r.seconds), at: r.created_at })),
  };
}

async function setLenderAccess(accountId, { enabled, plan, freeLimit }, actorName) {
  const acct = await lenderAccount(accountId);
  if (plan !== undefined && !['trial', 'subscribed'].includes(plan)) throw new ReaderAccessError(400, 'Plan must be trial or subscribed');
  if (freeLimit !== undefined && (!Number.isInteger(freeLimit) || freeLimit < 0 || freeLimit > 100000)) {
    throw new ReaderAccessError(400, 'Free reads must be a whole number from 0 to 100000');
  }
  await query(
    `INSERT INTO reader_access (account_id, org_id, enabled, plan, free_limit, updated_by, updated_at)
     VALUES ($1, $2, COALESCE($3, false), COALESCE($4, 'trial'), COALESCE($5, ${DEFAULT_FREE_LIMIT}), $6, now())
     ON CONFLICT (account_id) DO UPDATE SET
       enabled    = COALESCE($3, reader_access.enabled),
       plan       = COALESCE($4, reader_access.plan),
       free_limit = COALESCE($5, reader_access.free_limit),
       updated_by = $6,
       updated_at = now()`,
    [accountId, acct.orgId, enabled ?? null, plan ?? null, freeLimit ?? null, actorName],
  );
  return getLenderUsage(accountId);
}

module.exports = {
  LENDER_DOC_TYPES, DEFAULT_FREE_LIMIT, ReaderAccessError,
  getAccess, reserveRead, recordRead, getLenderUsage, setLenderAccess,
};
