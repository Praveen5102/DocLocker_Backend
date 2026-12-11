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
// Messages send no email; people see new ones in the app's notifications.
const express = require('express');
const { verifyJWT, requireApplicant } = require('../middleware/auth');
const { staffStudent } = require('../services/access');
const { logAudit } = require('../services/auditLog');
const messages = require('../services/messages');
const { markThreadRead } = require('../services/notifications');

const fail = (res, err) => {
  if (err.status) return res.status(err.status).json({ success: false, error: err.message });
  console.error('messages error:', err.message);
  return res.status(500).json({ success: false, error: 'Internal server error' });
};

const studentName = (ref, meta) => meta.name || ref.key.split('__')[0];

async function afterPost(req, ref, actor, out) {
  logAudit({
    actor: actor.name, role: actor.role, action: 'message.post', target: ref.key,
    details: { channel: out.thread.channel, ...(out.thread.lender && { lender: out.thread.lender }), kind: out.message.kind },
  });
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
