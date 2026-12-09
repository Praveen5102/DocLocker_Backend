// Client for our own document-reading model (10th / SSC, 12th certificate,
// passport, Aadhaar, PAN, bank statement, income tax return). Shared by the admin verification tool and the student
// upload flow so both send identical requests and get identical errors.

const READER_BASE_URL = process.env.DOCUMENT_READER_URL || 'https://certificate-reader-production.up.railway.app';

const MAX_FILES = { ssc: 1, certificate: 1, passport: 4, aadhaar: 4, pan: 4, bank_statement: 4, itr: 4 };

// How long to wait for the reader. It reads one document at a time, and a
// scanned bank statement takes 3–6 s a page — a long scan, or one waiting
// behind another, can take many minutes (the reader's guide says allow 15).
// A scanned ITR goes through OCR (5–60 s; the guide says allow 120+).
const TIMEOUT_MS = { bank_statement: 15 * 60 * 1000, itr: 3 * 60 * 1000 };
const DEFAULT_TIMEOUT_MS = 120000;

// What the model accepts — .doc/.docx uploads still go through the old OCR.
const READER_MIME_TYPES = new Set([
  'application/pdf', 'image/jpeg', 'image/jpg', 'image/png',
  'image/tiff', 'image/bmp', 'image/webp',
]);

class ReaderError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Throws a ReaderError (400) when the request can't be sent as it is.
function checkRequest(docType, files) {
  if (!MAX_FILES[docType]) {
    throw new ReaderError(400, `Invalid doc_type. Must be one of: ${Object.keys(MAX_FILES).join(', ')}`);
  }
  if (!files || files.length === 0) throw new ReaderError(400, 'At least one file is required');
  if (files.length > MAX_FILES[docType]) {
    const max = MAX_FILES[docType];
    throw new ReaderError(400, `${docType} accepts at most ${max} file${max === 1 ? '' : 's'}`);
  }
}

// files: [{ buffer, mimetype, originalname }] (multer's shape)
// password: a locked bank statement's PDF password — passed through to the
// reader only, never logged or kept.
async function readDocument(docType, files, { consent = false, password = '', timeoutMs } = {}) {
  checkRequest(docType, files);

  const form = new FormData();
  form.append('doc_type', docType);
  if (docType === 'aadhaar' && consent) form.append('consent', 'yes');
  if (docType === 'bank_statement' && password) form.append('password', String(password).slice(0, 200));
  for (const f of files) {
    form.append('files', new Blob([f.buffer], { type: f.mimetype || 'application/octet-stream' }), f.originalname);
  }

  let upstream;
  try {
    upstream = await fetch(`${READER_BASE_URL}/api/extract`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs || TIMEOUT_MS[docType] || DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    throw new ReaderError(
      timedOut ? 504 : 502,
      timedOut ? 'Document reader timed out. Try again.' : 'Could not reach the document reader service.',
    );
  }

  const data = await upstream.json().catch(() => null);
  if (!upstream.ok) throw new ReaderError(upstream.status, data?.detail || 'Document reader service error');
  return data;
}

// The slimmed result the student flow keeps: no base64 preview and no raw
// OCR text, so it stays small enough to live in student_meta.json.
function summarizeResult(docType, data) {
  const full = data?.full || {};
  const fields = {};
  for (const [name, f] of Object.entries(full.fields || {})) {
    if (f && typeof f === 'object') {
      fields[name] = { confidence: f.confidence ?? null, verified: f.verified ?? null, source: f.source || null };
    }
  }
  return {
    docType,
    flat: data?.flat || {},
    review: {
      status: full.review?.status || null,
      fieldsRequiringReview: full.review?.fields_requiring_review || [],
      reasons: full.review?.reasons || {},
    },
    fields,
    checks: {
      // The SSC reader says what it recognised instead of a supported flag.
      supported: full.supported ?? (docType === 'ssc' ? full.document_type === 'ssc' : null),
      mrzValid: full.mrz_valid ?? null,
      ...(full.checks || {}),
    },
    seconds: data?.seconds ?? null,
    readAt: new Date().toISOString(),
    ...(docType === 'bank_statement' && bankExtras(data)),
    ...(docType === 'itr' && itrExtras(data)),
  };
}

const gradedFlags = (full) => (Array.isArray(full.flags) ? full.flags : []).map((f) => (typeof f === 'string'
  ? { level: null, text: f }
  : { level: f.level || null, text: f.text || '', items: (f.items || []).slice(0, 6) }));

// An income tax return also keeps the officer's flags, what the file was
// (acknowledgement only, updated return) and the Form 16 / challan rows.
// The per-field sources stay in `fields`; the page picture is dropped.
function itrExtras(data) {
  const full = data?.full || {};
  const flat = { ...(data?.flat || {}) };
  delete flat.file;
  const pickObj = (o, keys) => (o && typeof o === 'object' ? Object.fromEntries(keys.filter((k) => o[k] != null && o[k] !== '').map((k) => [k, o[k]])) : null);
  return {
    flat,
    flags: gradedFlags(full),
    notes: full.notes || '',
    pages: full.pages ?? null,
    itrType: full.itr_type || null,
    acknowledgementOnly: full.is_acknowledgement_only ?? null,
    updatedReturn: full.is_updated_return ?? null,
    form16: pickObj(full.form16, ['employer', 'employer_tan', 'period_from', 'period_to', 'salary_17_1', 'tax_deducted', 'taxable_income']),
    challan: pickObj(full.challan, ['amount', 'date_of_deposit', 'tax_type']),
  };
}

// A bank statement also keeps the reader's graded red flags and how it was
// read; the per-row transactions stay out (they'd bloat the record).
function bankExtras(data) {
  const full = data?.full || {};
  const flat = { ...(data?.flat || {}) };
  delete flat.file;
  return {
    flat,
    flags: gradedFlags(full),
    source: full.source || null,
    pages: full.pages ?? null,
    notes: full.notes || '',
  };
}

// "SSC Public Examinations, March 2019" → "2019"
function examYear(exam) {
  const years = String(exam || '').match(/\b(19|20)\d{2}\b/g);
  return years ? years[years.length - 1] : undefined;
}

function pick(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && v !== '') return v;
  return undefined;
}

