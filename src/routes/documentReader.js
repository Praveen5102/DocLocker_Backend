const express = require('express');
const multer = require('multer');
const { verifyJWT, requireStaff } = require('../middleware/auth');
const { logAudit } = require('../services/auditLog');
const crypto = require('crypto');
const { readDocument, checkRequest, ReaderError } = require('../services/documentReader');

const router = express.Router();

// Memory storage — files are forwarded straight through to the reader and
// never touch our own Drive storage, so there's nothing to clean up.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 4 },
});

// POST /api/document-reader/extract — staff only (superadmin/advisor).
// Body (multipart/form-data): doc_type, files (1-4), consent (aadhaar only).
// Standalone verification tool: nothing is saved to Drive or attached to a
// student record.
router.post('/extract', verifyJWT, requireStaff, upload.array('files', 4), async (req, res) => {
  try {
    const docType = req.body.doc_type;
    const files = req.files || [];
    const data = await readDocument(docType, files, { consent: req.body.consent === 'yes' });

    logAudit({
      actor: req.admin.name, role: req.admin.role, action: 'document_reader.extract',
      target: docType, details: { fileCount: files.length, seconds: data?.seconds ?? null },
    });

    res.json({ success: true, result: data });
  } catch (err) {
    if (err instanceof ReaderError) {
      return res.status(err.status).json({ success: false, error: err.message });
    }
    console.error('documentReader extract error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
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
router.post('/jobs', verifyJWT, requireStaff, upload.array('files', 4), (req, res) => {
  try {
    sweepJobs();
    const docType = req.body.doc_type;
    const files = req.files || [];
    checkRequest(docType, files);
    const running = [...jobs.values()].filter((j) => j.owner === req.admin.id && j.status === 'running').length;
    if (running >= MAX_RUNNING_PER_PERSON) {
      return res.status(429).json({ success: false, error: 'You already have documents being read. Wait for them to finish.' });
    }

    const id = crypto.randomUUID();
    const job = { owner: req.admin.id, docType, status: 'running', startedAt: Date.now() };
    jobs.set(id, job);
    const actor = { name: req.admin.name, role: req.admin.role };
    readDocument(docType, files, { consent: req.body.consent === 'yes', password: req.body.password })
      .then((data) => {
        Object.assign(job, { status: 'done', result: data, finishedAt: Date.now() });
        logAudit({ actor: actor.name, role: actor.role, action: 'document_reader.extract', target: docType, details: { fileCount: files.length, seconds: data?.seconds ?? null } });
      })
      .catch((err) => {
        const known = err instanceof ReaderError;
        if (!known) console.error('documentReader job error:', err.message);
        Object.assign(job, { status: 'failed', error: known ? err.message : 'Internal server error', code: known ? err.status : 500, finishedAt: Date.now() });
      });
    res.status(202).json({ success: true, jobId: id });
  } catch (err) {
    if (err instanceof ReaderError) return res.status(err.status).json({ success: false, error: err.message });
    console.error('documentReader job start error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// GET /api/document-reader/jobs/:id → { status: running | done | failed, ... }
router.get('/jobs/:id', verifyJWT, requireStaff, (req, res) => {
  const job = jobs.get(req.params.id);
  // Someone else's job looks exactly like a missing one.
  if (!job || job.owner !== req.admin.id) return res.status(404).json({ success: false, error: 'This read has expired. Start it again.' });
  const seconds = Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000);
  if (job.status === 'running') return res.json({ success: true, status: 'running', seconds });
  jobs.delete(req.params.id); // handed over once
  if (job.status === 'failed') return res.status(job.code || 500).json({ success: false, status: 'failed', error: job.error });
  res.json({ success: true, status: 'done', seconds, result: job.result });
});

module.exports = router;
