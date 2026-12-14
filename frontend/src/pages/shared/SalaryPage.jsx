import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { formatNPR } from '../../lib/format';
import { useAuth } from '../../contexts/AuthContext';
import { Search, CheckCircle2, Clock3, XCircle } from 'lucide-react';

function AmountField({ label, name, form, setForm, required = false }) {
  return (
    <div>
      <label className="label">{label}</label>
      <input
        type="text"
        inputMode="decimal"
        autoComplete="off"
        className="input tabular-nums"
        value={form[name] ?? ''}
        onChange={(event) => setForm((current) => ({ ...current, [name]: event.target.value }))}
        required={required}
        aria-label={label}
      />
    </div>
  );
}

export default function SalaryPage() {
  const { hasPermission, hasRole, user } = useAuth();
  const isHr = hasRole('HR');
  const isPayrollManager = hasRole('PAYROLL_MANAGER');
  const isAdmin = hasRole('ADMIN');
  const canEdit = hasPermission('SALARY_EDIT') && (isHr || isPayrollManager);
  const canReview = isHr || isPayrollManager || isAdmin;
  const [rows, setRows] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get('/salary');
      setRows(Array.isArray(data) ? data : []);
    } catch (err) {
      toast.error(getError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadApprovals = useCallback(async () => {
    if (!canReview) return;
    try {
      const { data } = await api.get('/salary/changes/requests');
      setApprovals(Array.isArray(data) ? data : []);
    } catch (err) {
      toast.error(getError(err));
    }
  }, [canReview]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadApprovals(); }, [loadApprovals]);

  const filtered = rows.filter((r) => {
    if (!q.trim()) return true;
    const s = q.toLowerCase();
    const emp = r.employee || {};
    return [emp.employeeCode, emp.firstName, emp.lastName, emp.email]
      .some((value) => String(value || '').toLowerCase().includes(s));
  });

  const openEdit = (row) => {
    setEditing(row);
    setForm({
      salaryBasis: row.salaryBasis || 'MONTHLY',
      basicSalaryBasis: row.basicSalaryBasis || row.salaryBasis || 'MONTHLY',
      allowancesSalaryBasis: row.allowancesSalaryBasis || row.salaryBasis || 'MONTHLY',
      basicSalary: String(row.basicSalary ?? ''),
      housingAllowance: String(row.housingAllowance ?? '0'),
      transportAllowance: String(row.transportAllowance ?? '0'),
      otherAllowance: String(row.otherAllowance ?? '0'),
      overtimeRate: String(row.overtimeRate ?? '0'),
      customComponentsText: JSON.stringify(row.customComponents || [], null, 2),
      reason: '',
      effectiveFrom: row.effectiveFrom ? new Date(row.effectiveFrom).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
    });
  };

  const save = async (event) => {
    event.preventDefault();
    if (!editing) return;
    if (!form.reason.trim()) {
      toast.error('Please enter the reason for this salary change.');
      return;
    }
    const amountFields = ['basicSalary', 'housingAllowance', 'transportAllowance', 'otherAllowance', 'overtimeRate'];
    if (amountFields.some((field) => !Number.isFinite(Number(form[field] ?? 0)) || Number(form[field] ?? 0) < 0 || Number(form[field] ?? 0) > 999999999999)) { toast.error('Salary and allowance values must be valid non-negative amounts.'); return; }
    if (Number(form.basicSalary) <= 0) { toast.error('Basic salary must be greater than zero.'); return; }
    if (form.effectiveFrom && Number.isNaN(new Date(form.effectiveFrom).getTime())) { toast.error('Enter a valid effective date.'); return; }
    let customComponents;
    try { customComponents = JSON.parse(form.customComponentsText || '[]'); } catch { toast.error('Custom components must be valid JSON.'); return; }
    if (!Array.isArray(customComponents)) { toast.error('Custom components must be a JSON array.'); return; }
    setSaving(true);
    try {
      const { customComponentsText, ...salaryFields } = form;
      const { data } = await api.put(`/salary/${editing.employeeId}`, { ...salaryFields, customComponents });
      toast.success(data.message || 'Salary request submitted for approval.');
      setEditing(null);
      await Promise.all([load(), loadApprovals()]);
    } catch (err) {
      toast.error(getError(err));
    } finally {
      setSaving(false);
    }
  };

  const review = async (requestId, action) => {
    let reason = '';
    if (action === 'reject') {
      reason = window.prompt('Please provide a reason for rejecting this salary change:') || '';
      if (!reason.trim()) {
        toast.error('A rejection reason is required.');
        return;
      }
    }
    try {
      const { data } = await api.post(`/salary/changes/requests/${requestId}/${action}`, action === 'reject' ? { reason } : {});
      toast.success(data.message || (action === 'approve' ? 'Approval recorded' : 'Request rejected'));
      await Promise.all([load(), loadApprovals()]);
    } catch (err) {
      toast.error(getError(err));
    }
  };

  const money = (v) => formatNPR(v);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Salary</h1>
        <p className="text-sm text-slate-500">Salary structures and controlled change approvals</p>
      </div>

      {canReview && (
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="font-semibold text-slate-900">Salary change approvals</h2>
              <p className="text-xs text-slate-500">Review the complete proposal. One approval from the other authorized role (HR or Payroll Manager) is required. Admin has read-only visibility.</p>
            </div>
            <span className="rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-700">{approvals.length} pending</span>
          </div>
          {approvals.length === 0 ? (
            <p className="px-5 py-7 text-center text-sm text-slate-400">No salary changes are waiting for approval.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {approvals.map((request) => {
                const requiredRole = request.requiredRole || (request.requestedBy?.role === 'HR' ? 'PAYROLL_MANAGER' : 'HR');
                const approval = request.approvals.find((item) => item.stage === requiredRole) || request.approvals.find((item) => item.status === 'PENDING');
                const canAct = (isHr || isPayrollManager) && requiredRole === user?.role && approval?.status === 'PENDING' && request.requestedBy?.id !== user?.id;
                return (
                  <div key={request.requestToken} className="flex flex-col gap-4 px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-900">{request.employee?.firstName} {request.employee?.lastName} <span className="font-mono text-xs text-brand-600">{request.employee?.employeeCode}</span></p>
                      <p className="mt-1 text-xs text-slate-500">Requested by {request.requestedBy?.email} · {new Date(request.createdAt).toLocaleString()}</p>
                      <div className="mt-3 grid gap-2 rounded-lg bg-slate-50 p-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
                        <p>Request type: <strong>{request.payload?.isInitialSetup ? 'Initial salary assignment' : 'Salary revision'}</strong></p>
                        <p>Basis: <strong>{request.payload?.salaryBasis || 'MONTHLY'}</strong></p>
                        <p>Basic salary: <strong>{money(request.payload?.basicSalary)}</strong></p>
                        <p>Housing: <strong>{money(request.payload?.housingAllowance)}</strong></p>
                        <p>Transport: <strong>{money(request.payload?.transportAllowance)}</strong></p>
                        <p>Other allowance: <strong>{money(request.payload?.otherAllowance)}</strong></p>
                        <p>Overtime rate: <strong>{money(request.payload?.overtimeRate)}</strong></p>
                        <p>Effective from: <strong>{request.payload?.effectiveFrom ? new Date(request.payload.effectiveFrom).toLocaleDateString() : '—'}</strong></p>
                        <p className="sm:col-span-2 lg:col-span-3">Reason: <strong>{request.payload?.reason || '—'}</strong></p>
                        <p className="sm:col-span-2 lg:col-span-3">Additional components: <strong className="font-mono whitespace-pre-wrap break-all">{JSON.stringify(request.payload?.customComponents || [])}</strong></p>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {['HR', 'PAYROLL_MANAGER'].map((stage) => {
                          const item = request.approvals.find((a) => a.stage === stage);
                          return <span key={stage} className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium ${item?.status === 'APPROVED' ? 'bg-emerald-50 text-emerald-700' : item?.status === 'REJECTED' ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-700'}`}>
                            {item?.status === 'APPROVED' ? <CheckCircle2 className="h-3 w-3" /> : item?.status === 'REJECTED' ? <XCircle className="h-3 w-3" /> : <Clock3 className="h-3 w-3" />}
                            {stage === 'PAYROLL_MANAGER' ? 'Payroll Manager' : 'HR'}: {item?.status || (stage === requiredRole ? 'Pending' : 'Not required')}
                          </span>;
                        })}
                      </div>
                    </div>
                    {canAct && (
                      <div className="flex shrink-0 gap-2">
                        <button type="button" className="btn-secondary text-sm" onClick={() => review(approval.id, 'reject')}>Reject</button>
                        <button type="button" className="btn-primary text-sm" onClick={() => review(approval.id, 'approve')}>Approve</button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      <div className="relative max-w-md">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input className="input pl-9" placeholder="Search by employee code, name or email…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-100 bg-slate-50 text-xs uppercase text-slate-500">
              <tr><th className="px-4 py-3 font-medium">Employee</th><th className="px-4 py-3 font-medium">Basis</th><th className="px-4 py-3 font-medium">Basic</th><th className="px-4 py-3 font-medium">Allowances</th><th className="px-4 py-3 font-medium">OT rate</th><th className="px-4 py-3 font-medium">Setup status</th><th className="px-4 py-3 font-medium text-right">Actions</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {loading ? <tr><td colSpan={7} className="px-4 py-12 text-center text-slate-400">Loading salary records…</td></tr> : filtered.length === 0 ? <tr><td colSpan={7} className="px-4 py-12 text-center text-slate-400">No salary records found.</td></tr> : filtered.map((r) => (
                <tr key={r.id || r.employeeId} className="hover:bg-slate-50/80">
                  <td className="px-4 py-3"><span className="font-mono text-xs text-brand-600">{r.employee?.employeeCode}</span><span className="ml-2 font-medium">{r.employee?.firstName} {r.employee?.lastName}</span></td>
                  <td className="px-4 py-3 text-xs">{`${r.basicSalaryBasis || r.salaryBasis || 'MONTHLY'} basic / ${r.allowancesSalaryBasis || r.salaryBasis || 'MONTHLY'} allowances`}</td><td className="px-4 py-3 tabular-nums">{r.hasSalary ? money(r.basicSalary) : '—'}</td>
                  <td className="px-4 py-3 text-slate-600 tabular-nums">{r.hasSalary ? money(Number(r.housingAllowance || 0) + Number(r.transportAllowance || 0) + Number(r.otherAllowance || 0)) : '—'}</td>
                  <td className="px-4 py-3 tabular-nums">{r.hasSalary ? money(r.overtimeRate) : '—'}</td>
                  <td className="px-4 py-3">{r.hasSalary ? <span className="badge bg-green-100 text-green-800">Assigned</span> : <span className="badge bg-amber-100 text-amber-800">Not assigned</span>}</td>
                  <td className="px-4 py-3 text-right">{canEdit && <button type="button" className="text-sm font-medium text-brand-600 hover:text-brand-700" onClick={() => openEdit(r)}>{r.hasSalary ? 'Request edit' : 'Assign salary'}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm">
          <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl">
            <div className="mb-5">
              <p className="text-xs font-semibold uppercase tracking-wider text-brand-600">Approval required</p>
              <h2 className="mt-1 text-xl font-semibold text-slate-900">{editing.hasSalary ? 'Request salary change' : 'Request initial salary assignment'}</h2>
              <p className="text-sm text-slate-500">{editing.employee?.employeeCode} · {editing.employee?.firstName} {editing.employee?.lastName}</p>
              <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">This proposal remains pending and does not affect payroll until the other authorized role (HR or Payroll Manager) approves it. You cannot approve your own request.</p>
            </div>
            <form onSubmit={save} className="space-y-5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div><label className="label">Basic salary basis</label><select className="input" value={form.basicSalaryBasis || 'MONTHLY'} onChange={(e) => setForm((current) => ({ ...current, basicSalaryBasis: e.target.value }))}><option value="MONTHLY">Monthly</option><option value="ANNUAL">Annual (divided by 12)</option></select></div><div><label className="label">Allowance basis</label><select className="input" value={form.allowancesSalaryBasis || 'MONTHLY'} onChange={(e) => setForm((current) => ({ ...current, allowancesSalaryBasis: e.target.value }))}><option value="MONTHLY">Monthly</option><option value="ANNUAL">Annual (divided by 12)</option></select></div>
                <AmountField label="Basic salary" name="basicSalary" form={form} setForm={setForm} required />
                <AmountField label="Overtime rate" name="overtimeRate" form={form} setForm={setForm} />
                <AmountField label="Housing allowance" name="housingAllowance" form={form} setForm={setForm} />
                <AmountField label="Transport allowance" name="transportAllowance" form={form} setForm={setForm} />
                <AmountField label="Other allowance" name="otherAllowance" form={form} setForm={setForm} />
                <p className="text-xs text-slate-500 sm:col-span-2">Suggestion: enter amounts as numbers without commas. PayrollPro stores numeric values and displays them using NPR 1,00,000.00 grouping. Basic salary must be positive; allowances and overtime may be zero.</p>
                <div><label className="label">Effective from</label><input type="date" className="input" value={form.effectiveFrom || ''} onChange={(e) => setForm((current) => ({ ...current, effectiveFrom: e.target.value }))} required /></div>
              </div>
              <div>
                <label className="label">Additional earning and deduction components (JSON)</label>
                <textarea className="input min-h-[150px] font-mono text-xs" value={form.customComponentsText || '[]'} onChange={(e) => setForm((current) => ({ ...current, customComponentsText: e.target.value }))} spellCheck="false" aria-label="Additional salary components" />
                <p className="mt-1 text-xs text-slate-500">Each item needs a name, type (EARNING or DEDUCTION), and amount. Optional flags: taxable and statutory. Each item may include salaryBasis (MONTHLY or ANNUAL); omitted values use the allowance basis. Use an empty array when none apply.</p>
              </div>
              <div><label className="label">Reason for change</label><textarea className="input min-h-[88px]" value={form.reason || ''} onChange={(e) => setForm((current) => ({ ...current, reason: e.target.value }))} placeholder="Explain why this salary change is being requested" required /></div>
              <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
                <button type="button" className="btn-secondary" disabled={saving} onClick={() => setEditing(null)}>Cancel</button>
                <button type="submit" className="btn-primary" disabled={saving}>{saving ? 'Submitting…' : 'Submit for approval'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
