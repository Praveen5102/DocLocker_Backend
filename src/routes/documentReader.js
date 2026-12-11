const express = require('express');
const multer = require('multer');
const { verifyJWT, requireSuperAdmin } = require('../middleware/auth');
const { logAudit } = require('../services/auditLog');
const crypto = require('crypto');
const { readDocument, checkRequest, ReaderError } = require('../services/documentReader');
const { findById } = require('../services/accounts');
const {
  getAccess, reserveRead, recordRead, getLenderUsage, setLenderAccess, ReaderAccessError,
} = require('../services/readerAccess');

const router = express.Router();

const isLender = (req) => req.admin?.role === 'banker';

// Lenders use the reader as a metered trial (services/readerAccess.js); staff
// use it freely. Returns a release() for a lender's reserved read, else null.
const reserveFor = (req, docType) => (isLender(req) ? reserveRead(req.admin, docType) : Promise.resolve(null));

function sendError(res, err, label) {
  if (err instanceof ReaderAccessError) return res.status(err.status).json({ success: false, error: err.message, ...err.extra });
  if (err instanceof ReaderError) return res.status(err.status).json({ success: false, error: err.message });
  console.error(`${label}:`, err.message);
  return res.status(500).json({ success: false, error: 'Internal server error' });
}

// Memory storage — files are forwarded straight through to the reader and
// never touch our own Drive storage, so there's nothing to clean up.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 4 },
});

// POST /api/document-reader/extract — staff, and lenders the superadmin has
// switched on (their types only, counted against their free reads).
// Body (multipart/form-data): doc_type, files (1-4), consent (aadhaar only).
// Standalone verification tool: nothing is saved to Drive or attached to a
// student record.
router.post('/extract', verifyJWT, upload.array('files', 4), async (req, res) => {
  let release = null;
  try {
    const docType = req.body.doc_type;
    const files = req.files || [];
    release = await reserveFor(req, docType);
    const data = await readDocument(docType, files, { consent: req.body.consent === 'yes' });
    if (release) await recordRead(req.admin, docType, { fileCount: files.length, seconds: data?.seconds ?? null });

    logAudit({
      actor: req.admin.name, role: req.admin.role, action: 'document_reader.extract',
      target: docType, details: { fileCount: files.length, seconds: data?.seconds ?? null },
    });

    const readerAccess = release ? await getAccess(req.admin.id) : undefined;
    res.json({ success: true, result: data, ...(readerAccess && { readerAccess }) });
  } catch (err) {
    sendError(res, err, 'documentReader extract error');
  } finally {
    release?.();
  }
});

// ── Background reads (bank statements) ──────────────────────────────────────
// A scanned statement can take many minutes, so the browser doesn't hold one
// request open: it starts a job, then asks for the result every few seconds.
// A job belongs to the staff member who started it; the result is held in
// memory only until it is collected (or 30 minutes pass) — nothing is saved.
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_RUNNING_PER_PERSON = 3;
const jobs = new Map(); // id -> { owner, docType, status, result, error, code, startedAt, finishedAt }

function sweepJobs() {
  const now = Date.now();
  for (const [id, j] of jobs) if (now - j.startedAt > JOB_TTL_MS + 15 * 60 * 1000 || (j.finishedAt && now - j.finishedAt > JOB_TTL_MS)) jobs.delete(id);
}

