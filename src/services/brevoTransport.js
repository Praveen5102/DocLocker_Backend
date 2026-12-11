// Sends email through Brevo's HTTPS API instead of SMTP. Railway's Hobby
// plan blocks outgoing SMTP ports, but ordinary HTTPS works, so this is how
// production sends mail. It takes the same message shape as nodemailer's
// sendMail (from, to, cc, replyTo, subject, text, html, attachments), so
// callers don't need to know which one is in use.
//
//   BREVO_API_KEY  the API key (Brevo > Settings > SMTP & API > API keys)
//   MAIL_FROM      the sender address; it must be a verified sender (or on an
//                  authenticated domain) in Brevo
const API_URL = 'https://api.brevo.com/v3/smtp/email';
const TIMEOUT_MS = 30000;

// 'Name <a@b.c>' | 'a@b.c' | { name, address } -> { email, name? }
function person(value) {
  if (!value) return null;
  if (typeof value === 'object') {
    const email = value.address || value.email;
    return email ? { email, ...(value.name ? { name: value.name } : {}) } : null;
  }
  const s = String(value).trim();
  const m = s.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { email: m[2].trim(), ...(m[1].trim() ? { name: m[1].trim() } : {}) };
  return s ? { email: s } : null;
}

// One address, a comma-separated list, or an array of either
function people(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  return list.map(person).filter(Boolean);
}

function attachmentsOf(list = []) {
  return list.map((a) => {
    const buf = Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content ?? ''));
    return { name: a.filename || 'attachment', content: buf.toString('base64') };
  });
}

function createBrevoTransport({ apiKey, fetchImpl = fetch } = {}) {
  return {
    kind: 'brevo',
    async sendMail(msg) {
      const sender = person(msg.from);
      const to = people(msg.to);
      if (!sender) throw new Error('Brevo: no sender address (set MAIL_FROM)');
      if (!to.length) throw new Error('Brevo: no recipients');
      const body = {
        sender,
        to,
        subject: msg.subject || '',
        ...(msg.html ? { htmlContent: msg.html } : {}),
        ...(msg.text ? { textContent: msg.text } : {}),
        ...(people(msg.cc).length ? { cc: people(msg.cc) } : {}),
        ...(people(msg.bcc).length ? { bcc: people(msg.bcc) } : {}),
        ...(person(msg.replyTo) ? { replyTo: person(msg.replyTo) } : {}),
        ...(msg.attachments?.length ? { attachment: attachmentsOf(msg.attachments) } : {}),
      };
      const res = await fetchImpl(API_URL, {
        method: 'POST',
        headers: { 'api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(`Brevo ${res.status}: ${data.message || data.code || 'request failed'}`);
        err.responseCode = res.status;
        err.code = data.code;
        throw err;
      }
      return { messageId: data.messageId };
    },
    // Checks the key without sending anything
    async verify() {
      const res = await fetchImpl('https://api.brevo.com/v3/account', {
        headers: { 'api-key': apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Brevo ${res.status}: the API key was refused`);
      return true;
    },
  };
}

module.exports = { createBrevoTransport, person, people };
