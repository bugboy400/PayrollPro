import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Check, RefreshCw, Send, ShieldCheck, X, AlertTriangle } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';

const TYPES = [
  ['TAX_SCHEDULE', 'Verified income tax schedule', 'TAX_RULES_MANAGE', 'TAX_RULES_REVIEW'],
  ['STATUTORY_CONFIG', 'SSF / EPF rule', 'STATUTORY_RULES_MANAGE', 'STATUTORY_RULES_REVIEW'],
  ['STATUTORY_ENROLLMENT', 'Employee statutory assignment', 'SCHEME_ASSIGNMENTS_MANAGE', 'SCHEME_ASSIGNMENTS_REVIEW'],
  ['OTHER_EMPLOYER_CONTRIBUTION_RULE', 'Other employer contribution rule', 'EMPLOYER_CONTRIBUTIONS_MANAGE', 'EMPLOYER_CONTRIBUTIONS_REVIEW'],
  ['EMPLOYEE_DEDUCTION_RULE', 'Other deduction rule', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE'],
  ['EMPLOYEE_DEDUCTION_ASSIGNMENT', 'Employee deduction assignment', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE'],
];
const statuses = ['PENDING_REVIEW', 'APPROVED', 'RETURNED', 'REJECTED'];
const pretty = (value = '') => String(value).replaceAll('_', ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

export default function ConfigurationChangesPage() {
  const { hasAnyPermission, hasPermission, user } = useAuth();
  const location = useLocation();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState('PENDING_REVIEW');
  const [form, setForm] = useState(() => ({ entityType: location.state?.configurationRequest?.entityType || 'STATUTORY_CONFIG', entityId: location.state?.configurationRequest?.entityId || '', action: location.state?.configurationRequest?.action || 'CORRECT', reason: location.state?.configurationRequest?.reason || '', proposedData: location.state?.configurationRequest?.proposedData || '{\n  "employeeRate": 0\n}' }));
  const [reviewNotes, setReviewNotes] = useState({});
  const [resubmittingId, setResubmittingId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get('/configuration-changes', { params: filter ? { status: filter } : {} });
      setRows(Array.isArray(data) ? data : []);
    } catch (error) { toast.error(error.response?.data?.error || error.response?.data?.message || 'Could not load configuration change requests'); }
    finally { setLoading(false); }
  }, [filter]);

  useEffect(() => { load(); }, [load]);

  const selectedType = useMemo(() => TYPES.find(([key]) => key === form.entityType), [form.entityType]);
  const proposedFields = useMemo(() => { try { const parsed = JSON.parse(form.proposedData || '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; } }, [form.proposedData]);
  const setProposedField = (key, value) => setForm((old) => { let current = {}; try { current = JSON.parse(old.proposedData || '{}'); } catch { current = {}; } return { ...old, proposedData: JSON.stringify({ ...current, [key]: value }, null, 2) }; });
  const canCreate = selectedType && hasPermission(selectedType[2]);

  const submit = async (event) => {
    event.preventDefault();
    if (!canCreate) return toast.error('You do not have permission to request a change for this configuration type.');
    let proposedData = null;
    if (form.action === 'CORRECT') {
      try { proposedData = JSON.parse(form.proposedData); }
      catch { return toast.error('Correction fields must be valid JSON.'); }
      if (!proposedData || Array.isArray(proposedData) || typeof proposedData !== 'object') return toast.error('Enter correction fields as a JSON object.');
    }
    setSaving(true);
    try {
      if (resubmittingId) await api.post(`/configuration-changes/${resubmittingId}/resubmit`, { reason: form.reason, proposedData });
      else await api.post('/configuration-changes', { ...form, entityId: Number(form.entityId), proposedData });
      toast.success(resubmittingId ? 'Corrected request resubmitted for independent review' : 'Change request submitted for independent review');
      setResubmittingId(null);
      setForm((old) => ({ ...old, entityId: '', reason: '' }));
      await load();
    } catch (error) { toast.error(error.response?.data?.error || error.response?.data?.message || 'Could not submit change request'); }
    finally { setSaving(false); }
  };

  const review = async (row, decision) => {
    const notes = reviewNotes[row.id] || '';
    if (decision !== 'APPROVE' && notes.trim().length < 8) return toast.error('Add at least eight characters of reviewer notes.');
    setSaving(true);
    try {
      await api.post(`/configuration-changes/${row.id}/review`, { decision, notes });
      toast.success(decision === 'APPROVE' ? (row.action === 'CORRECT' ? 'Correction version created as a draft' : 'Configuration retired') : `Request ${decision.toLowerCase()}d`);
      await load();
    } catch (error) { toast.error(error.response?.data?.error || error.response?.data?.message || 'Could not review request'); }
    finally { setSaving(false); }
  };

  const beginResubmit = (row) => {
    setResubmittingId(row.id);
    setForm({ entityType: row.entityType, entityId: String(row.entityId), action: row.action, reason: `${row.reason} (corrected after reviewer feedback)`, proposedData: JSON.stringify(row.proposedData || {}, null, 2) });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const deleteRequest = async (row) => {
    if (!window.confirm(`Delete returned/rejected request #${row.id}? The original configuration and payroll history will not be deleted.`)) return;
    try { await api.delete(`/configuration-changes/${row.id}`); toast.success('Unapproved change request deleted'); await load(); }
    catch (error) { toast.error(error.response?.data?.error || error.response?.data?.message || 'Could not delete request'); }
  };

  const reviewable = (row) => {
    const type = TYPES.find(([key]) => key === row.entityType);
    return type && hasPermission(type[3]) && row.status === 'PENDING_REVIEW';
  };

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-blue-600">Payroll governance</p><h1 className="mt-1 text-2xl font-bold text-slate-900 dark:text-white">Configuration change requests</h1><p className="mt-1 max-w-3xl text-sm text-slate-500">Use this governance workflow when an approved payroll rule or verified employee scheme assignment needs a controlled correction or retirement. It does not replace ordinary payroll adjustments.</p></div>
        <button onClick={load} className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"><RefreshCw className="h-4 w-4"/> Refresh</button>
      </div>

      <section className="grid gap-3 rounded-2xl border border-blue-200 bg-blue-50/60 p-4 text-sm text-slate-700 dark:border-blue-900 dark:bg-blue-950/20 dark:text-slate-200 md:grid-cols-3">
        <div><h2 className="font-semibold text-slate-900 dark:text-white">What belongs here?</h2><p className="mt-1 text-xs">Income-tax schedules, SSF/EPF contribution rules, verified employee statutory applicability, other employer-contribution rules, and approved deduction rules or assignments.</p></div>
        <div><h2 className="font-semibold text-slate-900 dark:text-white">How a correction works</h2><p className="mt-1 text-xs">The maker submits the record ID, reason and proposed values. A different authorized reviewer approves, returns or rejects it. Approval creates a replacement draft; the current approved version remains in use until that draft passes its normal verification and activation.</p></div>
        <div><h2 className="font-semibold text-slate-900 dark:text-white">What retirement means</h2><p className="mt-1 text-xs">Retirement stops future use according to the approved effective date. It does not delete the old rule, employee history, payslips or completed payroll. Use Payroll Adjustments &amp; Deductions for a correction to an individual payroll result instead.</p></div>
      </section>

      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
        <div className="mb-4 flex items-center justify-between gap-2"><div className="flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-blue-600"/><h2 className="font-semibold text-slate-900 dark:text-white">{resubmittingId ? `Resubmit request #${resubmittingId}` : 'Submit a correction or retirement request'}</h2></div>{resubmittingId && <button type="button" className="text-xs text-slate-500 underline" onClick={() => { setResubmittingId(null); setForm({ entityType: 'STATUTORY_CONFIG', entityId: '', action: 'CORRECT', reason: '', proposedData: '{\n  \"employeeRate\": 0\n}' }); }}>Cancel resubmission</button>}</div>
        <form onSubmit={submit} className="grid gap-4 md:grid-cols-2">
          <label className="text-sm font-medium text-slate-700 dark:text-slate-200">Configuration type<select disabled={Boolean(resubmittingId)} value={form.entityType} onChange={(e) => setForm({ ...form, entityType: e.target.value, action: e.target.value === 'TAX_SCHEDULE' ? 'RETIRE' : form.action })} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-800">{TYPES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          <label className="text-sm font-medium text-slate-700 dark:text-slate-200">Record ID<input required min="1" type="number" disabled={Boolean(resubmittingId)} value={form.entityId} onChange={(e) => setForm({ ...form, entityId: e.target.value })} placeholder="Enter the record ID" className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-800"/></label>
          <label className="text-sm font-medium text-slate-700 dark:text-slate-200">Request type<select disabled={Boolean(resubmittingId)} value={form.action} onChange={(e) => setForm({ ...form, action: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-800">{form.entityType !== 'TAX_SCHEDULE' && <option value="CORRECT">Correct — create a new draft version</option>}<option value="RETIRE">Retire — stop future use</option></select></label>
          <label className="text-sm font-medium text-slate-700 dark:text-slate-200">Reason<textarea required minLength="8" rows="2" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="Explain why this record needs correction or retirement" className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-800"/></label>
          {form.action === 'CORRECT' && form.entityType === 'STATUTORY_CONFIG' && <div className="md:col-span-2 grid gap-3 rounded-xl border border-slate-200 p-4 sm:grid-cols-2"><div className="sm:col-span-2 text-sm font-semibold">Corrected SSF / EPF rule values</div><label className="text-sm">Employee rate (%)<input type="number" min="0" max="100" step="0.00001" className="input mt-1" value={proposedFields.employeeRate ?? ''} onChange={(e) => setProposedField('employeeRate', e.target.value === '' ? null : Number(e.target.value))}/></label><label className="text-sm">Employer rate (%)<input type="number" min="0" max="100" step="0.00001" className="input mt-1" value={proposedFields.employerRate ?? ''} onChange={(e) => setProposedField('employerRate', e.target.value === '' ? null : Number(e.target.value))}/></label><label className="text-sm">Contribution base<select className="input mt-1" value={proposedFields.baseType || 'BASIC'} onChange={(e) => setProposedField('baseType', e.target.value)}><option value="BASIC">Basic salary</option><option value="GROSS">Gross earnings</option><option value="BASIC_PLUS_ALLOWANCES">Basic + allowances</option><option value="CUSTOM">Custom base</option></select></label><label className="text-sm">Effective from<input type="date" required className="input mt-1" value={proposedFields.effectiveFrom || ''} onChange={(e) => setProposedField('effectiveFrom', e.target.value)}/></label><label className="text-sm">Effective to<input type="date" className="input mt-1" value={proposedFields.effectiveTo || ''} onChange={(e) => setProposedField('effectiveTo', e.target.value || null)}/></label><label className="text-sm">Issuing authority<input className="input mt-1" value={proposedFields.authority || ''} onChange={(e) => setProposedField('authority', e.target.value)}/></label><label className="text-sm">Reference number<input className="input mt-1" value={proposedFields.referenceNumber || ''} onChange={(e) => setProposedField('referenceNumber', e.target.value)}/></label><label className="text-sm sm:col-span-2">Official source URL<input type="url" className="input mt-1" value={proposedFields.sourceUrl || ''} onChange={(e) => setProposedField('sourceUrl', e.target.value)}/></label><label className="text-sm sm:col-span-2">Correction reason / reviewer context<textarea rows="2" className="input mt-1" value={proposedFields.changeReason || ''} onChange={(e) => setProposedField('changeReason', e.target.value)}/></label></div>}
          {form.action === 'CORRECT' && form.entityType === 'OTHER_EMPLOYER_CONTRIBUTION_RULE' && <div className="md:col-span-2 grid gap-3 rounded-xl border border-slate-200 p-4 sm:grid-cols-2"><div className="sm:col-span-2 text-sm font-semibold">Corrected employer contribution values</div><label className="text-sm">Calculation<select className="input mt-1" value={proposedFields.calculation || 'PERCENTAGE'} onChange={(e) => setProposedField('calculation', e.target.value)}><option value="PERCENTAGE">Percentage of eligible base</option><option value="FIXED_MONTHLY">Fixed monthly amount</option></select></label>{proposedFields.calculation === 'FIXED_MONTHLY' ? <label className="text-sm">Fixed monthly amount (NPR)<input type="number" min="0.01" step="0.01" className="input mt-1" value={proposedFields.fixedAmount ?? ''} onChange={(e) => setProposedField('fixedAmount', e.target.value === '' ? null : Number(e.target.value))}/></label> : <label className="text-sm">Rate (%)<input type="number" min="0" max="100" step="0.00001" className="input mt-1" value={proposedFields.rate ?? ''} onChange={(e) => setProposedField('rate', e.target.value === '' ? null : Number(e.target.value))}/></label>}<label className="text-sm">Eligible base<select className="input mt-1" value={proposedFields.baseType || 'BASIC'} onChange={(e) => setProposedField('baseType', e.target.value)}><option value="BASIC">Basic salary</option><option value="ALLOWANCES">Allowances</option><option value="GROSS">Gross earnings</option></select></label><label className="text-sm">Effective from<input type="date" required className="input mt-1" value={proposedFields.effectiveFrom || ''} onChange={(e) => setProposedField('effectiveFrom', e.target.value)}/></label><label className="text-sm">Effective to<input type="date" className="input mt-1" value={proposedFields.effectiveTo || ''} onChange={(e) => setProposedField('effectiveTo', e.target.value || null)}/></label><label className="text-sm">Authority<input className="input mt-1" value={proposedFields.authority || ''} onChange={(e) => setProposedField('authority', e.target.value)}/></label><label className="text-sm">Official source URL<input type="url" className="input mt-1" value={proposedFields.sourceUrl || ''} onChange={(e) => setProposedField('sourceUrl', e.target.value)}/></label><label className="text-sm">Internal policy reference<input className="input mt-1" value={proposedFields.sourceReference || ''} onChange={(e) => setProposedField('sourceReference', e.target.value)}/></label></div>}
          {form.action === 'CORRECT' && form.entityType === 'STATUTORY_ENROLLMENT' && <div className="md:col-span-2 grid gap-3 rounded-xl border border-slate-200 p-4 sm:grid-cols-2"><div className="sm:col-span-2 text-sm font-semibold">Corrected employee assignment values</div><label className="text-sm">Membership / registration ID<input className="input mt-1" value={proposedFields.externalId || ''} onChange={(e) => setProposedField('externalId', e.target.value)}/></label><label className="text-sm">Effective from<input type="date" required className="input mt-1" value={proposedFields.effectiveFrom || ''} onChange={(e) => setProposedField('effectiveFrom', e.target.value)}/></label><label className="text-sm">Effective to<input type="date" className="input mt-1" value={proposedFields.effectiveTo || ''} onChange={(e) => setProposedField('effectiveTo', e.target.value || null)}/></label><label className="text-sm sm:col-span-2">Supporting document reference (optional)<input className="input mt-1" value={proposedFields.evidenceReference || ''} onChange={(e) => setProposedField('evidenceReference', e.target.value)}/><span className="mt-1 block text-xs text-slate-500">A registration, letter, certificate or internal HR file number. Do not enter a web link.</span></label><label className="text-sm sm:col-span-2">Reason<textarea rows="2" className="input mt-1" value={proposedFields.reason || ''} onChange={(e) => setProposedField('reason', e.target.value)}/></label></div>}
          {form.action === 'CORRECT' && !['STATUTORY_CONFIG','OTHER_EMPLOYER_CONTRIBUTION_RULE','STATUTORY_ENROLLMENT'].includes(form.entityType) && <label className="md:col-span-2 text-sm font-medium text-slate-700 dark:text-slate-200">Fields to correct (JSON)<textarea required rows="6" value={form.proposedData} onChange={(e) => setForm({ ...form, proposedData: e.target.value })} spellCheck="false" className="mt-1 w-full rounded-lg border border-slate-300 bg-slate-50 px-3 py-2.5 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"/><span className="mt-1 block text-xs font-normal text-slate-500">Only editable fields for the selected configuration type are accepted. Enter the changed values only. Approval creates a replacement draft; the existing verified version remains active until the replacement passes its own independent verification and activation.</span></label>}
          <div className="md:col-span-2 flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-slate-500">Your request cannot be approved by the same user who submitted it.</p><button disabled={saving || !canCreate} className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"><Send className="h-4 w-4"/>{saving ? 'Submitting…' : resubmittingId ? 'Resubmit corrected request' : 'Submit for independent review'}</button></div>
        </form>
        {!canCreate && <p className="mt-3 text-xs text-amber-700">Your account does not have the maker permission for this configuration type.</p>}
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-700 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-700"><div><h2 className="font-semibold text-slate-900 dark:text-white">Request history</h2><p className="text-xs text-slate-500">Shared across authorized users</p></div><select value={filter} onChange={(e) => setFilter(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"><option value="">All statuses</option>{statuses.map((s) => <option key={s} value={s}>{pretty(s)}</option>)}</select></div>
        {loading ? <div className="p-8 text-center text-sm text-slate-500">Loading requests…</div> : rows.length === 0 ? <div className="p-10 text-center text-sm text-slate-500">No configuration change requests found.</div> : <div className="divide-y divide-slate-100 dark:divide-slate-800">{rows.map((row) => <article key={row.id} className="p-5">
          <div className="flex flex-wrap items-start justify-between gap-3"><div><div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-slate-900 dark:text-white">#{row.id} · {pretty(row.entityType)} #{row.entityId}</span><span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${row.status === 'APPROVED' ? 'bg-emerald-50 text-emerald-700' : row.status === 'PENDING_REVIEW' ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600'}`}>{pretty(row.status)}</span></div><p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{pretty(row.action)} · {row.reason}</p><p className="mt-1 text-xs text-slate-400">Submitted {new Date(row.createdAt).toLocaleString()} · Maker user #{row.createdById}{row.reviewedById ? ` · Reviewed by user #${row.reviewedById}` : ''}</p>{row.resultEntityId && <p className="mt-2 text-xs font-semibold text-blue-700">{row.action === 'CORRECT' ? `Replacement draft created: #${row.resultEntityId}. It must pass the normal review before payroll can use it.` : `Record #${row.resultEntityId} was retired; its history remains preserved.`}</p>}{row.parentRequestId && <p className="mt-1 text-xs text-blue-700">Resubmitted from request #{row.parentRequestId}</p>}{row.reviewerNotes && <p className="mt-2 text-xs text-slate-500">Reviewer notes: {row.reviewerNotes}</p>}{['RETURNED','REJECTED'].includes(row.status) && Number(row.createdById) === Number(user?.id) && <div className="mt-3 flex flex-wrap gap-2">{!rows.some((child) => child.parentRequestId === row.id) && <button type="button" onClick={() => beginResubmit(row)} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white">Correct & resubmit</button>}{!rows.some((child) => child.parentRequestId === row.id) && <button type="button" onClick={() => deleteRequest(row)} className="rounded-lg border border-rose-200 px-3 py-2 text-xs font-semibold text-rose-700">Delete request</button>}</div>}</div></div>
          {reviewable(row) && <div className="mt-4 flex flex-col gap-2 rounded-xl bg-slate-50 p-3 dark:bg-slate-800/70"><label className="text-xs font-medium text-slate-600 dark:text-slate-300">Reviewer notes (required for return/reject)<input value={reviewNotes[row.id] || ''} onChange={(e) => setReviewNotes((old) => ({ ...old, [row.id]: e.target.value }))} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900" placeholder="Explain your decision"/></label><div className="flex flex-wrap gap-2"><button disabled={saving} onClick={() => review(row, 'APPROVE')} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"><Check className="h-4 w-4"/> Approve</button><button disabled={saving} onClick={() => review(row, 'RETURN')} className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-3 py-2 text-xs font-semibold text-amber-700 disabled:opacity-50"><AlertTriangle className="h-4 w-4"/> Return</button><button disabled={saving} onClick={() => review(row, 'REJECT')} className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3 py-2 text-xs font-semibold text-rose-700 disabled:opacity-50"><X className="h-4 w-4"/> Reject</button></div></div>}
        </article>)}</div>}
      </section>
    </div>
  );
}
