// "An audit entry was just recorded." auditLog.js emits, and anything that
// reacts to what happened (notifications.js) listens, so the audit log never
// has to know about its listeners and there's no require cycle.
//   payload: { entry: { actor, role, action, target, details }, scope }
//   scope:   the company scope of the request that acted (or null)
const { EventEmitter } = require('events');

const events = new EventEmitter();
events.setMaxListeners(20);

function auditRecorded(payload) {
  // A listener must never break the action being recorded.
  try { events.emit('entry', payload); } catch (err) { console.error('[audit events] listener failed:', err.message); }
}

module.exports = { events, auditRecorded };
