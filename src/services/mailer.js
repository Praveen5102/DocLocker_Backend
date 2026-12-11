// Short transactional emails (sign-in codes, message alerts) from the
// DocLocker mailbox. Same setup as documentEmail.js (Brevo API, or SMTP_USER /
// SMTP_PASS, optional SMTP_HOST / SMTP_PORT / MAIL_FROM_NAME), so there is
// nothing extra to pay for or configure.
const { getTransport, isConfigured, senderAddress } = require('./documentEmail');

const fromName = (brand) => (brand ? `${brand} via DocLocker` : (process.env.MAIL_FROM_NAME || 'DocLocker'));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// p***@gmail.com — enough for the student to recognise their own address.
function maskEmail(email) {
  const [user, domain] = String(email || '').split('@');
  if (!user || !domain) return '';
  return `${user[0]}${'*'.repeat(Math.max(2, Math.min(user.length - 1, 6)))}@${domain}`;
}

// A simple branded email: a heading, paragraphs, an optional big code.
function layout({ heading, paragraphs = [], code, footer }) {
  return `<!doctype html><html><body style="margin:0;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:14px;border:1px solid #e2e8f0;padding:28px">
<tr><td>
<h1 style="margin:0 0 14px;font-size:20px;line-height:1.3">${esc(heading)}</h1>
${paragraphs.map((p) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#334155">${esc(p)}</p>`).join('')}
${code ? `<p style="margin:18px 0;font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;color:#1d4ed8">${esc(code)}</p>` : ''}
${footer ? `<p style="margin:18px 0 0;font-size:12.5px;line-height:1.5;color:#64748b">${esc(footer)}</p>` : ''}
</td></tr></table></td></tr></table></body></html>`;
}

async function sendMail({ to, subject, heading, paragraphs, code, footer, brand }) {
  if (!isConfigured()) {
    const err = new Error('Email is not set up on this server');
    err.code = 'MAIL_OFF';
    throw err;
  }
  const text = [heading, ...(paragraphs || []), code ? `Code: ${code}` : '', footer || ''].filter(Boolean).join('\n\n');
  await getTransport().sendMail({
    from: { name: fromName(brand), address: senderAddress() },
    to,
    subject,
    text,
    html: layout({ heading, paragraphs, code, footer }),
  });
}

module.exports = { sendMail, maskEmail, isMailConfigured: isConfigured };
