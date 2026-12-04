// Envoi d'e-mails sans dépendance (API HTTP)
//   Brevo  : BREVO_API_KEY  (gratuit, 300 e-mails/jour, adresse d'envoi vérifiée)
//   Resend : RESEND_API_KEY (domaine vérifié conseillé)
//   EMAIL_FROM = adresse d'envoi, ex. "ONVM <no-reply@tondomaine.com>"
function parseFrom() {
  const raw = process.env.EMAIL_FROM || 'ONVM <no-reply@onvm.app>';
  const match = raw.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return match ? { name: match[1] || 'ONVM', email: match[2] } : { name: 'ONVM', email: raw.trim() };
}

function mailerConfigured() {
  return Boolean(process.env.BREVO_API_KEY || process.env.RESEND_API_KEY);
}

async function sendMail({ to, subject, html, text }) {
  const from = parseFrom();

  if (process.env.BREVO_API_KEY) {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ sender: from, to: [{ email: to }], subject, htmlContent: html, textContent: text }),
    });
    if (!response.ok) throw new Error(`Brevo ${response.status} ${(await response.text()).slice(0, 200)}`);
    return;
  }

  if (process.env.RESEND_API_KEY) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: `${from.name} <${from.email}>`, to: [to], subject, html, text }),
    });
    if (!response.ok) throw new Error(`Resend ${response.status} ${(await response.text()).slice(0, 200)}`);
    return;
  }

  throw new Error('Aucun service e-mail configuré (BREVO_API_KEY ou RESEND_API_KEY).');
}

module.exports = { sendMail, mailerConfigured };
