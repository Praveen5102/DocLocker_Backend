// Lender KYC: the lender contact's details (branch, designation, phones, the
// code we use with them, what they cover) and their ID / authorisation
// documents. The bank (lender name) and email live on the account itself.
//
// Documents are encrypted in the bucket exactly like student documents and
// served only to staff who may manage that lender (routes/admins.js).

const crypto = require('crypto');
const { query } = require('../db');
const { putEncrypted, getDecrypted } = require('./objectStore');
const { isValidIndianMobile, normalizeIndianMobile } = require('./contactValidation');

const DOC_KINDS = {
  employee_id: 'Employee ID card',
  business_card: 'Business card',
  authorisation_letter: 'Authorisation letter',
  other: 'Other document',
};
// Proof of who the contact is and that the lender stands behind them.
const KYC_PROOF = new Set(['employee_id', 'authorisation_letter']);
const DOC_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const MAX_DOCS = 12;
const PRODUCT_TYPES = ['secured', 'unsecured'];
// Why staff sent a document back (shown to the lender with the note).
const REJECT_REASONS = {
  blank: 'Blank or empty image',
  unreadable: 'Blurry or unreadable',
  wrong_document: 'Wrong document',
  expired: 'Expired',
  name_mismatch: 'Name does not match',
  incomplete: 'Cut off or incomplete',
  other: 'Other',
};

class LenderProfileError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanBlock = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, max);

// input → the stored shape, or a LenderProfileError naming the first problem.
// partial: an edit that only sends some fields keeps the others.
function validate(input = {}, existing = null) {
  const pick = (k) => (input[k] !== undefined ? input[k] : existing?.[k]);
  const p = {
    contactName: clean(pick('contactName'), 80),
    designation: clean(pick('designation'), 80),
    branchName: clean(pick('branchName'), 120),
    city: clean(pick('city'), 80),
    branchAddress: cleanBlock(pick('branchAddress'), 400),
    mobile: normalizeIndianMobile(pick('mobile') || ''),
    landline: clean(pick('landline'), 30),
    lenderCode: clean(pick('lenderCode'), 60),
    notes: cleanBlock(pick('notes'), 1500),
    pincode: clean(pick('pincode'), 10),
  };
  // The branch pin, from the map picker (both or neither).
  const lat = Number(pick('latitude'));
  const lng = Number(pick('longitude'));
  const hasPin = pick('latitude') !== null && pick('latitude') !== undefined && pick('latitude') !== ''
    && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  p.latitude = hasPin ? Math.round(lat * 1e6) / 1e6 : null;
  p.longitude = hasPin ? Math.round(lng * 1e6) / 1e6 : null;
  const products = input.products !== undefined ? input.products : existing?.products;
  p.products = {
    types: (Array.isArray(products?.types) ? products.types : []).filter((t) => PRODUCT_TYPES.includes(t)),
    countries: clean(products?.countries, 200),
    courses: clean(products?.courses, 200),
  };

  if (p.contactName.length < 2) throw new LenderProfileError('Enter the contact person’s name');
  if (!p.designation) throw new LenderProfileError('Enter the contact’s designation or role');
  if (!p.branchName) throw new LenderProfileError('Enter the branch name');
  if (!p.city) throw new LenderProfileError('Enter the branch city');
  if (!isValidIndianMobile(p.mobile)) throw new LenderProfileError('Enter a valid 10-digit mobile number');
  if (p.landline && !/^[0-9+()\-\s]{6,30}$/.test(p.landline)) throw new LenderProfileError('Enter the landline as digits only (with the STD code)');
  if (p.pincode && !/^[1-9][0-9]{5}$/.test(p.pincode)) throw new LenderProfileError('Enter a 6-digit PIN code');
  return p;
}

const toProfile = (r) => (r ? {
  contactName: r.contact_name || '', designation: r.designation || '', branchName: r.branch_name || '',
  city: r.city || '', branchAddress: r.branch_address || '', mobile: r.mobile || '', landline: r.landline || '',
  lenderCode: r.lender_code || '', products: r.products || {}, notes: r.notes || '',
  pincode: r.pincode || '', latitude: r.latitude ?? null, longitude: r.longitude ?? null,
  updatedBy: r.updated_by || '', updatedAt: r.updated_at ? r.updated_at.toISOString() : null,
} : null);

