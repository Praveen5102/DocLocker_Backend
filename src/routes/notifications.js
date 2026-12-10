// In-app notifications (services/notifications.js makes them).
//
// Staff and lenders (mounted at /api/notifications):
//   GET  /?before=<id>&unread=1  -> { items, unread, more }, newest first
//   GET  /unread                 -> { unread }
//   POST /read { ids } | { all: true }
// The student (mounted at /api/applicant): the same under /notifications.
// Each person only ever reads their own, inside their own company.
const express = require('express');
const { verifyJWT, requireApplicant } = require('../middleware/auth');
const { scopeOrgIds } = require('../services/tenantScope');
const notifications = require('../services/notifications');

const fail = (res, err) => {
  console.error('notifications error:', err.message);
  res.status(500).json({ success: false, error: 'Internal server error' });
};

const staffReader = async (req) => ({ recipient: `acct:${req.admin.id}`, orgIds: await scopeOrgIds() });
const studentReader = async (req) => ({ recipient: `student:${req.studentRef.key}`, orgIds: [req.studentRef.orgId] });

function routes(router, auth, reader) {
  router.get('/', auth, async (req, res) => {
    try {
      const out = await notifications.list(await reader(req), { before: req.query.before, unreadOnly: req.query.unread === '1' });
      res.json({ success: true, ...out });
    } catch (err) { fail(res, err); }
  });
  router.get('/unread', auth, async (req, res) => {
    try {
      res.json({ success: true, unread: await notifications.unreadCount(await reader(req)) });
    } catch (err) { fail(res, err); }
  });
  router.post('/read', auth, async (req, res) => {
    try {
      await notifications.markRead(await reader(req), { ids: req.body?.ids, all: req.body?.all === true });
      res.json({ success: true, unread: await notifications.unreadCount(await reader(req)) });
    } catch (err) { fail(res, err); }
  });
  return router;
}

const staffRouter = routes(express.Router(), verifyJWT, staffReader);
const applicantRouter = express.Router();
applicantRouter.use('/notifications', routes(express.Router(), requireApplicant, studentReader));

module.exports = { staffRouter, applicantRouter };
