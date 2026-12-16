import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';

export default function ReportsPage() {
  const { hasPermission, hasRole } = useAuth();
  const canReview = hasRole('ADMIN', 'HR');
  const canManage = hasPermission('REPORT_UPDATE') || hasPermission('REPORT_ASSIGN') || hasPermission('REPORT_RESOLVE') || hasPermission('REPORT_CLOSE');
  const canCreate = hasPermission('REPORT_CREATE');
  const canComment = hasPermission('REPORT_COMMENT');
  const canAssign = hasPermission('REPORT_ASSIGN');
  const canExport = hasPermission('REPORT_EXPORT');
  const [filters, setFilters] = useState({ q: '', status: '', category: '', priority: '', from: '', to: '' });
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [detail, setDetail] = useState(null);
  const [comment, setComment] = useState('');
  const [assignees, setAssignees] = useState([]);
  const [assignedToId, setAssignedToId] = useState('');
  const [form, setForm] = useState({
    category: 'Payroll Issue',
    subject: '',
    description: '',
    priority: 'NORMAL',
    isConfidential: false,
  });

  const load = () => {
    setLoading(true);
    api
      .get('/reports/concerns', { params: Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== '')) })
      .then(({ data }) => setRows(Array.isArray(data) ? data : (data?.rows || [])))
      .catch((err) => toast.error(getError(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    if (canAssign) api.get('/reports/assignees').then(({ data }) => setAssignees(Array.isArray(data) ? data : [])).catch((err) => toast.error(getError(err)));
  }, [canAssign, filters.status, filters.category, filters.priority, filters.q, filters.from, filters.to]);

  const exportCsv = async () => {
    try {
      const params = Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== ''));
      const { data } = await api.get('/reports/concerns/export.csv', { params, responseType: 'blob' });
      const url = URL.createObjectURL(data);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'payrollpro-concerns.csv';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (err) { toast.error(getError(err)); }
  };

  const submit = async (e) => {
    e.preventDefault();
    try {
      await api.post('/reports/concerns', form);
      toast.success('Report submitted');
      setShowForm(false);
      setForm({ category: 'Payroll Issue', subject: '', description: '', priority: 'NORMAL', isConfidential: false });
      load();
    } catch (err) {
      toast.error(getError(err));
    }
  };

  const openDetail = async (id) => {
    try {
      const { data } = await api.get(`/reports/concerns/${id}`);
      setDetail(data);
      setAssignedToId(data.assignedTo?.id ? String(data.assignedTo.id) : '');
    } catch (err) {
      toast.error(getError(err));
    }
  };

  const updateStatus = async (status) => {
    if (!detail) return;
    if (comment.trim().length < 5) {
      toast.error('Enter an investigation note of at least five characters for this status change.');
      return;
    }
    try {
      const { data } = await api.patch(`/reports/concerns/${detail.id}`, { status, message: comment || undefined });
      setDetail(data);
      toast.success('Updated');
      load();
    } catch (err) {
      toast.error(getError(err));
    }
  };

  const assignReport = async () => {
    if (!detail) return;
    try {
      const assignmentReason = window.prompt('Why is this report being assigned or unassigned? (minimum 5 characters)');
      if (!assignmentReason || assignmentReason.trim().length < 5) return;
      const { data } = await api.patch(`/reports/concerns/${detail.id}`, { assignedToId: assignedToId || null, assignmentReason });
      setDetail(data);
      toast.success('Report assignment updated');
      await openDetail(detail.id);
      load();
    } catch (err) {
      toast.error(getError(err));
    }
  };

  const addComment = async () => {
    if (!detail || !comment.trim()) return;
    try {
      await api.post(`/reports/concerns/${detail.id}/comments`, { message: comment });
      toast.success('Comment added');
      setComment('');
      openDetail(detail.id);
    } catch (err) {
      toast.error(getError(err));
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Reports & Concerns</h1>
          <p className="text-sm text-slate-500">Employee reports, complaints and resolution</p>
        </div>
        {canCreate && <button type="button" className="btn-primary" onClick={() => setShowForm(!showForm)}>
          {showForm ? 'Cancel' : 'Submit report'}
        </button>}
      </div>

      <section className="card grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div className="lg:col-span-2"><label className="label">Search</label><input className="input" value={filters.q} onChange={(e) => setFilters((old) => ({ ...old, q: e.target.value }))} placeholder="Report code, subject or category" /></div>
        <div><label className="label">Status</label><select className="input" value={filters.status} onChange={(e) => setFilters((old) => ({ ...old, status: e.target.value }))}><option value="">All statuses</option>{['SUBMITTED','ACKNOWLEDGED','UNDER_REVIEW','INVESTIGATING','RESOLVED','REJECTED','CLOSED','REOPENED'].map((v) => <option key={v}>{v}</option>)}</select></div>
        <div><label className="label">Priority</label><select className="input" value={filters.priority} onChange={(e) => setFilters((old) => ({ ...old, priority: e.target.value }))}><option value="">All priorities</option>{['NORMAL','IMPORTANT','URGENT'].map((v) => <option key={v}>{v}</option>)}</select></div>
        <div><label className="label">Category</label><input className="input" value={filters.category} onChange={(e) => setFilters((old) => ({ ...old, category: e.target.value }))} placeholder="e.g. Payroll Issue" /></div>
        <div><label className="label">Created from</label><input className="input" type="date" value={filters.from} onChange={(e) => setFilters((old) => ({ ...old, from: e.target.value }))} /></div>
        <div><label className="label">Created to</label><input className="input" type="date" value={filters.to} onChange={(e) => setFilters((old) => ({ ...old, to: e.target.value }))} /></div>
        {canExport && <div className="sm:col-span-2 lg:col-span-5"><button type="button" className="btn-secondary" onClick={exportCsv}>Export filtered concerns (CSV)</button></div>}
      </section>

      {showForm && canCreate && (
        <form onSubmit={submit} className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label">Category</label>
              <select className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {['Payroll Issue', 'Salary Discrepancy', 'Attendance', 'Leave', 'SSF/PF', 'Workplace', 'Harassment', 'Policy', 'Technical', 'Suggestion', 'Other'].map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">Priority</label>
              <select className="input" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>
                <option value="NORMAL">Normal</option>
                <option value="IMPORTANT">Important</option>
                <option value="URGENT">Urgent</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className="label">Subject</label>
              <input className="input" required value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className="label">Description</label>
              <textarea className="input min-h-[100px]" required value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.isConfidential} onChange={(e) => setForm({ ...form, isConfidential: e.target.checked })} />
              Confidential
            </label>
          </div>
          <button type="submit" className="btn-primary">Submit report</button>
        </form>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-100 bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Code</th>
                <th className="px-4 py-3">Subject</th>
                <th className="px-4 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {loading ? (
                <tr><td colSpan={3} className="px-4 py-12 text-center text-slate-400">Loading…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={3} className="px-4 py-12 text-center text-slate-400">No reports</td></tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.id} className="cursor-pointer hover:bg-slate-50" onClick={() => openDetail(r.id)}>
                    <td className="px-4 py-3 font-mono text-xs text-brand-600">{r.reportCode}</td>
                    <td className="px-4 py-3 font-medium">{r.subject}</td>
                    <td className="px-4 py-3"><span className="badge bg-slate-100 text-slate-700">{r.status}</span></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm min-h-[280px]">
          {!detail ? (
            <p className="text-slate-400">Select a report to view details</p>
          ) : (
            <div className="space-y-3">
              <div>
                <p className="font-mono text-xs text-brand-600">{detail.reportCode}</p>
                <h2 className="text-lg font-semibold">{detail.subject}</h2>
                <p className="text-sm text-slate-500">{detail.category} · {detail.priority} · {detail.status}</p>
              </div>
              <p className="text-sm whitespace-pre-wrap">{detail.description}</p>
              {detail.updates?.length > 0 && (
                <div className="border-t border-slate-100 pt-3">
                  <h3 className="text-sm font-semibold">Updates</h3>
                  <ul className="mt-2 space-y-2">
                    {detail.updates.map((u) => (
                      <li key={u.id} className="text-sm rounded-lg bg-slate-50 px-3 py-2">
                        <p>{u.message}</p>
                        <p className="text-xs text-slate-400">{u.user?.email} · {u.createdAt ? new Date(u.createdAt).toLocaleString() : ''}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {Array.isArray(detail.assignmentHistory) && detail.assignmentHistory.length > 0 && (
                <div className="border-t border-slate-100 pt-3"><h3 className="text-sm font-semibold">Assignment history</h3><ul className="mt-2 space-y-2">{detail.assignmentHistory.map((item) => <li key={item.id} className="rounded-lg bg-slate-50 px-3 py-2 text-xs"><p>{item.previousUserId ? `User #${item.previousUserId}` : 'Unassigned'} → {item.newUserId ? `User #${item.newUserId}` : 'Unassigned'}</p><p className="text-slate-500">{item.reason} · {item.changedBy?.email || 'Reviewer'} · {new Date(item.createdAt).toLocaleString()}</p></li>)}</ul></div>
              )}
              {canAssign && !['RESOLVED', 'REJECTED', 'CLOSED'].includes(String(detail.status).toUpperCase()) && canReview && (
                <div className="border-t border-slate-100 pt-3 space-y-2">
                  <label className="label">Assign report to</label>
                  <div className="flex flex-wrap gap-2">
                    <select className="input min-w-[220px] flex-1" value={assignedToId} onChange={(e) => setAssignedToId(e.target.value)}>
                      <option value="">Unassigned</option>
                      {assignees.map((u) => <option key={u.id} value={u.id}>{u.email} ({u.role?.replace('_', ' ')})</option>)}
                    </select>
                    <button type="button" className="btn-secondary" onClick={assignReport}>Save assignment</button>
                  </div>
                </div>
              )}
              <div className="border-t border-slate-100 pt-3 space-y-2">
                {canComment && <textarea className="input min-h-[70px]" placeholder={canReview ? 'Comment or decision reason (required to resolve/close)' : 'Investigation comment'} value={comment} onChange={(e) => setComment(e.target.value)} />}
                <div className="flex flex-wrap gap-2">
                  {canComment && <button type="button" className="btn-secondary text-xs" onClick={addComment}>Add comment</button>}
                  {canReview && !['RESOLVED', 'REJECTED', 'CLOSED'].includes(String(detail.status).toUpperCase()) && <><button type="button" className="btn-secondary text-xs" onClick={() => updateStatus('ACKNOWLEDGED')}>Acknowledge</button><button type="button" className="btn-secondary text-xs" onClick={() => updateStatus('UNDER_REVIEW')}>Under review</button></>}
                  {canReview && hasPermission('REPORT_RESOLVE') && !['RESOLVED', 'REJECTED', 'CLOSED'].includes(String(detail.status).toUpperCase()) && <><button type="button" className="btn-primary text-xs" onClick={() => updateStatus('RESOLVED')}>Resolve</button><button type="button" className="btn-secondary text-xs" onClick={() => updateStatus('REJECTED')}>Reject</button></>}
                  {canReview && hasPermission('REPORT_CLOSE') && !['RESOLVED', 'REJECTED', 'CLOSED'].includes(String(detail.status).toUpperCase()) && <button type="button" className="btn-secondary text-xs" onClick={() => updateStatus('CLOSED')}>Close</button>}
                  {hasRole('ADMIN') && ['RESOLVED', 'REJECTED', 'CLOSED'].includes(String(detail.status).toUpperCase()) && <button type="button" className="btn-secondary text-xs" onClick={() => updateStatus('REOPENED')}>Reopen with reason</button>}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
