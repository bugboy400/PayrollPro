import { formatNPR, formatNepalNumber } from '../../lib/format';
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';

const emptyBand = () => ({ lowerBound: '', upperBound: '', rate: '', fixedTax: '0' });
const blank = { label: 'Income tax schedule', fiscalYear: '', taxCategory: 'GENERAL', genderCriteria: 'ANY', maritalStatusCriteria: 'ANY', effectiveFrom: '', effectiveTo: '', authority: '', sourceUrl: '', bands: [emptyBand(), emptyBand()] };

export default function TaxBracketsPage() {
  const { hasPermission, user } = useAuth();
  const canManageTax = hasPermission('TAX_RULES_MANAGE');
  const canReviewTax = hasPermission('TAX_RULES_REVIEW');
  const [rows, setRows] = useState([]);
  const [fiscalYears, setFiscalYears] = useState([]);
  const [currentFiscalYear, setCurrentFiscalYear] = useState('');
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(blank);
  const [verifyTarget, setVerifyTarget] = useState(null);
  const [verifyConfirmed, setVerifyConfirmed] = useState(false);
  const [returnTarget, setReturnTarget] = useState(null);
  const [returnNotes, setReturnNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [showVersionHistory, setShowVersionHistory] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      const [tax, years] = await Promise.all([api.get('/tax-brackets'), api.get('/tax-fiscal-years')]);
      setRows(Array.isArray(tax.data) ? tax.data : []);
      setFiscalYears(years.data?.years || []);
      setCurrentFiscalYear(years.data?.current || '');
    } catch (e) { toast.error(getError(e)); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);
  const schedules = Object.values(rows.reduce((groups, row) => {
    const key = [row.fiscalYear, row.taxCategory || 'GENERAL', row.genderCriteria || 'ANY', row.maritalStatusCriteria || 'ANY', row.scheduleVersion || 1].join('|');
    if (!groups[key]) groups[key] = { key, fiscalYear: row.fiscalYear, taxCategory: row.taxCategory || 'GENERAL', genderCriteria: row.genderCriteria || 'ANY', maritalStatusCriteria: row.maritalStatusCriteria || 'ANY', scheduleVersion: row.scheduleVersion || 1, bands: [], createdById: row.createdById, lastEditedById: row.lastEditedById, reviewStatus: row.reviewStatus || (row.isVerified ? 'VERIFIED' : 'DRAFT'), isVerified: true, isActive: true, authority: row.authority, sourceUrl: row.sourceUrl, effectiveFrom: row.effectiveFrom, effectiveTo: row.effectiveTo, returnNotes: row.returnNotes, id: row.id };
    groups[key].bands.push(row);
    groups[key].isVerified = groups[key].isVerified && Boolean(row.isVerified);
    groups[key].isActive = groups[key].isActive && Boolean(row.isActive);
    if (row.reviewStatus === 'PENDING_REVIEW') groups[key].reviewStatus = 'PENDING_REVIEW';
    if (row.reviewStatus === 'RETURNED') groups[key].reviewStatus = 'RETURNED';
    if (row.returnNotes) groups[key].returnNotes = row.returnNotes;
    return groups;
  }, {})).map((group) => ({ ...group, bands: group.bands.sort((a,b) => Number(a.lowerBound)-Number(b.lowerBound)) })).sort((a,b) => String(b.fiscalYear).localeCompare(String(a.fiscalYear)) || b.scheduleVersion-a.scheduleVersion);
  const visibleSchedules = showVersionHistory ? schedules : schedules.filter((schedule) => schedule.isActive || !schedule.isVerified);
  const setBand = (index, field, value) => setForm((current) => ({ ...current, bands: current.bands.map((band, i) => i === index ? { ...band, [field]: value } : band) }));
  const beginNew = () => { setEditingId(null); setForm({ ...blank, fiscalYear: currentFiscalYear, effectiveFrom: new Date().toISOString().slice(0,10) }); setShowForm(true); };
  const beginEdit = (schedule) => {
    setEditingId(schedule.id);
    setForm({ label: 'Income tax schedule', fiscalYear: schedule.fiscalYear, taxCategory: schedule.taxCategory, genderCriteria: schedule.genderCriteria, maritalStatusCriteria: schedule.maritalStatusCriteria, effectiveFrom: new Date(schedule.effectiveFrom).toISOString().slice(0,10), effectiveTo: schedule.effectiveTo ? new Date(schedule.effectiveTo).toISOString().slice(0,10) : '', authority: schedule.authority || '', sourceUrl: schedule.sourceUrl || '', bands: schedule.bands.map((band) => ({ lowerBound: String(band.lowerBound), upperBound: band.upperBound == null ? '' : String(band.upperBound), rate: String(band.rate), fixedTax: String(band.fixedTax || 0) })) });
    setShowForm(true);
  };
  const beginNewVersion = (schedule) => {
    setEditingId(null);
    setForm({ label: 'Corrected income tax schedule', fiscalYear: schedule.fiscalYear, taxCategory: schedule.taxCategory, genderCriteria: schedule.genderCriteria, maritalStatusCriteria: schedule.maritalStatusCriteria, effectiveFrom: new Date(schedule.effectiveFrom).toISOString().slice(0,10), effectiveTo: schedule.effectiveTo ? new Date(schedule.effectiveTo).toISOString().slice(0,10) : '', authority: schedule.authority || '', sourceUrl: schedule.sourceUrl || '', bands: schedule.bands.map((band) => ({ lowerBound: String(band.lowerBound), upperBound: band.upperBound == null ? '' : String(band.upperBound), rate: String(band.rate), fixedTax: String(band.fixedTax || 0) })) });
    setShowForm(true);
  };
  const save = async (event) => {
    event.preventDefault(); setSaving(true);
    try {
      const payload = { ...form, bands: form.bands.map((band) => ({ ...band, lowerBound: Number(band.lowerBound), upperBound: band.upperBound === '' ? null : Number(band.upperBound), rate: Number(band.rate), fixedTax: Number(band.fixedTax || 0) })) };
      if (editingId) await api.patch(`/tax-schedules/${editingId}`, payload); else await api.post('/tax-schedules', payload);
      toast.success(editingId ? 'Returned tax schedule updated as a draft' : 'Complete tax schedule saved as a draft');
      setForm(blank); setEditingId(null); setShowForm(false); await load();
    } catch (e) { toast.error(getError(e)); } finally { setSaving(false); }
  };
  const submit = async (schedule) => { try { await api.post(`/tax-schedules/${schedule.id}/submit`); toast.success('Complete tax schedule submitted for independent review'); await load(); } catch (e) { toast.error(getError(e)); } };
  const returnForCorrection = (schedule) => { setReturnTarget(schedule); setReturnNotes(''); };
  const submitReturn = async () => {
    if (!returnTarget || returnNotes.trim().length < 5) { toast.error('Provide correction comments of at least five characters.'); return; }
    try { await api.post(`/tax-schedules/${returnTarget.id}/return`, { returnNotes: returnNotes.trim() }); toast.success('Entire schedule returned to its proposer with comments'); setReturnTarget(null); setReturnNotes(''); await load(); } catch (e) { toast.error(getError(e)); }
  };
  const verify = async () => {
    if (!verifyTarget || !verifyConfirmed) return;
    try { await api.post(`/tax-schedules/${verifyTarget.id}/verify`, { confirmed: true }); toast.success('All bands in the schedule were verified and activated together'); setVerifyTarget(null); setVerifyConfirmed(false); await load(); } catch (e) { toast.error(getError(e)); }
  };
  const requestRetirement = async (schedule) => {
    const reason = window.prompt(`Explain why FY ${schedule.fiscalYear} ${schedule.taxCategory} schedule v${schedule.scheduleVersion} should be retired. This requires independent approval:`) || '';
    if (reason.trim().length < 8) { if (reason.trim()) toast.error('Provide at least eight characters explaining the retirement.'); return; }
    try { await api.post('/configuration-changes', { entityType: 'TAX_SCHEDULE', entityId: schedule.id, action: 'RETIRE', reason: reason.trim() }); toast.success('Tax schedule retirement submitted for independent approval'); await load(); }
    catch (error) { toast.error(getError(error)); }
  };
  const deleteSchedule = async (schedule) => {
    if (!window.confirm(`Delete the entire unverified FY ${schedule.fiscalYear} ${schedule.taxCategory} schedule v${schedule.scheduleVersion}?`)) return;
    try { await api.delete(`/tax-schedules/${schedule.id}`); toast.success('Unverified schedule deleted'); await load(); } catch (e) { toast.error(getError(e)); }
  };
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-semibold">Income tax schedules</h2><p className="text-xs text-slate-500">Configure a complete progressive annual tax schedule in one submission. Fiscal years come from the organization's fiscal-year settings; each schedule is independently reviewed as a whole.</p></div>{canManageTax && <button className="btn-primary" onClick={() => showForm ? (setShowForm(false), setEditingId(null), setForm(blank)) : beginNew()}>{showForm ? 'Cancel' : 'Add tax schedule'}</button>}</div>
    {showForm && canManageTax && <form onSubmit={save} className="space-y-4 rounded-lg bg-slate-50 p-4">
      <div className="grid gap-3 sm:grid-cols-2"><div><label className="label">Fiscal year (organization)</label><select className="input" required disabled={Boolean(editingId)} value={form.fiscalYear} onChange={(e) => setForm({ ...form, fiscalYear: e.target.value })}><option value="">Select organization fiscal year</option>{fiscalYears.map((fy) => <option key={fy.value} value={fy.value}>{fy.value}</option>)}</select></div>
      <div><label className="label">Schedule category</label><input className="input" required disabled={Boolean(editingId)} maxLength={40} value={form.taxCategory} onChange={(e) => setForm({ ...form, taxCategory: e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '') })} placeholder="GENERAL"/><p className="mt-1 text-xs text-slate-500">Use a category defined by the applicable tax law.</p></div>
      <div><label className="label">Gender eligibility</label><select className="input" disabled={Boolean(editingId)} value={form.genderCriteria} onChange={(e) => setForm({ ...form, genderCriteria: e.target.value })}><option value="ANY">Any gender</option><option value="FEMALE">Female</option><option value="MALE">Male</option><option value="OTHER">Other</option></select></div>
      <div><label className="label">Marital-status eligibility</label><select className="input" disabled={Boolean(editingId)} value={form.maritalStatusCriteria} onChange={(e) => setForm({ ...form, maritalStatusCriteria: e.target.value })}><option value="ANY">Any marital status</option><option value="SINGLE">Single</option><option value="MARRIED">Married</option><option value="OTHER">Other (divorced / widowed / other)</option></select><p className="mt-1 text-xs text-slate-500">Use criteria only when the applicable law provides different tax treatment.</p></div>
      <div><label className="label">Effective from</label><input type="date" className="input" required value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })}/></div><div><label className="label">Effective to</label><input type="date" className="input" value={form.effectiveTo} onChange={(e) => setForm({ ...form, effectiveTo: e.target.value })}/></div>
      <div><label className="label">Issuing authority</label><input className="input" required value={form.authority} onChange={(e) => setForm({ ...form, authority: e.target.value })}/></div><div><label className="label">Official source URL</label><input type="url" className="input" required value={form.sourceUrl} onChange={(e) => setForm({ ...form, sourceUrl: e.target.value })}/></div></div>
      <div className="space-y-2"><div className="flex flex-wrap items-center justify-between gap-2"><div><h3 className="font-semibold">Progressive annual income bands</h3><p className="text-xs text-slate-500">Enter the complete schedule from NPR 0.00 through one final open-ended band. Rates apply only to income inside each band.</p></div><button type="button" className="btn-secondary text-xs" onClick={() => setForm((current) => ({ ...current, bands: [...current.bands, emptyBand()] }))}>Add income band</button></div>
      <div className="space-y-2">{form.bands.map((band, index) => <div key={index} className="grid items-end gap-2 rounded-lg border bg-white p-3 sm:grid-cols-5"><div><label className="label">Band {index+1} · lower (NPR)</label><input type="number" min="0" step="0.01" required className="input" value={band.lowerBound} onChange={(e) => setBand(index,'lowerBound',e.target.value)}/></div><div><label className="label">Upper (blank = ∞)</label><input type="number" min="0" step="0.01" className="input" value={band.upperBound} onChange={(e) => setBand(index,'upperBound',e.target.value)}/></div><div><label className="label">Rate (%)</label><input type="number" min="0" max="100" step="0.0001" required className="input" value={band.rate} onChange={(e) => setBand(index,'rate',e.target.value)}/></div><div><label className="label">Fixed tax (NPR)</label><input type="number" min="0" step="0.01" className="input" value={band.fixedTax} onChange={(e) => setBand(index,'fixedTax',e.target.value)}/></div><div><button type="button" className="btn-secondary w-full text-xs text-rose-700" disabled={form.bands.length <= 2} onClick={() => setForm((current) => ({ ...current, bands: current.bands.filter((_, i) => i !== index) }))}>Remove band</button></div></div>)}</div></div>
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => { setShowForm(false); setEditingId(null); setForm(blank); }}>Cancel</button><button className="btn-primary" disabled={saving || !fiscalYears.some((fy) => fy.value === form.fiscalYear)}>{saving ? 'Saving…' : editingId ? 'Update complete schedule' : 'Save complete schedule as draft'}</button></div>
    </form>}
    <div className="flex justify-end"><button type="button" className="btn-secondary text-xs" onClick={() => setShowVersionHistory((value) => !value)}>{showVersionHistory ? 'Hide version history' : 'Show version history'}</button></div>
    <div className="space-y-3">{loading ? <div className="rounded-lg border p-8 text-center text-slate-400">Loading tax schedules…</div> : visibleSchedules.length === 0 ? <div className="rounded-lg border p-8 text-center text-slate-400">No tax schedules configured.</div> : visibleSchedules.map((schedule) => <section key={schedule.key} className="overflow-hidden rounded-lg border"><div className="flex flex-wrap items-start justify-between gap-3 border-b bg-slate-50 p-3"><div><div className="font-semibold">FY {schedule.fiscalYear} · {schedule.taxCategory} · v{schedule.scheduleVersion}</div><div className="text-xs text-slate-500">Gender: {schedule.genderCriteria} · Marital status: {schedule.maritalStatusCriteria} · {schedule.bands.length} band(s)</div><div className="mt-1 text-xs">{schedule.isVerified && !schedule.isActive && schedule.reviewStatus !== 'RETIRED' ? 'SUPERSEDED' : schedule.reviewStatus}{schedule.isVerified ? ' · Verified' : ''}{schedule.returnNotes && <span className="ml-2 text-rose-700">Reviewer: {schedule.returnNotes}</span>}</div></div><div className="flex flex-wrap gap-1">{canManageTax && !schedule.isVerified && ['DRAFT','RETURNED'].includes(schedule.reviewStatus) && Number(schedule.createdById) === Number(user?.id) && <><button className="btn-secondary text-xs" onClick={() => beginEdit(schedule)}>Edit schedule</button><button className="btn-secondary text-xs" onClick={() => submit(schedule)}>Submit complete schedule</button><button className="btn-secondary text-xs text-rose-700" onClick={() => deleteSchedule(schedule)}>Delete schedule</button></>}{canManageTax && schedule.isVerified && <button className="btn-secondary text-xs" onClick={() => beginNewVersion(schedule)}>Create corrected version</button>}{canManageTax && schedule.isVerified && schedule.isActive && <button className="btn-secondary text-xs text-rose-700" onClick={() => requestRetirement(schedule)}>Request retirement</button>}{canReviewTax && schedule.reviewStatus === 'PENDING_REVIEW' && <><button className="btn-secondary text-xs" disabled={Number(schedule.createdById) === Number(user?.id) || Number(schedule.lastEditedById) === Number(user?.id)} onClick={() => returnForCorrection(schedule)}>Return for correction</button><button className="btn-primary text-xs" disabled={Number(schedule.createdById) === Number(user?.id) || Number(schedule.lastEditedById) === Number(user?.id)} onClick={() => { setVerifyTarget(schedule); setVerifyConfirmed(false); }}>Verify entire schedule</button></>}</div></div><div className="overflow-x-auto"><table className="w-full min-w-[620px] text-left text-sm"><thead className="text-xs uppercase text-slate-500"><tr><th className="px-3 py-2">Annual taxable income</th><th className="px-3 py-2">Rate</th><th className="px-3 py-2">Fixed tax</th><th className="px-3 py-2">Effective</th><th className="px-3 py-2">Verification</th></tr></thead><tbody className="divide-y">{schedule.bands.map((band) => <tr key={band.id}><td className="px-3 py-2">NPR {formatNepalNumber(band.lowerBound)} – {band.upperBound == null ? '∞' : `NPR ${formatNepalNumber(band.upperBound)}`}</td><td className="px-3 py-2">{Number(band.rate).toFixed(2)}%</td><td className="px-3 py-2">{formatNPR(band.fixedTax || 0)}</td><td className="px-3 py-2">{new Date(band.effectiveFrom).toLocaleDateString()} – {band.effectiveTo ? new Date(band.effectiveTo).toLocaleDateString() : 'Ongoing'}</td><td className="px-3 py-2">{band.isVerified ? 'Verified' : 'Unverified'}</td></tr>)}</tbody></table></div>{schedule.sourceUrl && <div className="border-t px-3 py-2 text-xs"><a className="text-blue-700 underline" href={schedule.sourceUrl} target="_blank" rel="noreferrer">Open official source</a></div>}</section>)}</div>
    {returnTarget && canReviewTax && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"><div className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-xl"><h2 className="text-lg font-semibold">Return tax schedule for correction</h2><p className="text-sm text-slate-600">FY {returnTarget.fiscalYear} · {returnTarget.taxCategory} · v{returnTarget.scheduleVersion}. Explain exactly which bands or eligibility details must be corrected. The entire schedule will leave the review queue.</p><textarea className="input min-h-28 w-full" required minLength={5} value={returnNotes} onChange={(e) => setReturnNotes(e.target.value)} placeholder="Describe the required correction…"/><div className="flex justify-end gap-2"><button className="btn-secondary" onClick={() => setReturnTarget(null)}>Cancel</button><button className="btn-primary" disabled={returnNotes.trim().length < 5} onClick={submitReturn}>Return to proposer</button></div></div></div>}
    {verifyTarget && canReviewTax && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"><div className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-xl"><h2 className="text-lg font-semibold">Verify complete tax schedule</h2><p className="text-sm text-slate-600">FY {verifyTarget.fiscalYear} · {verifyTarget.taxCategory} · v{verifyTarget.scheduleVersion}. Confirm all income bands, eligibility criteria, effective dates and the official source.</p><a className="text-sm text-blue-700 underline" href={verifyTarget.sourceUrl} target="_blank" rel="noreferrer">Open official source</a><label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={verifyConfirmed} onChange={(e) => setVerifyConfirmed(e.target.checked)} className="mt-1"/>I have checked the official source and confirm the entire progressive schedule is accurate for this fiscal year and eligibility group.</label><div className="flex justify-end gap-2"><button className="btn-secondary" onClick={() => setVerifyTarget(null)}>Cancel</button><button className="btn-primary" disabled={!verifyConfirmed} onClick={verify}>Verify and activate all bands</button></div></div></div>}
  </div>;
}