const toDocument = (r) => ({
  id: r.id, kind: r.kind, kindLabel: DOC_KINDS[r.kind] || r.kind, name: r.file_name, mimeType: r.mime_type,
  size: Number(r.size_bytes), uploadedBy: r.uploaded_by || '', uploadedAt: r.created_at.toISOString(),
  status: r.rejected_at ? 'rejected' : 'ok',
  rejection: r.rejected_at ? {
    reason: r.reject_reason, reasonLabel: REJECT_REASONS[r.reject_reason] || r.reject_reason || 'Rejected',
    note: r.reject_note || '', by: r.rejected_by || '', at: r.rejected_at.toISOString(),
  } : null,
});

async function getProfile(accountId) {
  const { rows } = await query('SELECT * FROM lender_profiles WHERE account_id = $1', [accountId]);
  return toProfile(rows[0]);
}

async function listDocuments(accountId) {
  const { rows } = await query(
    'SELECT * FROM lender_documents WHERE account_id = $1 AND deleted_at IS NULL ORDER BY created_at',
    [accountId],
  );
  return rows.map(toDocument);
}

// Complete when every required detail is in, one accepted proof document is
// on file, and nothing staff rejected is still waiting for a new upload.
function kycStatus(profile, documents) {
  const missing = [];
  const rejected = documents.filter((d) => d.status === 'rejected');
  if (!profile) missing.push('details');
  if (!documents.some((d) => KYC_PROOF.has(d.kind) && d.status !== 'rejected')) missing.push('ID or authorisation letter');
  for (const d of rejected) missing.push(`new ${d.kindLabel.replace(/^./, (c) => c.toLowerCase())}`);
  return { complete: missing.length === 0, missing, rejected: rejected.length };
}

// The contact person is the lender account itself, so their name comes from
// the account unless one is given.
async function saveProfile(account, input, by) {
  const existing = await getProfile(account.id);
  const p = validate({ ...input, contactName: input?.contactName || existing?.contactName || account.name }, existing);
  await query(
    `INSERT INTO lender_profiles (account_id, org_id, contact_name, designation, branch_name, city, branch_address,
       mobile, landline, lender_code, products, notes, updated_by, pincode, latitude, longitude, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now())
     ON CONFLICT (account_id) DO UPDATE SET contact_name = $3, designation = $4, branch_name = $5, city = $6,
       branch_address = $7, mobile = $8, landline = $9, lender_code = $10, products = $11, notes = $12,
       updated_by = $13, pincode = $14, latitude = $15, longitude = $16, updated_at = now()`,
    [account.id, account.orgId, p.contactName, p.designation, p.branchName, p.city, p.branchAddress || null,
      p.mobile, p.landline || null, p.lenderCode || null, p.products, p.notes || null, by,
      p.pincode || null, p.latitude, p.longitude],
  );
  forgetKyc(account.id);
  // Which fields changed, for the audit entry (names only, never values).
  const changed = existing ? Object.keys(p).filter((k) => JSON.stringify(p[k]) !== JSON.stringify(existing[k] ?? (k === 'products' ? {} : ''))) : Object.keys(p);
  return { profile: await getProfile(account.id), changed, created: !existing };
}

const cleanFileName = (name) => String(name || 'document').replace(/[\\/\x00-\x1f]/g, '_').slice(0, 160) || 'document';