// Converts the model's output into the { type, fields } shape the old
// regex parser produced, so the eligibility report keeps working
// unchanged for these documents.
function toLegacyParsed(docType, flat, { subFolder, sourceFile }) {
  const fields = {};
  const set = (label, value) => { if (value !== undefined && value !== null && value !== '') fields[label] = String(value); };
  let type;

  if (docType === 'passport') {
    type = 'passport';
    set('Name', [flat.given_names, flat.surname].filter(Boolean).join(' '));
    set('Surname', flat.surname);
    set('Given Name', flat.given_names);
    set('Passport Number', flat.passport_number);
    set('Date of Birth', flat.date_of_birth);
    set('Gender', flat.sex);
    set('Nationality', flat.nationality);
    set('Place of Birth', flat.place_of_birth);
    set('Date of Issue', flat.date_of_issue);
    set('Date of Expiry', flat.date_of_expiry);
    set("Father's Name", flat.father_name);
    set("Mother's Name", flat.mother_name);
    set('Address', flat.address);
  } else if (docType === 'aadhaar') {
    type = 'aadhaar';
    set('Name', flat.name);
    set('Aadhaar Number', flat.aadhaar_number);
    set('Date of Birth', flat.date_of_birth);
    set('Gender', flat.gender);
    set('Care Of', [flat.relation, flat.care_of].filter(Boolean).join(' '));
    set('Address', flat.address);
  } else if (docType === 'pan') {
    type = 'pan';
    set('Name', flat.name);
    set('PAN Number', flat.pan_number);
    set("Father's Name", flat.father_name);
    set('Date of Birth', flat.date_of_birth);
  } else if (docType === 'certificate') {
    type = '12th';
    set('Name', flat.student_name);
    set("Father's Name", flat.father_name);
    set("Mother's Name", flat.mother_name);
    const pct = pick(flat.percentage);
    if (pct !== undefined) {
      set('Score Type', 'Percentage');
      set('Display Score', `${pct}%`);
      set('Percentage', `${Number(pct).toFixed(2)}%`);
    }
    if (flat.total_marks != null && flat.maximum_marks != null) set('Marks', `${flat.total_marks} / ${flat.maximum_marks}`);
    set('Year of Passing', flat.year_of_pass);
    set('Board / University', flat.board);
    set('Hall Ticket Number', flat.hall_ticket_number);
    set('Group', flat.group);
    set('Result', flat.result);
  } else if (docType === 'ssc') {
    type = '10th';
    set('Name', flat.student_name);
    set("Father's Name", flat.father_name);
    set("Mother's Name", flat.mother_name);
    set('Date of Birth', flat.date_of_birth);
    set('Roll Number', flat.roll_number);
    set('School', flat.school);
    set('Board / University', flat.board);
    set('Medium', flat.medium);
    const cgpa = Number(flat.cgpa);
    const pct = Number(flat.percentage);
    if (flat.result_type === 'grades' && flat.cgpa != null && Number.isFinite(cgpa)) {
      // Same CGPA → percentage convention the old parser uses (× 9.5).
      set('Score Type', 'CGPA');
      set('Display Score', `${cgpa.toFixed(1)} / 10`);
      set('CGPA', `${cgpa.toFixed(1)} / 10`);
      set('Percentage', `${(cgpa * 9.5).toFixed(2)}%`);
    } else if (flat.percentage != null && Number.isFinite(pct)) {
      set('Score Type', 'Percentage');
      set('Display Score', `${pct}%`);
      set('Percentage', `${pct.toFixed(2)}%`);
    }
    if (flat.total_marks != null && flat.maximum_marks != null) set('Marks', `${flat.total_marks} / ${flat.maximum_marks}`);
    set('Year of Passing', examYear(flat.exam));
  } else {
    return null;
  }

  return { type, subFolder, sourceFile, fields, source: 'reader' };
}

module.exports = { readDocument, checkRequest, summarizeResult, toLegacyParsed, ReaderError, READER_MIME_TYPES, MAX_FILES };
