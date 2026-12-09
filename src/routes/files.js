const express = require('express');
const multer  = require('multer');
const {
  sanitize, buildFolderKey, cleanFolderKey, folderKeyDisplayName,
  getOrCreate, trashFilesByNameExcept, uploadBuffer,
  findFolderByName, listFilesInFolder, readFileBuffer, trashFile,
} = require('../services/drive');
const { convertToPdf, convertHtmlToPdf } = require('../services/pdf');
const { parseDocument }                  = require('../services/documentParser');
const { buildEligibilityHtml }           = require('../services/eligibilityReport');
const {
  resolveStudent, updateMeta, storeDocument, listDocuments, readDocumentBytes, removeDocument,
} = require('../services/studentStore');
const { visibleFiles, fileBytes } = require('../services/studentFiles');
const { mergeRecord } = require('../services/recordMerge');
const { studentChanged } = require('../services/studentEvents');
const { readerForSlot, slotBase, checkUpload } = require('../services/uploadGate');
const { summarizeResult, toLegacyParsed, readDocument, ReaderError, READER_MIME_TYPES } = require('../services/documentReader');
const { studentsCache }                  = require('../services/cache');
const { verifyJWT, requireStaff, requireApplicant, scopedUpload } = require('../middleware/auth');
const { staffStudent } = require('../services/access');
const { mergeStudentMeta } = require('../services/protectedMeta');
const { logAudit }                       = require('../services/auditLog');
const { findExact }                      = require('../services/consultancies');
const { isRailwayStorageReady }          = require('../db/startup');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

// Staff (advisors) pick consultancies from their company's list; a name
// that isn't listed goes to an admin as a request (routes/consultancies.js),
// so a record save keeps the stored one.
async function keepUnlistedConsultancy(admin, ref, existing, next) {
  if (admin.role === 'superadmin' || admin.role === 'admin' || !isRailwayStorageReady()) return;
  const before = (existing.personalInfo?.consultantNameLoc || '').trim();
  const after = (next.personalInfo?.consultantNameLoc || '').trim();
  if (!after || after === before) return;
  if (await findExact(ref.orgId, after).catch(() => null)) return;
  next.personalInfo = { ...(next.personalInfo || {}), consultantNameLoc: before };
}

// The copy of the record the editor started from (optional; older clients
// don't send it and their save replaces the record as before).
// Returns null when absent, false when it isn't valid JSON.
function parseBase(baseJson) {
  if (baseJson === undefined || baseJson === null || baseJson === '') return null;
  try { return JSON.parse(baseJson); } catch { return false; }
}

// Saves an uploaded (and already converted) document for either kind of
// student. Railway students get an encrypted bucket copy; Drive students
// keep the old flow. Either way the new copy is saved FIRST and only then
// are older versions retired — a failure in between never leaves the
// student without the document.
async function saveUpload(ref, { subFolder, fileName, file, converted, uploadedBy }) {
  const section = sanitize(subFolder);
  const cleanNameNoExt = fileName.replace(/\.[^/.]+$/, '');
  const { pdfBuffer, extractedText } = converted;

  const finalBuffer   = pdfBuffer || file.buffer;
  const finalMimeType = pdfBuffer ? 'application/pdf' : file.mimetype;
  const finalFileName = pdfBuffer ? (cleanNameNoExt + '.pdf') : fileName;

  let uploaded;
  if (ref.kind === 'railway') {
    const saved = await storeDocument(ref, {
      section, fileName: finalFileName, mimeType: finalMimeType, buffer: finalBuffer,
      uploadedBy, replaces: [fileName, cleanNameNoExt + '.pdf'],
    });
    uploaded = { id: saved.id, name: saved.name, webViewLink: null };
  } else {
    const subDir = await getOrCreate(ref.dir.id, section);
    uploaded = await uploadBuffer(subDir.id, finalFileName, finalMimeType, finalBuffer);
    await Promise.all([
      trashFilesByNameExcept(subDir.id, fileName, uploaded.id),
      trashFilesByNameExcept(subDir.id, cleanNameNoExt + '.pdf', uploaded.id),
    ]);
    studentChanged(ref); // Railway uploads report this from storeDocument
  }

  let parsedData = null;
  if (extractedText) {
    const parsed = parseDocument({ subFolder: section, sourceFile: finalFileName, extractedText });
    parsedData = { type: parsed.type, subFolder: section, sourceFile: finalFileName, fields: parsed.fields };
  }

  return { fileId: uploaded.id, webViewLink: uploaded.webViewLink || null, fileName: uploaded.name, parsedData };
}

