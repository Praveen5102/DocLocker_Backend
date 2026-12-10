// Messages on an application (services/messages.js has the rules).
//
// Staff and lenders (mounted at /api/students):
//   GET  /:studentKey/messages/threads                 → the threads they can open, with unread counts
//   GET  /:studentKey/messages?channel=&lender=        → one thread
//   POST /:studentKey/messages { channel, lender, kind, body }
//   POST /:studentKey/messages/read { channel, lender }
// The student (mounted at /api/applicant):
//   GET  /messages, POST /messages { body }, POST /messages/read
//
// New messages send a short email alert to the other side (never the text
// itself), at most one per thread per person every 15 minutes.
const express = require('express');
const { verifyJWT, requireApplicant } = require('../middleware/auth');
const { staffStudent } = require('../services/access');
const { findByName } = require('../services/accounts');
const { logAudit } = require('../services/auditLog');
const { sendMail, isMailConfigured } = require('../services/mailer');
const { getCompany } = require('../services/companies');
const { ownerOrgId } = require('../services/tenantScope');
const messages = require('../services/messages');
const { markThreadRead } = require('../services/notifications');

const fail = (res, err) => {
  if (err.status) return res.status(err.status).json({ success: false, error: err.message });
  console.error('messages error:', err.message);
  return res.status(500).json({ success: false, error: 'Internal server error' });
};

const studentName = (ref, meta) => meta.name || ref.key.split('__')[0];
const threadLabel = ({ channel, lender }) => (channel === 'lender' ? `lender conversation (${lender})` : channel === 'internal' ? 'internal notes' : 'conversation');

// ── Email alerts ─────────────────────────────────────────────────────────────
const lastAlert = new Map(); // `${org}|${key}|${channel}|${lender}|${to}` → time
const ALERT_GAP = 15 * 60 * 1000;

async function accountEmail(name, orgId) {
  const acct = name ? await findByName(name).catch(() => null) : null;
  // Only an active account of the same company (or a Flyurdream superadmin)
  if (!acct || acct.status !== 'active' || !acct.email) return null;
  return acct.orgId === orgId || acct.role === 'superadmin' ? acct.email : null;
}

async function alertRecipients({ actor, thread, meta, ref }) {
  if (thread.channel === 'internal') return [];
  if (thread.channel === 'student') {
    if (actor.type === 'student') return [await accountEmail(meta.advisor, ref.orgId)];
    return [meta.email];
  }
  // lender thread
  if (actor.type === 'banker') return [await accountEmail(meta.advisor, ref.orgId)];
  return [await accountEmail(thread.lender, ref.orgId)];
}

async function sendAlerts({ actor, thread, meta, ref, kind }) {
  if (!isMailConfigured()) return;
  const to = [...new Set((await alertRecipients({ actor, thread, meta, ref })).filter(Boolean).map((e) => String(e).toLowerCase()))];
  if (!to.length) return;
  const company = ref.orgId === (await ownerOrgId()) ? null : await getCompany(ref.orgId).catch(() => null);
  const appId = meta.applicationId ? ` (${meta.applicationId})` : '';
  const what = { query: 'a query', document_request: 'a document request', status: 'a status update', decision: 'a decision' }[kind] || 'a new message';
  const forStudent = thread.channel === 'student' && actor.type !== 'student';
  for (const email of to) {
    const key = `${ref.orgId}|${ref.key}|${thread.channel}|${thread.lender}|${email}`;
    if (Date.now() - (lastAlert.get(key) || 0) < ALERT_GAP) continue;
    lastAlert.set(key, Date.now());
    sendMail({
      to: email,
      brand: company?.name,
      subject: forStudent ? `New message about your application${appId}` : `New message on ${studentName(ref, meta)}${appId}`,
      heading: forStudent ? 'You have a new message' : `New message from ${actor.name}`,
      paragraphs: forStudent
        ? [`${actor.name} sent you ${what} about your education-loan application.`, 'Sign in to your application to read it and reply.']
        : [`${actor.name} sent ${what} in the ${threadLabel(thread)} for ${studentName(ref, meta)}${appId}.`, 'Sign in to DocLocker to read it and reply.'],
      footer: 'For your privacy, the message itself is not included in this email.',
    }).catch((err) => console.error('message alert email failed:', err.message));
  }
}

