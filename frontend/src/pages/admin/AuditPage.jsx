import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';

export default function AuditPage() {
  const [tab, setTab] = useState('business');
  const [rows, setRows] = useState([]);
  const [attempts, setAttempts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [outcome, setOutcome] = useState('');
  const [method, setMethod] = useState('');
  const [query, setQuery] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const [business, actions] = await Promise.all([
        api.get('/audit'),
        api.get('/audit/action-attempts', { params: { outcome: outcome || undefined, method: method || undefined, q: query || undefined } }).catch(() => ({ data: [] })),
      ]);
      setRows(Array.isArray(business.data) ? business.data : []);
      setAttempts(Array.isArray(actions.data) ? actions.data : []);
    } catch (err) { toast.error(getError(err)); }
    finally { setLoading(false); }
  };

  useEffect(() => { load(); }, [outcome, method]);

  return (
    <div className="space-y-6">
      <div><h1 className="text-2xl font-bold">Audit & Action History</h1><p className="text-sm text-slate-500">Business audit events and outcomes of API changes, including rejected and failed attempts.</p></div>
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800">
        <button className={`px-3 py-2 text-sm font-medium ${tab === 'business' ? 'border-b-2 border-brand-600 text-brand-700' : 'text-slate-500'}`} onClick={() => setTab('business')}>Business audit ({rows.length})</button>
        <button className={`px-3 py-2 text-sm font-medium ${tab === 'attempts' ? 'border-b-2 border-brand-600 text-brand-700' : 'text-slate-500'}`} onClick={() => setTab('attempts')}>Action attempts ({attempts.length})</button>
      </div>
      {tab === 'attempts' && <div className="flex flex-wrap items-end gap-3">
        <div><label className="label">Outcome</label><select className="input min-w-36" value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">All outcomes</option><option value="SUCCESS">Success</option><option value="DENIED">Denied</option><option value="REJECTED">Rejected</option><option value="FAILED">Failed</option></select></div>
        <div><label className="label">Method</label><select className="input min-w-32" value={method} onChange={(e) => setMethod(e.target.value)}><option value="">All methods</option><option>POST</option><option>PUT</option><option>PATCH</option><option>DELETE</option></select></div>
        <div className="min-w-52 flex-1"><label className="label">Search endpoint</label><input className="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. payroll, leave, employees" /></div>
        <button className="btn-secondary" onClick={load}>Apply filters</button>
      </div>}
      <div className="card overflow-hidden p-0"><div className="overflow-x-auto">
        {tab === 'business' ? <table className="w-full text-left text-sm"><thead className="bg-slate-50 text-xs uppercase text-slate-500 dark:bg-slate-900/50"><tr><th className="px-4 py-3">Time</th><th className="px-4 py-3">Actor</th><th className="px-4 py-3">Action</th><th className="px-4 py-3">Entity</th><th className="px-4 py-3">Record</th></tr></thead><tbody className="divide-y divide-slate-100 dark:divide-slate-800">{loading ? <tr><td colSpan={5} className="px-4 py-12 text-center text-slate-400">Loading…</td></tr> : rows.length === 0 ? <tr><td colSpan={5} className="px-4 py-12 text-center text-slate-400">No business audit records</td></tr> : rows.map((r) => <tr key={r.id}><td className="px-4 py-3 whitespace-nowrap text-xs text-slate-500">{r.createdAt ? new Date(r.createdAt).toLocaleString() : ''}</td><td className="px-4 py-3">{r.user?.email || 'System'}<span className="block text-xs text-slate-400">{r.user?.role}</span></td><td className="px-4 py-3 font-medium">{r.action}</td><td className="px-4 py-3">{r.entity}</td><td className="px-4 py-3 font-mono text-xs">{r.entityId || '—'}</td></tr>)}</tbody></table>
        : <table className="w-full text-left text-sm"><thead className="bg-slate-50 text-xs uppercase text-slate-500 dark:bg-slate-900/50"><tr><th className="px-4 py-3">Time</th><th className="px-4 py-3">Actor</th><th className="px-4 py-3">Action / Endpoint</th><th className="px-4 py-3">Record</th><th className="px-4 py-3">Outcome</th><th className="px-4 py-3">HTTP</th><th className="px-4 py-3">Request ID</th></tr></thead><tbody className="divide-y divide-slate-100 dark:divide-slate-800">{loading ? <tr><td colSpan={7} className="px-4 py-12 text-center text-slate-400">Loading…</td></tr> : attempts.length === 0 ? <tr><td colSpan={7} className="px-4 py-12 text-center text-slate-400">No action attempts recorded yet. New API mutations will appear here after the migration is applied.</td></tr> : attempts.map((r) => <tr key={r.id}><td className="px-4 py-3 whitespace-nowrap text-xs text-slate-500">{new Date(r.createdAt).toLocaleString()}</td><td className="px-4 py-3">{r.user?.email || 'Unauthenticated'}<span className="block text-xs text-slate-400">{r.user?.role || '—'}</span></td><td className="px-4 py-3"><span className="font-semibold">{r.method}</span><span className="block max-w-sm break-all text-xs text-slate-500">{r.path}</span></td><td className="px-4 py-3 text-xs">{r.entity}{r.entityId ? ` #${r.entityId}` : ""}</td><td className="px-4 py-3"><span className={`badge ${r.outcome === 'SUCCESS' ? 'bg-emerald-100 text-emerald-700' : r.outcome === 'FAILED' || r.outcome === 'DENIED' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>{r.outcome}</span></td><td className="px-4 py-3 tabular-nums">{r.responseStatus}</td><td className="px-4 py-3 font-mono text-xs">{r.requestId}</td></tr>)}</tbody></table>}
      </div></div>
      <p className="text-xs text-slate-400">Action history stores request metadata and status only. Request bodies, passwords, tokens, and uploaded document contents are intentionally excluded.</p>
    </div>
  );
}