// Pages already saved for a two-page slot (e.g. the passport photo page when
// the last page arrives), so the new page is checked together with them.
// `replacing` = names this upload overwrites, which aren't context.
const MAX_CONTEXT_BYTES = 20 * 1024 * 1024;
async function slotContextPages(ref, section, fileName, replacing) {
  const base = slotBase(fileName);
  const isSlotPage = (name) => slotBase(name) === base && !replacing.includes(name);
  if (ref.kind === 'railway') {
    const docs = (await listDocuments(ref)).filter((d) => d.section === section && isSlotPage(d.name)).slice(-3);
    const pages = await Promise.all(docs.map(async (d) => {
      const f = await readDocumentBytes(d.id);
      return f && { buffer: f.buffer, mimetype: f.mimeType, originalname: f.name };
    }));
    return pages.filter((pg) => pg && pg.buffer.length <= MAX_CONTEXT_BYTES);
  }
  const subDir = await findFolderByName(ref.dir.id, section);
  if (!subDir) return [];
  const files = (await listFilesInFolder(subDir.id))
    .filter((f) => isSlotPage(f.name) && Number(f.size || 0) <= MAX_CONTEXT_BYTES)
    .slice(0, 3);
  return Promise.all(files.map(async (f) => ({ buffer: await readFileBuffer(f.id), mimetype: f.mimeType, originalname: f.name })));
}

// Reads ID / certificate slots BEFORE saving (services/uploadGate.js): a
// wrong document is rejected and never stored. Every other slot is saved
// as before. Returns { rejected, reason } or { result } (the API fields).
async function processUpload(ref, { subFolder, fileName, file, skipOcr, uploadedBy }) {
  const section = sanitize(subFolder);
  const cleanNameNoExt = fileName.replace(/\.[^/.]+$/, '');
  const docType = readerForSlot(fileName);
  // Certificates always get the old text reading: it's how memos from
  // boards our model doesn't read are recognised.
  const needsText = docType === 'ssc' || docType === 'certificate';
  const convertedP = convertToPdf(file.buffer, file.mimetype, cleanNameNoExt, { skipOcr: skipOcr && !needsText });
  convertedP.catch(() => {}); // awaited below; never an unhandled rejection meanwhile

  let check = null;
  if (docType) {
    // An ITR slot can hold the ITR-V, the full return and Form 16 for one
    // year: they're read together for one combined result.
    const multiPage = docType === 'passport' || docType === 'aadhaar' || docType === 'itr';
    const context = multiPage
      ? await slotContextPages(ref, section, fileName, [fileName, `${cleanNameNoExt}.pdf`]).catch(() => [])
      : [];
    const newPart = { buffer: file.buffer, mimetype: file.mimetype, originalname: file.originalname || fileName };
    // An ITR's every file (ITR-V, full return, Form 16) is a tax document on
    // its own, so the new one is checked alone — an unrelated file can't
    // pass on the strength of the year's first page.
    const alone = docType === 'itr';
    check = await checkUpload({
      docType,
      files: alone ? [newPart] : [...context, newPart],
      ocrText: convertedP.then((c) => c.extractedText),
    });
    if (check.gate.status === 'rejected') return { rejected: true, reason: check.gate.reason, docType };
    // Accepted: the year's files are then read together for one result.
    if (alone && context.length && check.data && check.gate.status === 'accepted') {
      check.data = await readDocument('itr', [...context, newPart].slice(-4)).catch(() => check.data);
    }
  }

  const converted = await convertedP;
  const result = await saveUpload(ref, { subFolder, fileName, file, converted, uploadedBy });
  if (check) {
    result.reader = { gate: check.gate };
    if (check.data) {
      result.reader.extraction = { ...summarizeResult(docType, check.data), gate: check.gate };
      result.reader.parsedData = toLegacyParsed(docType, check.data.flat || {}, { subFolder: section, sourceFile: result.fileName });
    }
  }
  return { result };
}