async function afterPost(req, ref, actor, out) {
  logAudit({
    actor: actor.name, role: actor.role, action: 'message.post', target: ref.key,
    details: { channel: out.thread.channel, ...(out.thread.lender && { lender: out.thread.lender }), kind: out.message.kind },
  });
  sendAlerts({ actor, thread: out.thread, meta: out.meta, ref, kind: out.message.kind })
    .catch((err) => console.error('message alerts failed:', err.message));
}

const threadOf = (src) => ({ channel: String(src.channel || ''), lender: String(src.lender || '') });

// ── Staff and lenders ────────────────────────────────────────────────────────
const staffRouter = express.Router();

staffRouter.get('/:studentKey/messages/threads', verifyJWT, async (req, res) => {
  try {
    const ref = await staffStudent(req.admin, req.params.studentKey);
    res.json({ success: true, threads: await messages.threadSummary(messages.actorFromAdmin(req.admin), ref) });
  } catch (err) { fail(res, err); }
});

staffRouter.get('/:studentKey/messages', verifyJWT, async (req, res) => {
  try {
    const ref = await staffStudent(req.admin, req.params.studentKey);
    res.json({ success: true, ...(await messages.listThread(messages.actorFromAdmin(req.admin), ref, threadOf(req.query))) });
  } catch (err) { fail(res, err); }
});

staffRouter.post('/:studentKey/messages/read', verifyJWT, async (req, res) => {
  try {
    const ref = await staffStudent(req.admin, req.params.studentKey);
    const thread = threadOf(req.body || {});
    await messages.markRead(messages.actorFromAdmin(req.admin), ref, thread);
    await markThreadRead({ recipient: `acct:${req.admin.id}` }, {
      orgId: ref.orgId, studentKey: ref.key, channel: thread.channel,
      lender: thread.channel === 'lender' ? (req.admin.role === 'banker' ? req.admin.name : thread.lender) : '',
    });
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

staffRouter.post('/:studentKey/messages', verifyJWT, async (req, res) => {
  try {
    const ref = await staffStudent(req.admin, req.params.studentKey);
    const actor = messages.actorFromAdmin(req.admin);
    const out = await messages.postMessage(actor, ref, { ...threadOf(req.body || {}), kind: req.body?.kind, body: req.body?.body });
    await afterPost(req, ref, actor, out);
    res.json({ success: true, message: out.message });
  } catch (err) { fail(res, err); }
});

// ── The student ──────────────────────────────────────────────────────────────
const applicantRouter = express.Router();
const studentActor = async (req) => {
  const meta = await require('../services/studentStore').readMeta(req.studentRef).catch(() => ({}));
  return messages.STUDENT_ACTOR(studentName(req.studentRef, meta));
};
const STUDENT_THREAD = { channel: 'student', lender: '' };

applicantRouter.get('/messages', requireApplicant, async (req, res) => {
  try {
    res.json({ success: true, ...(await messages.listThread(await studentActor(req), req.studentRef, STUDENT_THREAD)) });
  } catch (err) { fail(res, err); }
});

applicantRouter.get('/messages/unread', requireApplicant, async (req, res) => {
  try {
    const [t] = await messages.threadSummary(await studentActor(req), req.studentRef);
    res.json({ success: true, unread: t?.unread || 0 });
  } catch (err) { fail(res, err); }
});

applicantRouter.post('/messages/read', requireApplicant, async (req, res) => {
  try {
    await messages.markRead(await studentActor(req), req.studentRef, STUDENT_THREAD);
    await markThreadRead({ recipient: `student:${req.studentRef.key}` }, { orgId: req.studentRef.orgId, studentKey: req.studentRef.key, channel: 'student' });
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

applicantRouter.post('/messages', requireApplicant, async (req, res) => {
  try {
    const actor = await studentActor(req);
    const out = await messages.postMessage(actor, req.studentRef, { ...STUDENT_THREAD, kind: 'message', body: req.body?.body });
    await afterPost(req, req.studentRef, actor, out);
    res.json({ success: true, message: out.message });
  } catch (err) { fail(res, err); }
});

module.exports = { staffRouter, applicantRouter };
