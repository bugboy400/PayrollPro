import { formatNPR, formatNepalNumber } from '../../lib/format';
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';

const blank = { label: '', lowerBound: '', upperBound: '', rate: '', fixedTax: 0, effectiveFrom: '', effectiveTo: '', isActive: true, fiscalYear: '', authority: '', sourceUrl: '' };

export default function TaxBracketsPage({ sourceSuggestion = null, onSourceSuggestionUsed = () => {} }) {
  const { hasPermission, user } = useAuth();
  const canManageTax = hasPermission('TAX_RULES_MANAGE');
  const canReviewTax = hasPermission('TAX_RULES_REVIEW');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(blank);
  const [verifyTarget, setVerifyTarget] = useState(null);
  const [verifyConfirmed, setVerifyConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const load = async () => { setLoading(true); try { const { data } = await api.get('/tax-brackets'); setRows(Array.isArray(data) ? data : []); } catch (e) { toast.error(getError(e)); } finally { setLoading(false); } };
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!sourceSuggestion) return;
    setEditingId(null);
    setForm({ ...blank, label: 'Review official source update', authority: sourceSuggestion.source?.name || 'IRD — verify official publication', sourceUrl: sourceSuggestion.sourceUrl || '' });
    setShowForm(true);
    onSourceSuggestionUsed();
  }, [sourceSuggestion, onSourceSuggestionUsed]);
  const beginEdit = (row) => {
    setEditingId(row.id);
    setForm({ label: row.label || '', lowerBound: String(row.lowerBound ?? ''), upperBound: row.upperBound == null ? '' : String(row.upperBound), rate: String(row.rate ?? ''), fixedTax: String(row.fixedTax ?? 0), effectiveFrom: new Date(row.effectiveFrom).toISOString().slice(0, 10), effectiveTo: row.effectiveTo ? new Date(row.effectiveTo).toISOString().slice(0, 10) : '', isActive: row.isActive, fiscalYear: row.fiscalYear || '', authority: row.authority || '', sourceUrl: row.sourceUrl || '' });
    setShowForm(true);
  };
  const save = async (event) => {
    event.preventDefault(); setSaving(true);
    try {
      const payload = { ...form, lowerBound: Number(form.lowerBound), upperBound: form.upperBound === '' ? null : Number(form.upperBound), rate: Number(form.rate), fixedTax: Number(form.fixedTax || 0), effectiveTo: form.effectiveTo || null };
      if (editingId) await api.patch(`/tax-brackets/${editingId}`, payload); else await api.post('/tax-brackets', payload);
      toast.success(editingId ? 'Draft tax rule updated. Submit it for independent review when ready.' : 'Tax rule saved as a draft. Submit it for independent review when ready.');
      setForm(blank); setEditingId(null); setShowForm(false); await load();
    } catch (e) { toast.error(getError(e)); } finally { setSaving(false); }
  };
  const submitForReview = async (row) => {
    try { await api.post(`/tax-brackets/${row.id}/submit`); toast.success('Tax rule submitted for independent review.'); await load(); }
    catch (e) { toast.error(getError(e)); }
  };
  const returnForCorrection = async (row) => {
    const returnNotes = window.prompt(`Explain the corrections required for ${row.label} (minimum 5 characters):`);
    if (!returnNotes || returnNotes.trim().length < 5) return;
    try { await api.post(`/tax-brackets/${row.id}/return`, { returnNotes: returnNotes.trim() }); toast.success('Tax rule returned to its original proposer.'); await load(); }
    catch (e) { toast.error(getError(e)); }
  };
  const verify = async () => {
    if (!verifyTarget || !verifyConfirmed) return;
    try { await api.post(`/tax-brackets/${verifyTarget.id}/verify`, { confirmed: true }); toast.success('Tax rule verified'); setVerifyTarget(null); setVerifyConfirmed(false); await load(); }
    catch (e) { toast.error(getError(e)); }
  };
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-semibold">Income tax rules</h2><p className="text-xs text-slate-500">Fiscal-year tax bands and effective dates. Add bands from the applicable official tax schedule; PayrollPro does not guess current Nepal tax rates. Every new or edited band remains unverified until a reviewer checks the source.</p></div>{canManageTax && <button className="btn-primary" onClick={() => { setShowForm((v) => !v); setEditingId(null); setForm(blank); }}>{showForm ? 'Cancel' : 'Add tax rule'}</button>}</div>
    {showForm && canManageTax && <form onSubmit={save} className="grid gap-3 rounded-lg bg-slate-50 p-4 sm:grid-cols-2"><div><label className="label">Rule label</label><input className="input" required value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })}/></div><div><label className="label">Fiscal year</label><p className="mb-1 text-xs text-slate-500">Use the company's fiscal year label (Nepal example: 2083/84). Do not copy a prior year's bands without checking the current Finance Act.</p><input className="input" required value={form.fiscalYear} onChange={(e) => setForm({ ...form, fiscalYear: e.target.value })} placeholder="e.g. 2083/84"/></div><div><label className="label">Lower bound (annual taxable income)</label><p className="mb-1 text-xs text-slate-500">Start of this annual taxable-income band in NPR. Bands must not overlap.</p><input type="number" min="0" className="input" required value={form.lowerBound} onChange={(e) => setForm({ ...form, lowerBound: e.target.value })}/></div><div><label className="label">Upper bound (blank = open-ended)</label><p className="mb-1 text-xs text-slate-500">End of the band. Leave blank only for the final open-ended band.</p><input type="number" min="0" className="input" value={form.upperBound} onChange={(e) => setForm({ ...form, upperBound: e.target.value })}/></div><div><label className="label">Rate (%)</label><p className="mb-1 text-xs text-slate-500">Enter the rate exactly as stated by the applicable official tax law. PayrollPro intentionally does not prefill unverified FY rates.</p><input type="number" min="0" max="100" step="0.0001" className="input" required value={form.rate} onChange={(e) => setForm({ ...form, rate: e.target.value })}/></div><div><label className="label">Fixed tax amount</label><input type="number" min="0" className="input" value={form.fixedTax} onChange={(e) => setForm({ ...form, fixedTax: e.target.value })}/></div><div><label className="label">Effective from</label><p className="mb-1 text-xs text-slate-500">Use the legal effective date, not simply the date you entered the rule.</p><input type="date" className="input" required value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })}/></div><div><label className="label">Effective to</label><input type="date" className="input" value={form.effectiveTo} onChange={(e) => setForm({ ...form, effectiveTo: e.target.value })}/></div><div><label className="label">Issuing authority</label><p className="mb-1 text-xs text-slate-500">For Nepal income tax, identify the applicable government authority and Finance Act / budget publication.</p><input className="input" required value={form.authority} onChange={(e) => setForm({ ...form, authority: e.target.value })}/></div><div><label className="label">Official source URL</label><p className="mb-1 text-xs text-slate-500">Link directly to the relevant official law, Finance Act, notice or tax schedule.</p><input type="url" className="input" required value={form.sourceUrl} onChange={(e) => setForm({ ...form, sourceUrl: e.target.value })}/></div><div className="sm:col-span-2 flex gap-2"><button className="btn-primary" disabled={saving}>{saving ? 'Saving…' : editingId ? 'Save draft changes' : 'Save draft'}</button><button type="button" className="btn-secondary" onClick={() => { setShowForm(false); setEditingId(null); setForm(blank); }}>Cancel</button></div></form>}
    <div className="overflow-x-auto rounded-lg border"><table className="w-full min-w-[900px] text-left text-sm"><thead className="bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-3 py-2">Label / FY</th><th className="px-3 py-2">Annual band</th><th className="px-3 py-2">Rate</th><th className="px-3 py-2">Fixed</th><th className="px-3 py-2">Effective</th><th className="px-3 py-2">Verification</th><th className="px-3 py-2">Review status</th><th className="px-3 py-2">Actions</th></tr></thead><tbody className="divide-y">{loading ? <tr><td colSpan={8} className="p-8 text-center text-slate-400">Loading tax rules…</td></tr> : rows.length === 0 ? <tr><td colSpan={8} className="p-8 text-center text-slate-400">No tax rules configured.</td></tr> : rows.map((row) => <tr key={row.id}><td className="px-3 py-3"><div className="font-medium">{row.label}</div><div className="text-xs text-slate-500">FY {row.fiscalYear || '—'}</div></td><td className="px-3 py-3">NPR {formatNepalNumber(row.lowerBound)} – {row.upperBound == null ? '∞' : `NPR ${formatNepalNumber(row.upperBound)}`}</td><td className="px-3 py-3">{Number(row.rate).toFixed(2)}%</td><td className="px-3 py-3">{formatNPR(row.fixedTax || 0)}</td><td className="px-3 py-3">{new Date(row.effectiveFrom).toLocaleDateString()} – {row.effectiveTo ? new Date(row.effectiveTo).toLocaleDateString() : 'Ongoing'}</td><td className="px-3 py-3"><span className="badge">{row.isVerified ? 'Verified' : 'Unverified'}</span></td><td className="px-3 py-3"><div>{row.reviewStatus || (row.isVerified ? 'VERIFIED' : 'DRAFT')}</div>{row.returnNotes && <div className="mt-1 max-w-xs text-xs text-amber-700">Reviewer correction note: {row.returnNotes}</div>}</td><td className="px-3 py-3"><div className="flex flex-wrap gap-2">{canManageTax && !row.isVerified && ['DRAFT', 'RETURNED'].includes(row.reviewStatus || 'DRAFT') && (!row.createdById || Number(row.createdById) === Number(user?.id)) && <button className="btn-secondary text-xs" onClick={() => beginEdit(row)}>Edit draft</button>}{canManageTax && !row.isVerified && ['DRAFT', 'RETURNED'].includes(row.reviewStatus || 'DRAFT') && (!row.createdById || Number(row.createdById) === Number(user?.id)) && <button className="btn-secondary text-xs" onClick={() => submitForReview(row)}>Submit for review</button>}{canReviewTax && row.reviewStatus === 'PENDING_REVIEW' && <><button className="btn-secondary text-xs" disabled={Number(row.createdById) === Number(user?.id) || Number(row.lastEditedById) === Number(user?.id)} title={Number(row.createdById) === Number(user?.id) || Number(row.lastEditedById) === Number(user?.id) ? 'A different user must review this rule' : 'Return to proposer'} onClick={() => returnForCorrection(row)}>Return for correction</button><button className="btn-secondary text-xs" disabled={!row.authority || !row.sourceUrl || !row.fiscalYear || Number(row.createdById) === Number(user?.id) || Number(row.lastEditedById) === Number(user?.id)} title={Number(row.createdById) === Number(user?.id) || Number(row.lastEditedById) === Number(user?.id) ? 'A different user must verify this rule' : 'Verify official source'} onClick={() => { setVerifyTarget(row); setVerifyConfirmed(false); }}>Verify source</button></>}{row.isVerified && <span className="text-xs text-slate-500">Immutable · add corrected version</span>}{row.sourceUrl && <a className="text-xs text-blue-700 underline" href={row.sourceUrl} target="_blank" rel="noreferrer">Source</a>}</div></td></tr>)}</tbody></table></div>
    {verifyTarget && canReviewTax && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"><div className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-xl"><h2 className="text-lg font-semibold">Verify official tax rule</h2><p className="text-sm text-slate-600">{verifyTarget.label} · FY {verifyTarget.fiscalYear}. Review the published source, fiscal year, thresholds, rates and effective dates.</p><a className="text-sm text-blue-700 underline" href={verifyTarget.sourceUrl} target="_blank" rel="noreferrer">Open official source</a><label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={verifyConfirmed} onChange={(e) => setVerifyConfirmed(e.target.checked)} className="mt-1"/>I have checked the official source and confirm the rule is accurate for this fiscal year and effective period.</label><div className="flex justify-end gap-2"><button className="btn-secondary" onClick={() => setVerifyTarget(null)}>Cancel</button><button className="btn-primary" disabled={!verifyConfirmed} onClick={verify}>Confirm verification</button></div></div></div>}
  </div>;
}