// Saves one auto-generated report (Student_Summary.pdf / Eligibility_Report.pdf)
// into the student's "Others" section, replacing the previous copy.
async function saveGeneratedPdf(ref, fileName, buffer, uploadedBy) {
  if (ref.kind === 'railway') {
    const saved = await storeDocument(ref, {
      section: 'Others', fileName, mimeType: 'application/pdf', buffer, uploadedBy,
    });
    return { id: saved.id, webViewLink: null };
  }
  const othersDir = await getOrCreate(ref.dir.id, 'Others');
  const uploaded = await uploadBuffer(othersDir.id, fileName, 'application/pdf', buffer);
  await Promise.all([
    trashFilesByNameExcept(ref.dir.id,   fileName, uploaded.id),
    trashFilesByNameExcept(othersDir.id, fileName, uploaded.id),
  ]);
  studentChanged(ref);
  return uploaded;
}

// Summary + (optional) eligibility report; the eligibility report is
// best-effort and never fails the summary save.
async function saveReports(ref, summaryBuf, eligBuf, uploadedBy) {
  const [summaryUploaded, eligUpload] = await Promise.all([
    saveGeneratedPdf(ref, 'Student_Summary.pdf', summaryBuf, uploadedBy),
    eligBuf
      ? saveGeneratedPdf(ref, 'Eligibility_Report.pdf', eligBuf, uploadedBy)
          .catch((e) => { console.error('Eligibility upload failed:', e.message); return null; })
      : Promise.resolve(null),
  ]);
  return {
    success: true,
    fileId: summaryUploaded.id,
    webViewLink: summaryUploaded.webViewLink || null,
    ...(eligUpload && { eligibilityReport: { fileId: eligUpload.id, webViewLink: eligUpload.webViewLink || null } }),
  };
}

