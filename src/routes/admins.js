const express = require('express');
const { verifyJWT, requireStaff, requireCompanyAdmin } = require('../middleware/auth');
const { advisorsCache, studentsCache } = require('../services/cache');
const { logAudit } = require('../services/auditLog');
const { scopeOrgIds } = require('../services/tenantScope');
const { sessionPayload } = require('../services/session');
const accounts = require('../services/accounts');
const { getCompany } = require('../services/companies');
const multer = require('multer');
const lenders = require('../services/lenderProfiles');
const { deleteObject } = require('../services/objectStore');

// Lender KYC documents: memory only, straight to the encrypted bucket.
const kycUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

const router = express.Router();

// Who manages what is decided in services/accounts.js (canManage):
// superadmin → anyone; company admin → their company's admins, staff and
// lenders; staff (advisor) → their company's lenders; lenders → nobody.

function sendError(res, err, fallback = 'Internal server error') {
  if (err instanceof accounts.AccountError || err instanceof lenders.LenderProfileError) {
    return res.status(err.status).json({ success: false, error: err.message });
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ success: false, error: 'The file is over 10 MB' });
  console.error('accounts route error:', err.message);
  return res.status(500).json({ success: false, error: fallback });
}

async function loadManageable(req, res) {
  const target = await accounts.findById(req.params.id);
  // Outside the caller's companies it simply doesn't exist for them.
  const ids = await scopeOrgIds();
  if (!target || (ids && !ids.includes(target.orgId))) {
    res.status(404).json({ success: false, error: 'Account not found' });
    return null;
  }
  if (!accounts.canManage(req.admin, target)) {
    res.status(403).json({ success: false, error: 'You can’t manage this account' });
    return null;
  }
  return target;
}

// GET /api/admins?role=advisor — accounts in the caller's companies (admins)
router.get('/', verifyJWT, requireCompanyAdmin, async (req, res) => {
  try {
    const role = accounts.ROLES.includes(req.query.role) ? [req.query.role] : null;
    const list = await accounts.listAccounts({ orgIds: await scopeOrgIds(), roles: role });
    res.json({ success: true, admins: list.map(accounts.publicAccount) });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/admins/bankers — the company's lenders, for any staff member
// assigning access. Narrower than the full list: no other staff details.
router.get('/bankers', verifyJWT, requireStaff, async (req, res) => {
  try {
    const list = await accounts.listAccounts({ orgIds: await scopeOrgIds(), roles: ['banker'] });
    const kyc = await lenders.profilesFor(list.map((a) => a.id));
    res.json({
      success: true,
      bankers: list.map((a) => ({
        id: a.id, name: a.name, bank: a.bank, email: a.email || '', status: a.status, createdAt: a.createdAt,
        company: { id: a.company.id, name: a.company.name },
        ...kyc.get(a.id),
      })),
    });
  } catch (err) {
    sendError(res, err);
  }
});

// PUT /api/admins/password — change your own password (any signed-in account).
// Must come before /:id routes. Returns a fresh session: the change signs out
// every other device.
router.put('/password', verifyJWT, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, error: 'Enter your current and new password' });
    }
    const me = await accounts.findById(req.admin.id);
    const { valid } = await accounts.verifyPassword(currentPassword, me.passwordHash);
    if (!valid) return res.status(401).json({ success: false, error: 'Current password is incorrect' });
    const updated = await accounts.updateAccount(me.id, { password: newPassword });
    logAudit({ actor: me.name, role: me.role, action: 'admin.change_own_password', target: me.name });
    res.json(sessionPayload(updated));
  } catch (err) {
    sendError(res, err);
  }
});

// ── A lender's own KYC (before /:id, so "me" isn't taken for an id) ────────
// A lender fills these in on their first sign-in; until they're complete the
// server keeps their student files closed (middleware/auth.js).
async function loadMe(req, res) {
  if (req.admin.role !== 'banker') {
    res.status(400).json({ success: false, error: 'Only lender accounts have KYC details' });
    return null;
  }
  return accounts.findById(req.admin.id);
}

