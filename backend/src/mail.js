import nodemailer from 'nodemailer';

let transporter;
function getTransporter(){
  if(!process.env.SMTP_HOST) return null;
  if(!transporter) transporter=nodemailer.createTransport({host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT||587),secure:String(process.env.SMTP_SECURE||'false')==='true',auth:process.env.SMTP_USER?{user:process.env.SMTP_USER,pass:process.env.SMTP_PASSWORD}:undefined});
  return transporter;
}
export async function sendSecurityEmail({to,subject,html}){
  const t=getTransporter();
  if(!t) return false;
  await t.sendMail({from:process.env.SMTP_FROM||process.env.SMTP_USER,to,subject,html});
  return true;
}

export async function verifySmtpConnection() {
  const t = getTransporter();
  if (!t) throw new Error("SMTP is not configured");
  await t.verify();
  return { verified: true, host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587) };
}

export async function sendNotificationEmail({to, title, message, notificationId}) {
  const t = getTransporter();
  if (!t) throw new Error('SMTP is not configured');
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  await t.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject: title,
    messageId: notificationId ? `<payrollpro-notification-${notificationId}@${String(process.env.SMTP_HOST || "localhost").replace(/[^a-z0-9.-]/gi, "")}>` : undefined,
    text: message,
    html: `<div style="font-family:Arial,sans-serif"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p><p>Sign in to PayrollPro to view details.</p></div>`,
  });
}
