import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';

export default function EmailDeliveryPage() {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState(false);
  const load = async () => { setLoading(true); try { const { data } = await api.get('/admin/email/status'); setStatus(data); } catch (err) { toast.error(getError(err)); } finally { setLoading(false); } };
  useEffect(() => { load(); }, []);
  const test = async () => { setTesting(true); try { const { data } = await api.post('/admin/email/test'); toast.success(data.message || 'SMTP test accepted'); await load(); } catch (err) { toast.error(getError(err)); } finally { setTesting(false); } };
  return <div className="space-y-5"><div><h1 className="text-2xl font-bold text-slate-900">Email Delivery</h1><p className="text-sm text-slate-500">SMTP configuration status and a real test message to your administrator email address.</p></div>
    {loading ? <div className="card">Loading email configuration…</div> : <section className="card space-y-4"><div className="flex items-center justify-between"><h2 className="font-semibold">SMTP configuration</h2><span className={`badge ${status?.configured ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>{status?.configured ? 'Configured' : 'Not configured'}</span></div>
      <dl className="grid gap-3 sm:grid-cols-2">{[['SMTP Host', status?.host || 'Not set'], ['Port', status?.port || '—'], ['TLS / Secure', status?.secure ? 'Secure connection' : 'STARTTLS / non-secure flag'], ['Sender', status?.senderConfigured ? 'Configured' : 'Missing'], ['Authentication', status?.authenticationConfigured ? 'Configured' : 'Not configured']].map(([label,value]) => <div key={label} className="rounded-lg bg-slate-50 p-3"><dt className="text-xs text-slate-500">{label}</dt><dd className="mt-1 text-sm font-medium">{value}</dd></div>)}</dl>
      <p className="text-xs text-slate-500">Credentials are never returned to the browser. Configure SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASSWORD and SMTP_FROM in the backend environment, then restart the backend.</p>
      <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-slate-500">The test sends a real email to the signed-in Admin account. Check spam/quarantine and SMTP provider logs if it is not in the inbox.</p><button className="btn-primary" disabled={testing || !status?.configured} onClick={test}>{testing ? 'Testing SMTP…' : 'Verify connection & send test email'}</button></div>
      <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">Delivery uses database-backed worker claims and is at-least-once. A crash after the SMTP server accepts a message but before PayrollPro records success can still cause a retry; SMTP does not provide a universal exactly-once guarantee.</p>
    </section>}</div>;
}
