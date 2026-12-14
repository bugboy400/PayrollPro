import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, RefreshCw, X } from 'lucide-react';
import api, { getError } from '../../api/client';

export default function ProfileChangeRequestsPage() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(null);
  const [reviewTarget, setReviewTarget] = useState(null);
  const [reviewDecision, setReviewDecision] = useState('APPROVE');
  const [reviewReason, setReviewReason] = useState('');
  const load = async () => {
    setLoading(true);
    try { const { data } = await api.get('/profile-change-requests'); setRows(data || []); }
    catch (e) { toast.error(getError(e)); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);
  const openReview = (row, decision) => { setReviewTarget(row); setReviewDecision(decision); setReviewReason(''); };
  const review = async (event) => {
    event.preventDefault();
    if (!reviewTarget) return;
    if (reviewDecision === 'REJECT' && reviewReason.trim().length < 5) { toast.error('Provide a rejection reason of at least 5 characters'); return; }
    setBusy(reviewTarget.id);
    try { await api.patch(`/profile-change-requests/${reviewTarget.id}/review`, { decision: reviewDecision, reason: reviewReason.trim() }); toast.success(`Profile change ${reviewDecision.toLowerCase()}d`); setReviewTarget(null); await load(); }
    catch (e) { toast.error(getError(e)); }
    finally { setBusy(null); }
  };
  return <div className="space-y-5"><div className="flex items-center justify-between"><div><h1 className="text-2xl font-bold">Profile change requests</h1><p className="text-sm text-slate-500">Review employee-submitted personal-detail changes. Approval applies the requested fields and records the action.</p></div><button className="btn-secondary inline-flex items-center gap-2" onClick={load}><RefreshCw className="h-4 w-4"/>Refresh</button></div>
    <section className="card overflow-x-auto"><table className="w-full min-w-[760px] text-sm"><thead><tr className="border-b text-left text-slate-500"><th className="p-3">Employee</th><th className="p-3">Requested changes</th><th className="p-3">Submitted by</th><th className="p-3">Date</th><th className="p-3">Actions</th></tr></thead><tbody>{loading ? <tr><td colSpan="5" className="p-8 text-center">Loading requests…</td></tr> : rows.length === 0 ? <tr><td colSpan="5" className="p-8 text-center text-slate-500">No pending profile-change requests.</td></tr> : rows.map((r) => <tr key={r.id} className="border-b last:border-0"><td className="p-3"><div className="font-medium">{r.employee?.firstName} {r.employee?.lastName}</div><div className="text-xs text-slate-500">{r.employee?.employeeCode}</div></td><td className="p-3"><div className="space-y-1">{Object.entries(r.changes || {}).map(([k,v]) => <div key={k}><span className="text-slate-500">{k}: </span>{v == null ? '—' : String(v)}</div>)}</div>{r.reason && <p className="mt-1 text-xs text-slate-500">Note: {r.reason}</p>}</td><td className="p-3">{r.requester?.email}</td><td className="p-3">{new Date(r.createdAt).toLocaleString()}</td><td className="p-3"><div className="flex gap-2"><button disabled={busy === r.id} className="btn-primary inline-flex items-center gap-1" onClick={() => openReview(r, 'APPROVE')}><Check className="h-4 w-4"/>Approve</button><button disabled={busy === r.id} className="btn-secondary inline-flex items-center gap-1" onClick={() => openReview(r, 'REJECT')}><X className="h-4 w-4"/>Reject</button></div></td></tr>)}</tbody></table></section>{reviewTarget && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"><form onSubmit={review} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-xl"><div><h2 className="text-lg font-semibold">{reviewDecision === 'APPROVE' ? 'Approve profile changes' : 'Reject profile changes'}</h2><p className="text-sm text-slate-500">{reviewTarget.employee?.firstName} {reviewTarget.employee?.lastName} · {reviewTarget.employee?.employeeCode}</p></div><div><label className="label">{reviewDecision === 'REJECT' ? 'Reason (required, at least 5 characters)' : 'Review note (optional)'}</label><textarea className="input" rows={3} value={reviewReason} onChange={(e) => setReviewReason(e.target.value)} required={reviewDecision === 'REJECT'} minLength={reviewDecision === 'REJECT' ? 5 : undefined} /></div><div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => setReviewTarget(null)}>Cancel</button><button className="btn-primary" disabled={busy === reviewTarget.id}>{busy === reviewTarget.id ? 'Saving…' : reviewDecision === 'APPROVE' ? 'Confirm approval' : 'Confirm rejection'}</button></div></form></div>}</div>;
}