// GET /api/admins/me/lender-profile → { profile, documents, kyc, account }
router.get('/me/lender-profile', verifyJWT, async (req, res) => {
  try {
    const me = await loadMe(req, res);
    if (!me) return;
    const [profile, documents] = await Promise.all([lenders.getProfile(me.id), lenders.listDocuments(me.id)]);
    res.json({
      success: true, profile, documents, kyc: lenders.kycStatus(profile, documents),
      account: { name: me.name, email: me.email || '', bank: me.bank || '' },
    });
  } catch (err) {
    sendError(res, err);
  }
});

// PUT /api/admins/me/lender-profile { designation, mobile, branchName, ... }
router.put('/me/lender-profile', verifyJWT, async (req, res) => {
  try {
    const me = await loadMe(req, res);
    if (!me) return;
    const { profile, changed, created } = await lenders.saveProfile(me, req.body || {}, me.name);
    if (changed.length) {
      logAudit({
        orgId: me.orgId, actor: me.name, role: 'banker',
        action: created ? 'lender.profile_create' : 'lender.profile_update', target: me.name,
        details: { fields: changed, self: true },
      });
    }
    const documents = await lenders.listDocuments(me.id);
    res.json({ success: true, profile, kyc: lenders.kycStatus(profile, documents) });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/admins/me/lender-documents (multipart: file, kind)
router.post('/me/lender-documents', verifyJWT, (req, res, next) => {
  kycUpload.single('file')(req, res, (err) => (err ? sendError(res, err) : next()));
}, async (req, res) => {
  try {
    const me = await loadMe(req, res);
    if (!me) return;
    const document = await lenders.storeDocument(me, { kind: req.body.kind, file: req.file }, me.name);
    logAudit({
      orgId: me.orgId, actor: me.name, role: 'banker', action: 'lender.document_upload',
      target: me.name, details: { kind: document.kind, fileName: document.name, self: true },
    });
    res.json({ success: true, document });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/admins/me/lender-documents/:docId?mode=download
router.get('/me/lender-documents/:docId', verifyJWT, async (req, res) => {
  try {
    const me = await loadMe(req, res);
    if (!me) return;
    const found = await lenders.readDocument(me.id, req.params.docId);
    if (!found) return res.status(404).json({ success: false, error: 'Document not found' });
    const mode = req.query.mode === 'download' ? 'download' : 'view';
    const safeName = found.document.name.replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', found.document.mimeType);
    res.setHeader('Content-Disposition', `${mode === 'download' ? 'attachment' : 'inline'}; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Length', found.buffer.length);
    res.end(found.buffer);
  } catch (err) {
    sendError(res, err);
  }
});

// DELETE /api/admins/me/lender-documents/:docId
router.delete('/me/lender-documents/:docId', verifyJWT, async (req, res) => {
  try {
    const me = await loadMe(req, res);
    if (!me) return;
    const removed = await lenders.removeDocument(me.id, req.params.docId);
    if (!removed) return res.status(404).json({ success: false, error: 'Document not found' });
    logAudit({
      orgId: me.orgId, actor: me.name, role: 'banker', action: 'lender.document_remove',
      target: me.name, details: { kind: removed.kind, fileName: removed.name, self: true },
    });
    res.json({ success: true });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/admins { name, email, role, password, bank?, companyId?, profile? }
// profile: a lender's KYC details (services/lenderProfiles.js), required for
// a new lender and checked before the account is created.
router.post('/', verifyJWT, requireStaff, async (req, res) => {
  try {
    const { name, email, role, password, bank, companyId, profile } = req.body || {};
    if (role === 'banker') lenders.validate({ ...(profile || {}), contactName: profile?.contactName || name });
    const orgId = req.admin.role === 'superadmin' && companyId ? companyId : req.admin.orgId;
    if (orgId !== req.admin.orgId && !(await getCompany(orgId))) {
      return res.status(404).json({ success: false, error: 'Company not found' });
    }
    if (!accounts.canManage(req.admin, { role, orgId })) {
      return res.status(403).json({ success: false, error: 'You can’t create this kind of account' });
    }
    const created = await accounts.createAccount({ orgId, name, email, role, bank, password, createdBy: req.admin.name });
    advisorsCache.clear();
    logAudit({ actor: req.admin.name, role: req.admin.role, action: 'admin.create', target: created.name, details: { role, email: created.email } });
    if (role === 'banker') {
      await lenders.saveProfile(created, profile, req.admin.name);
      logAudit({ actor: req.admin.name, role: req.admin.role, action: 'lender.profile_create', target: created.name, details: { bank: created.bank } });
    }
    res.json({ success: true, account: accounts.publicAccount(created) });
  } catch (err) {
    sendError(res, err);
  }
});

// PUT /api/admins/:id { email?, bank?, role?, status? }
router.put('/:id', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadManageable(req, res);
    if (!target) return;
    const { email, bank, role, status } = req.body || {};
    if (target.id === req.admin.id && (role !== undefined || status !== undefined)) {
      return res.status(400).json({ success: false, error: 'You can’t change your own role or status' });
    }
    if (role !== undefined && !accounts.canManage(req.admin, { role, orgId: target.orgId })) {
      return res.status(403).json({ success: false, error: 'You can’t give this role' });
    }
    const demoting = (role !== undefined && role !== 'superadmin') || status === 'disabled';
    if (demoting && (await accounts.isLastSuperadmin(target))) {
      return res.status(400).json({ success: false, error: 'This is the last active super admin' });
    }
    const updated = await accounts.updateAccount(target.id, { email, bank, role, status });
    advisorsCache.clear();
    studentsCache.clear();
    logAudit({
      orgId: target.orgId, actor: req.admin.name, role: req.admin.role, action: 'admin.update', target: target.name,
      details: {
        ...(email !== undefined ? { email: updated.email } : {}),
        ...(role !== undefined && role !== target.role ? { role, previousRole: target.role } : {}),
        ...(status !== undefined && status !== target.status ? { status } : {}),
        ...(bank !== undefined && bank !== target.bank ? { bank } : {}),
      },
    });
    res.json({ success: true, account: accounts.publicAccount(updated) });
  } catch (err) {
    sendError(res, err);
  }
});

// PUT /api/admins/:id/reset-password { newPassword }
router.put('/:id/reset-password', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadManageable(req, res);
    if (!target) return;
    await accounts.updateAccount(target.id, { password: req.body?.newPassword });
    logAudit({ actor: req.admin.name, role: req.admin.role, action: 'admin.reset_password', target: target.name });
    res.json({ success: true });
  } catch (err) {
    sendError(res, err);
  }
});

// DELETE /api/admins/:id
router.delete('/:id', verifyJWT, requireStaff, async (req, res) => {
  try {
    if (req.params.id === req.admin.id) return res.status(400).json({ success: false, error: 'You can’t delete your own account' });
    const target = await loadManageable(req, res);
    if (!target) return;
    if (await accounts.isLastSuperadmin(target)) {
      return res.status(400).json({ success: false, error: 'This is the last active super admin' });
    }
    // A lender's KYC files go with the account (their rows cascade).
    const kycKeys = target.role === 'banker' ? await lenders.storageKeysOf(target.id) : [];
    await accounts.deleteAccount(target.id);
    advisorsCache.clear();
    const removed = await Promise.allSettled(kycKeys.map((k) => deleteObject(k)));
    const failed = removed.filter((r) => r.status === 'rejected').length;
    if (failed) console.warn(`[lenders] account deleted but ${failed} KYC file(s) could not be removed`);
    logAudit({ actor: req.admin.name, role: req.admin.role, action: 'admin.delete', target: target.name, details: { role: target.role, ...(kycKeys.length && { kycFiles: kycKeys.length }) } });
    res.json({ success: true });
  } catch (err) {
    sendError(res, err);
  }
});

// ── Lender KYC ────────────────────────────────────────────────────────────
// Details and documents of a lender account, for staff who may manage it.
async function loadLender(req, res) {
  const target = await loadManageable(req, res);
  if (!target) return null;
  if (target.role !== 'banker') {
    res.status(400).json({ success: false, error: 'Only lender accounts have KYC details' });
    return null;
  }
  return target;
}

// GET /api/admins/:id/lender-profile → { profile, documents, kyc }
router.get('/:id/lender-profile', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadLender(req, res);
    if (!target) return;
    const [profile, documents] = await Promise.all([lenders.getProfile(target.id), lenders.listDocuments(target.id)]);
    res.json({ success: true, profile, documents, kyc: lenders.kycStatus(profile, documents) });
  } catch (err) {
    sendError(res, err);
  }
});

// PUT /api/admins/:id/lender-profile { contactName, designation, ... }
router.put('/:id/lender-profile', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadLender(req, res);
    if (!target) return;
    const { profile, changed, created } = await lenders.saveProfile(target, req.body || {}, req.admin.name);
    if (changed.length) {
      logAudit({
        orgId: target.orgId, actor: req.admin.name, role: req.admin.role,
        action: created ? 'lender.profile_create' : 'lender.profile_update', target: target.name,
        details: { fields: changed },
      });
    }
    res.json({ success: true, profile });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/admins/:id/lender-documents (multipart: file, kind)
router.post('/:id/lender-documents', verifyJWT, requireStaff, (req, res, next) => {
  kycUpload.single('file')(req, res, (err) => (err ? sendError(res, err) : next()));
}, async (req, res) => {
  try {
    const target = await loadLender(req, res);
    if (!target) return;
    const document = await lenders.storeDocument(target, { kind: req.body.kind, file: req.file }, req.admin.name);
    logAudit({
      orgId: target.orgId, actor: req.admin.name, role: req.admin.role, action: 'lender.document_upload',
      target: target.name, details: { kind: document.kind, fileName: document.name },
    });
    res.json({ success: true, document });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/admins/:id/lender-documents/:docId?mode=download — the file itself
router.get('/:id/lender-documents/:docId', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadLender(req, res);
    if (!target) return;
    const found = await lenders.readDocument(target.id, req.params.docId);
    if (!found) return res.status(404).json({ success: false, error: 'Document not found' });
    const mode = req.query.mode === 'download' ? 'download' : 'view';
    logAudit({
      orgId: target.orgId, actor: req.admin.name, role: req.admin.role, action: 'lender.document_view',
      target: target.name, details: { kind: found.document.kind, fileName: found.document.name, mode },
    });
    const safeName = found.document.name.replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', found.document.mimeType);
    res.setHeader('Content-Disposition', `${mode === 'download' ? 'attachment' : 'inline'}; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Length', found.buffer.length);
    res.end(found.buffer);
  } catch (err) {
    sendError(res, err);
  }
});

// DELETE /api/admins/:id/lender-documents/:docId
router.delete('/:id/lender-documents/:docId', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadLender(req, res);
    if (!target) return;
    const removed = await lenders.removeDocument(target.id, req.params.docId);
    if (!removed) return res.status(404).json({ success: false, error: 'Document not found' });
    logAudit({
      orgId: target.orgId, actor: req.admin.name, role: req.admin.role, action: 'lender.document_remove',
      target: target.name, details: { kind: removed.kind, fileName: removed.name },
    });
    res.json({ success: true });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/admins/:id/lender-documents/:docId/reject { reason, note }
// The lender is asked to upload a new one before opening student files.
router.post('/:id/lender-documents/:docId/reject', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadLender(req, res);
    if (!target) return;
    const document = await lenders.rejectDocument(target.id, req.params.docId, req.body || {}, req.admin.name);
    if (!document) return res.status(404).json({ success: false, error: 'Document not found' });
    logAudit({
      orgId: target.orgId, actor: req.admin.name, role: req.admin.role, action: 'lender.document_reject',
      target: target.name,
      details: { kind: document.kind, fileName: document.name, reason: document.rejection.reasonLabel, ...(document.rejection.note && { note: document.rejection.note }) },
    });
    res.json({ success: true, document });
  } catch (err) {
    sendError(res, err);
  }
});

// DELETE /api/admins/:id/lender-documents/:docId/reject — undo a rejection
router.delete('/:id/lender-documents/:docId/reject', verifyJWT, requireStaff, async (req, res) => {
  try {
    const target = await loadLender(req, res);
    if (!target) return;
    const document = await lenders.acceptDocument(target.id, req.params.docId);
    if (!document) return res.status(404).json({ success: false, error: 'Document not found or not rejected' });
    logAudit({
      orgId: target.orgId, actor: req.admin.name, role: req.admin.role, action: 'lender.document_unreject',
      target: target.name, details: { kind: document.kind, fileName: document.name },
    });
    res.json({ success: true, document });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