// POST /api/upload
// Returns parsedData in response — frontend holds this, no JSON saved
router.post('/upload', verifyJWT, requireStaff, scopedUpload(upload.single('file')), async (req, res) => {
  try {
    const { studentName, subFolder, fileName } = req.body;
    const skipOcr = req.body.skipOcr === '1';
    const file = req.file;
    if (!studentName || !subFolder || !fileName || !file) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    const ref = await staffStudent(req.admin, cleanFolderKey(studentName), { create: true });
    const out = await processUpload(ref, { subFolder, fileName, file, skipOcr, uploadedBy: req.admin.name });
    if (out.rejected) {
      logAudit({
        actor: req.admin.name, role: req.admin.role, action: 'document.rejected',
        target: ref.key, details: { subFolder: sanitize(subFolder), fileName, docType: out.docType },
      });
      return res.status(422).json({ success: false, rejected: true, error: out.reason });
    }
    // Staff adding a document to a student's file is audited like the
    // student's own uploads, under the staff member's name and role.
    logAudit({
      actor: req.admin.name, role: req.admin.role, action: 'document.upload',
      target: ref.key,
      details: { subFolder: sanitize(subFolder), fileName: out.result.fileName, ...(out.result.reader && { check: out.result.reader.gate.status }) },
    });
    res.json({ success: true, ...out.result });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Upload error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ── Super admin: replace or delete one document in a student's file ──────
// Both find the file among the student's own documents first, so an id from
// another student (or another company) is never touched.
const requireSuperadmin = (req, res, next) => (req.admin?.role === 'superadmin'
  ? next()
  : res.status(403).json({ success: false, error: 'Only a super admin can replace or delete documents' }));

async function studentDocument(req) {
  const { studentName, fileId } = req.body || {};
  if (!studentName || !fileId) {
    const err = new Error('Missing studentName or fileId'); err.status = 400; throw err;
  }
  const ref = await staffStudent(req.admin, cleanFolderKey(studentName));
  const file = (await visibleFiles(ref)).find((f) => f.id === String(fileId));
  if (file) file.mimeType = file.mimeType || 'application/pdf';
  if (!file) { const err = new Error('That document is no longer in the student’s file'); err.status = 404; throw err; }
  return { ref, file };
}

// Takes a document out; recoverable (Railway: marked deleted, the encrypted
// copy kept; Drive: moved to the trash).
async function retireDocument(ref, file) {
  if (ref.kind === 'railway') await removeDocument(ref, file.id);
  else { await trashFile(file.id); studentChanged(ref); }
}

// POST /api/documents/replace (multipart: file, studentName, fileId)
// The new file goes into the same folder under the same name (with its own
// extension), through the same checks as any upload; then the old one goes.
router.post('/documents/replace', verifyJWT, requireSuperadmin, scopedUpload(upload.single('file')), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'Choose a file to upload' });
    const { ref, file: old } = await studentDocument(req);
    const ext = (/\.([a-z0-9]+)$/i.exec(req.file.originalname || '') || [])[1];
    const fileName = `${old.name.replace(/\.[^/.]+$/, '')}.${(ext || 'pdf').toLowerCase()}`;
    const out = await processUpload(ref, { subFolder: old.group || 'Others', fileName, file: req.file, skipOcr: false, uploadedBy: req.admin.name });
    if (out.rejected) {
      logAudit({
        actor: req.admin.name, role: req.admin.role, action: 'document.rejected',
        target: ref.key, details: { subFolder: sanitize(old.group || ''), fileName, docType: out.docType },
      });
      return res.status(422).json({ success: false, rejected: true, error: out.reason });
    }
    if (out.result.fileId !== old.id) await retireDocument(ref, old).catch((e) => console.error('Replace: old copy not removed:', e.message));
    studentsCache.clear();
    logAudit({
      actor: req.admin.name, role: req.admin.role, action: 'document.replace', target: ref.key,
      details: { subFolder: sanitize(old.group || ''), fileName: out.result.fileName, previous: old.name },
    });
    res.json({ success: true, ...out.result, previous: { id: old.id, name: old.name } });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Replace document error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// POST /api/documents/analyse { studentName, fileId, fileIds?, docType?, password? }
// Reads a bank statement or income tax return already in the student's file
// (one uploaded before these were read, one whose read timed out, or a
// locked statement with its password) and returns the analysis for the
// profile to keep. fileIds: every page of one slot (an ITR-V + the full
// return), read together. Staff who can see the student may run it; the
// password is passed to the reader only.
const ANALYSE_TYPES = {
  bank_statement: 'a bank statement',
  itr: 'an income tax return',
};
router.post('/documents/analyse', verifyJWT, requireStaff, async (req, res) => {
  try {
    const docType = req.body.docType || 'bank_statement';
    if (!ANALYSE_TYPES[docType]) return res.status(400).json({ success: false, error: 'This document type can’t be analysed.' });
    const { ref, file } = await studentDocument(req);
    const extraIds = (Array.isArray(req.body.fileIds) ? req.body.fileIds : []).map(String).filter((id) => id !== file.id).slice(0, 3);
    const all = extraIds.length ? await visibleFiles(ref) : [];
    const files = [file, ...extraIds.map((id) => all.find((f) => f.id === id)).filter(Boolean)]
      .map((f) => ({ ...f, mimeType: f.mimeType || 'application/pdf' }))
      .filter((f) => READER_MIME_TYPES.has(f.mimeType));
    if (!files.length) {
      return res.status(400).json({ success: false, error: 'Only PDF or image files can be read.' });
    }
    const parts = await Promise.all(files.map(async (f) => ({ buffer: await fileBytes(ref, f), mimetype: f.mimeType, originalname: f.name })));
    let data;
    try {
      data = await readDocument(docType, parts, docType === 'bank_statement' ? { password: req.body.password || '' } : {});
    } catch (err) {
      if (err instanceof ReaderError) return res.status(err.status >= 500 ? 502 : 400).json({ success: false, error: err.message });
      throw err;
    }
    const kind = data?.full?.document_type ?? data?.flat?.document_type;
    if (kind === 'password_protected') {
      return res.status(422).json({ success: false, locked: true, error: req.body.password ? 'That password didn’t open the PDF.' : 'This PDF is locked. Enter its password to read it.' });
    }
    if (kind !== docType) {
      return res.status(422).json({ success: false, error: `This file doesn’t look like ${ANALYSE_TYPES[docType]}, so it couldn’t be analysed.` });
    }
    const extraction = { ...summarizeResult(docType, data), gate: { status: 'accepted', docType } };
    logAudit({
      actor: req.admin.name, role: req.admin.role, action: 'document.extract', target: ref.key,
      details: { docType, fileName: file.name, pages: parts.length, risk: extraction.flat.risk || null },
    });
    res.json({ success: true, extraction });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Analyse document error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// POST /api/documents/delete { studentName, fileId }
router.post('/documents/delete', verifyJWT, requireSuperadmin, async (req, res) => {
  try {
    const { ref, file } = await studentDocument(req);
    await retireDocument(ref, file);
    studentsCache.clear();
    logAudit({
      actor: req.admin.name, role: req.admin.role, action: 'document.delete', target: ref.key,
      details: { subFolder: sanitize(file.group || ''), fileName: file.name },
    });
    res.json({ success: true, removed: { id: file.id, name: file.name } });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('Delete document error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// POST /api/meta
router.post('/meta', verifyJWT, requireStaff, async (req, res) => {
  try {
    const { studentName, metaJson } = req.body;
    if (!studentName || !metaJson) return res.status(400).json({ success: false, error: 'Missing studentName or metaJson' });

    let metaObj;
    try { metaObj = JSON.parse(metaJson); }
    catch { return res.status(400).json({ success: false, error: 'Invalid JSON in metaJson' }); }

    const base = parseBase(req.body.baseJson);
    if (base === false) return res.status(400).json({ success: false, error: 'Invalid JSON in baseJson' });

    const ref  = await staffStudent(req.admin, cleanFolderKey(studentName), { create: true });
    // Locked read-merge-write: only this editor's own changes land on the
    // stored record (see services/recordMerge.js).
    await updateMeta(ref, async (existing) => {
      const next = mergeStudentMeta(existing, mergeRecord(base, metaObj, existing), req.admin);
      await keepUnlistedConsultancy(req.admin, ref, existing, next);
      return next;
    });

    studentsCache.clear();
    res.json({ success: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('saveMeta error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// POST /api/summary
// Body: { studentName, htmlContent, documents: [...parsedData] }
// documents = array of parsedData objects collected by frontend from upload responses
router.post('/summary', verifyJWT, requireStaff, async (req, res) => {
  try {
    const { studentName, htmlContent, documents = [] } = req.body;
    if (!studentName || !htmlContent) return res.status(400).json({ success: false, error: 'Missing studentName or htmlContent' });

    const dispName = folderKeyDisplayName(studentName);
    const ref      = await staffStudent(req.admin, cleanFolderKey(studentName), { create: true });

    let eligHtml = null;
    try { eligHtml = buildEligibilityHtml(dispName, documents); }
    catch (e) { console.error('Eligibility HTML build failed:', e.message); }

    // Convert both PDFs concurrently — nothing is saved yet, nothing to lose.
    const [summaryBuf, eligBuf] = await Promise.all([
      convertHtmlToPdf(htmlContent, dispName),
      eligHtml
        ? convertHtmlToPdf(eligHtml, dispName + '_Elig')
            .catch((e) => { console.error('Eligibility PDF convert failed:', e.message); return null; })
        : Promise.resolve(null),
    ]);

    res.json(await saveReports(ref, summaryBuf, eligBuf, req.admin.name));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('saveSummaryPdf error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// POST /api/eligibility-report — standalone regeneration
// Body: { studentName, documents: [...parsedData] }
router.post('/eligibility-report', verifyJWT, requireStaff, async (req, res) => {
  try {
    const { studentName, documents = [] } = req.body;
    if (!studentName) return res.status(400).json({ success: false, error: 'Missing studentName' });

    const dispName = folderKeyDisplayName(studentName);
    const ref      = await staffStudent(req.admin, cleanFolderKey(studentName));
    const html     = buildEligibilityHtml(dispName, documents);
    const pdfBuf   = await convertHtmlToPdf(html, dispName + '_Elig');

    const uploaded = await saveGeneratedPdf(ref, 'Eligibility_Report.pdf', pdfBuf, req.admin.name);
    res.json({ success: true, fileId: uploaded.id, webViewLink: uploaded.webViewLink || null });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, error: err.message });
    console.error('eligibilityReport error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ── Student self-service upload ─────────────────────────────────────────────
// The application comes from the applicant's PIN session (requireApplicant),
// never from the form: a student can only ever add to their own file.
const displayNameOf = (ref) => sanitize(ref.key.split('__')[0] || ref.key);

router.post('/student-upload', requireApplicant, scopedUpload(upload.single('file')), async (req, res) => {
  try {
    const { subFolder, fileName } = req.body;
    const file = req.file;
    if (!subFolder || !fileName || !file) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }
    const skipOcr = req.body.skipOcr === '1';
    const ref = req.studentRef;
    const studentName = displayNameOf(ref);

    const out = await processUpload(ref, {
      subFolder: subFolder.trim(), fileName, file, skipOcr, uploadedBy: studentName,
    });
    if (out.rejected) {
      logAudit({
        actor: studentName, role: 'student', action: 'document.rejected',
        target: ref.key, details: { subFolder: sanitize(subFolder), fileName, docType: out.docType },
      });
      return res.status(422).json({ success: false, rejected: true, error: out.reason });
    }
    const result = out.result;

    logAudit({
      actor: studentName, role: 'student', action: 'document.upload',
      target: ref.key,
      details: { subFolder: sanitize(subFolder), fileName: result.fileName, ...(result.reader && { check: result.reader.gate.status }) },
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('student-upload error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// POST /api/student-summary — the signed-in applicant's summary + eligibility
// PDF. Mirrors staff /api/summary. This is the ONLY caller in practice — the
// student portal generates its own summary PDF on every save.
//
// The summary PDF itself now arrives pre-rendered as a real file (multipart
// field "summaryPdf") — summaryGenerator.js builds it client-side with
// html2canvas + jsPDF so it can use real CSS (grid/flexbox/gradients/custom
// properties), none of which survive the convertHtmlToPdf() pipeline below
// (a Google Docs HTML import, not a browser engine). The eligibility report
// alongside it is unaffected — it's simple enough to stay on that pipeline.
// Body (multipart/form-data): documents (JSON-encoded [...parsedData]),
// summaryPdf (file)
router.post('/student-summary', requireApplicant, scopedUpload(upload.single('summaryPdf')), async (req, res) => {
  try {
    let documents = [];
    try { documents = req.body.documents ? JSON.parse(req.body.documents) : []; }
    catch (_) { documents = []; }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Missing summaryPdf' });
    }
    const ref = req.studentRef;
    const dispName = displayNameOf(ref);

    let eligHtml = null;
    try { eligHtml = buildEligibilityHtml(dispName, documents); }
    catch (e) { console.error('Eligibility HTML build failed:', e.message); }

    const eligBuf = eligHtml
      ? await convertHtmlToPdf(eligHtml, dispName + '_Elig')
          .catch((e) => { console.error('Eligibility PDF convert failed:', e.message); return null; })
      : null;

    const response = await saveReports(ref, req.file.buffer, eligBuf, dispName);

    logAudit({
      actor: dispName, role: 'student', action: 'summary.generate',
      target: ref.key, details: null,
    });

    res.json(response);
  } catch (err) {
    console.error('student-summary error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// POST /api/student-meta — the signed-in applicant saves their record.
// (Registration creates it: POST /api/applicant/register.)
router.post('/student-meta', requireApplicant, async (req, res) => {
  try {
    const { metaJson } = req.body;
    if (!metaJson) {
      return res.status(400).json({ success: false, error: 'Missing metaJson' });
    }
    let metaObj;
    try { metaObj = JSON.parse(metaJson); }
    catch { return res.status(400).json({ success: false, error: 'Invalid JSON in metaJson' }); }
    const base = parseBase(req.body.baseJson);
    if (base === false) return res.status(400).json({ success: false, error: 'Invalid JSON in baseJson' });
    const ref = req.studentRef;

    // Staff-owned fields (loan status, lender sharing…) keep their stored
    // values, and changes staff made since the portal loaded are kept.
    await updateMeta(ref, (existing) => mergeStudentMeta(existing, mergeRecord(base, metaObj, existing), 'student'));

    studentsCache.clear();
    logAudit({
      actor: displayNameOf(ref), role: 'student', action: 'student.save',
      target: ref.key, details: { storage: ref.kind },
    });
    res.json({ success: true });
  } catch (err) {
    console.error('student-meta error:', err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

module.exports = router;
