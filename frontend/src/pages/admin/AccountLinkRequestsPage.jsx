import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';

export default function AccountLinkRequestsPage() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const load = () => { setLoading(true); api.get('/account-link-requests').then(({ data }) => setRows(data || [])).catch((e) => toast.error(getError(e))).finally(() => setLoading(false)); };
  useEffect(() => { load(); }, []);
  const review = async (row, outcome) => {
    let reason = '';
    if (outcome === 'REJECT') { reason = window.prompt('Provide a reason for rejecting this request:') || ''; if (reason.trim().length < 5) return; }
    if (outcome === 'APPROVE' && !window.confirm(`Approve linking ${row.requester.email} to ${row.employeeCode}? Verify the employee identity and employment record first.`)) return;
    setBusyId(row.id);
    try { await api.post(`/account-link-requests/${row.id}/review`, { outcome, reason }); toast.success(outcome === 'APPROVE' ? 'Account linked' : 'Request rejected'); load(); }
    catch (e) { toast.error(getError(e)); }
    finally { setBusyId(null); }
  };
  return <div className="space-y-5"><div><h1 className="text-2xl font-bold">Account linking requests</h1><p className="text-sm text-slate-500">Verify the person's identity and employment record before linking an existing login to an employee profile.</p></div><div className="card overflow-hidden p-0"><table className="w-full text-left text-sm"><thead className="border-b bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-4 py-3">Login account</th><th className="px-4 py-3">Employee code</th><th className="px-4 py-3">Reason</th><th className="px-4 py-3">Requested</th><th className="px-4 py-3">Review</th></tr></thead><tbody className="divide-y">{loading ? <tr><td colSpan={5} className="px-4 py-10 text-center text-slate-400">Loading…</td></tr> : rows.length === 0 ? <tr><td colSpan={5} className="px-4 py-10 text-center text-slate-400">No pending account-link requests</td></tr> : rows.map((r) => <tr key={r.id}><td className="px-4 py-3"><div className="font-medium">{r.requester?.email}</div><div className="text-xs text-slate-500">{r.requester?.role?.replaceAll('_', ' ')}</div></td><td className="px-4 py-3"><div className="font-mono">{r.employeeCode}</div><div className="text-xs text-slate-500">{r.employee ? `${r.employee.firstName} ${r.employee.lastName} · ${r.employee.department?.name || 'No department'}` : 'Employee record not found'}</div><div className="text-xs text-slate-500">{r.employee?.email || ''} · {r.employee?.status || ''}</div>{r.employee?.user && <div className="text-xs text-rose-600">Already linked to {r.employee.user.email}</div>}</td><td className="px-4 py-3 text-slate-600">{r.reason || '—'}</td><td className="px-4 py-3 text-xs text-slate-500">{new Date(r.createdAt).toLocaleString()}</td><td className="px-4 py-3"><div className="flex gap-2"><button disabled={busyId === r.id || !r.employee || Boolean(r.employee.user) || r.employee.email?.toLowerCase() !== r.requester?.email?.toLowerCase()} className="btn-primary text-xs" onClick={() => review(r, 'APPROVE')}>Approve</button><button disabled={busyId === r.id} className="btn-secondary text-xs" onClick={() => review(r, 'REJECT')}>Reject</button></div></td></tr>)}</tbody></table></div><p className="text-xs text-amber-700">A reviewer cannot approve their own account-link request. Existing links are never silently reassigned.</p></div>;
}