// POST /api/document-reader/jobs — same body as /extract, plus password
// (bank statements). → { jobId }
router.post('/jobs', verifyJWT, upload.array('files', 4), async (req, res) => {
  let release = null;
  try {
    sweepJobs();
    const docType = req.body.doc_type;
    const files = req.files || [];
    checkRequest(docType, files);
    const running = [...jobs.values()].filter((j) => j.owner === req.admin.id && j.status === 'running').length;
    if (running >= MAX_RUNNING_PER_PERSON) {
      return res.status(429).json({ success: false, error: 'You already have documents being read. Wait for them to finish.' });
    }
    release = await reserveFor(req, docType);

    const id = crypto.randomUUID();
    const job = { owner: req.admin.id, docType, status: 'running', startedAt: Date.now() };
    jobs.set(id, job);
    const actor = { ...req.admin };
    const done = release;
    release = null; // the job releases it when the read ends
    readDocument(docType, files, { consent: req.body.consent === 'yes', password: req.body.password })
      .then(async (data) => {
        if (done) {
          await recordRead(actor, docType, { fileCount: files.length, seconds: data?.seconds ?? null })
            .catch((err) => console.error('reader usage record failed:', err.message));
          job.readerAccess = await getAccess(actor.id).catch(() => undefined);
        }
        Object.assign(job, { status: 'done', result: data, finishedAt: Date.now() });
        logAudit({ actor: actor.name, role: actor.role, action: 'document_reader.extract', target: docType, details: { fileCount: files.length, seconds: data?.seconds ?? null } });
      })
      .catch((err) => {
        const known = err instanceof ReaderError;
        if (!known) console.error('documentReader job error:', err.message);
        Object.assign(job, { status: 'failed', error: known ? err.message : 'Internal server error', code: known ? err.status : 500, finishedAt: Date.now() });
      })
      .finally(() => done?.());
    res.status(202).json({ success: true, jobId: id });
  } catch (err) {
    sendError(res, err, 'documentReader job start error');
  } finally {
    release?.();
  }
});

// GET /api/document-reader/jobs/:id → { status: running | done | failed, ... }
router.get('/jobs/:id', verifyJWT, (req, res) => {
  const job = jobs.get(req.params.id);
  // Someone else's job looks exactly like a missing one.
  if (!job || job.owner !== req.admin.id) return res.status(404).json({ success: false, error: 'This read has expired. Start it again.' });
  const seconds = Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000);
  if (job.status === 'running') return res.json({ success: true, status: 'running', seconds });
  jobs.delete(req.params.id); // handed over once
  if (job.status === 'failed') return res.status(job.code || 500).json({ success: false, status: 'failed', error: job.error });
  res.json({ success: true, status: 'done', seconds, result: job.result, ...(job.readerAccess && { readerAccess: job.readerAccess }) });
});

// ── Access ───────────────────────────────────────────────────────────────────
// GET /api/document-reader/access — what the signed-in person may read.
router.get('/access', verifyJWT, async (req, res) => {
  try {
    if (!isLender(req)) return res.json({ success: true, access: { staff: true, enabled: true, canRead: true, plan: 'staff', remaining: null } });
    res.json({ success: true, access: await getAccess(req.admin.id) });
  } catch (err) {
    sendError(res, err, 'reader access error');
  }
});

// GET /api/document-reader/lenders/:id/access — superadmin: a lender's
// access and usage.
router.get('/lenders/:id/access', verifyJWT, requireSuperAdmin, async (req, res) => {
  try {
    res.json({ success: true, access: await getLenderUsage(req.params.id) });
  } catch (err) {
    sendError(res, err, 'reader lender access error');
  }
});

// PUT /api/document-reader/lenders/:id/access { enabled?, plan?, freeLimit? }
router.put('/lenders/:id/access', verifyJWT, requireSuperAdmin, express.json(), async (req, res) => {
  try {
    const { enabled, plan, freeLimit } = req.body || {};
    const change = {
      ...(typeof enabled === 'boolean' && { enabled }),
      ...(plan !== undefined && { plan }),
      ...(freeLimit !== undefined && { freeLimit: Number(freeLimit) }),
    };
    const access = await setLenderAccess(req.params.id, change, req.admin.name);
    const lender = await findById(req.params.id);
    logAudit({
      actor: req.admin.name, role: req.admin.role, action: 'document_reader.access_change',
      target: lender?.name || req.params.id, details: { ...change, lender: lender?.bank || '' },
    });
    res.json({ success: true, access });
  } catch (err) {
    sendError(res, err, 'reader lender access update error');
  }
});

module.exports = router;