async function storeDocument(account, { kind, file }, by) {
  if (!DOC_KINDS[kind]) throw new LenderProfileError('Choose what kind of document this is');
  if (!file || !file.buffer?.length) throw new LenderProfileError('Choose a file to upload');
  if (!DOC_TYPES.has(file.mimetype)) throw new LenderProfileError('Upload a PDF, JPG, PNG or WEBP file');
  if (file.size > MAX_DOC_BYTES) throw new LenderProfileError('The file is over 10 MB');
  const { rows: [{ n }] } = await query('SELECT count(*)::int AS n FROM lender_documents WHERE account_id = $1 AND deleted_at IS NULL', [account.id]);
  if (n >= MAX_DOCS) throw new LenderProfileError(`A lender can have at most ${MAX_DOCS} documents — remove one first`);

  const id = crypto.randomUUID();
  const key = `orgs/${account.orgId}/lenders/${account.id}/${id}`;
  const stored = await putEncrypted(key, file.buffer);
  await query(
    `INSERT INTO lender_documents (id, account_id, org_id, kind, file_name, mime_type, size_bytes, storage_key, sha256, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, account.id, account.orgId, kind, cleanFileName(file.originalname), file.mimetype, stored.sizeBytes, key, stored.sha256, by],
  );
  // A new upload replaces any rejected document of the same kind.
  await query(
    `UPDATE lender_documents SET deleted_at = now(), replaced_by = $3
     WHERE account_id = $1 AND kind = $2 AND rejected_at IS NOT NULL AND deleted_at IS NULL`,
    [account.id, kind, id],
  );
  const { rows } = await query('SELECT * FROM lender_documents WHERE id = $1', [id]);
  forgetKyc(account.id);
  return toDocument(rows[0]);
}

// Staff send a document back: the lender must upload a new one before they
// can open student files again.
async function rejectDocument(accountId, documentId, { reason, note }, by) {
  if (!/^[0-9a-f-]{36}$/i.test(String(documentId))) return null;
  if (!REJECT_REASONS[reason]) throw new LenderProfileError('Choose why this document is being rejected');
  const cleanNote = cleanBlock(note, 300);
  if (reason === 'other' && cleanNote.length < 3) throw new LenderProfileError('Write what is wrong with the document');
  const { rows } = await query(
    `UPDATE lender_documents SET rejected_at = now(), rejected_by = $3, reject_reason = $4, reject_note = $5
     WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL RETURNING *`,
    [documentId, accountId, by, reason, cleanNote || null],
  );
  forgetKyc(accountId);
  return rows[0] ? toDocument(rows[0]) : null;
}

// Undo a rejection made by mistake.
async function acceptDocument(accountId, documentId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(documentId))) return null;
  const { rows } = await query(
    `UPDATE lender_documents SET rejected_at = NULL, rejected_by = NULL, reject_reason = NULL, reject_note = NULL
     WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL AND rejected_at IS NOT NULL RETURNING *`,
    [documentId, accountId],
  );
  forgetKyc(accountId);
  return rows[0] ? toDocument(rows[0]) : null;
}

// → { document, buffer } or null. Only this lender's live documents.
async function readDocument(accountId, documentId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(documentId))) return null;
  const { rows } = await query(
    'SELECT * FROM lender_documents WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL',
    [documentId, accountId],
  );
  if (!rows[0]) return null;
  return { document: toDocument(rows[0]), buffer: await getDecrypted(rows[0].storage_key, rows[0].sha256) };
}

// Marked removed (the encrypted copy stays, like a replaced student file).
async function removeDocument(accountId, documentId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(documentId))) return null;
  const { rows } = await query(
    'UPDATE lender_documents SET deleted_at = now() WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL RETURNING *',
    [documentId, accountId],
  );
  forgetKyc(accountId);
  return rows[0] ? toDocument(rows[0]) : null;
}

// Is this lender's KYC complete? Asked on every request a lender makes
// (middleware/auth.js), so the answer is remembered for a minute; any change
// to their details or documents forgets it at once.
const KYC_TTL_MS = 60 * 1000;
const kycCache = new Map();
function forgetKyc(accountId) { kycCache.delete(accountId); }
async function isKycComplete(accountId) {
  const hit = kycCache.get(accountId);
  if (hit && hit.expires > Date.now()) return hit.complete;
  const [profile, documents] = await Promise.all([getProfile(accountId), listDocuments(accountId)]);
  const { complete } = kycStatus(profile, documents);
  if (kycCache.size > 2000) kycCache.clear();
  kycCache.set(accountId, { complete, expires: Date.now() + KYC_TTL_MS });
  return complete;
}

// Every stored file of a lender, removed ones too (for deleting the account).
async function storageKeysOf(accountId) {
  const { rows } = await query('SELECT storage_key FROM lender_documents WHERE account_id = $1', [accountId]);
  return rows.map((r) => r.storage_key);
}

// For the lenders list: each lender's details and KYC state in one query.
async function profilesFor(accountIds) {
  if (!accountIds.length) return new Map();
  const [{ rows: profiles }, { rows: docs }] = await Promise.all([
    query('SELECT * FROM lender_profiles WHERE account_id = ANY($1::uuid[])', [accountIds]),
    query('SELECT * FROM lender_documents WHERE account_id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY created_at', [accountIds]),
  ]);
  const out = new Map(accountIds.map((id) => [id, { profile: null, documents: [] }]));
  for (const r of profiles) out.get(r.account_id).profile = toProfile(r);
  for (const r of docs) out.get(r.account_id).documents.push(toDocument(r));
  for (const v of out.values()) v.kyc = kycStatus(v.profile, v.documents);
  return out;
}

module.exports = {
  DOC_KINDS, PRODUCT_TYPES, REJECT_REASONS, LenderProfileError,
  rejectDocument, acceptDocument, validate, getProfile, saveProfile, listDocuments, storeDocument, readDocument, removeDocument, kycStatus, profilesFor, storageKeysOf, isKycComplete, forgetKyc,
};
