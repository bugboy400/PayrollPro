import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Save, UserRound } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import api, { getError } from '../../api/client';
import { isValidNepalPan } from '../../lib/format';

export default function ProfilePage() {
  const { user, loadMe } = useAuth();
  const employee = user?.employee;
  const [profile, setProfile] = useState({ firstName: '', middleName: '', lastName: '', phone: '', address: '', gender: '', maritalStatus: '', dateOfBirth: '' });
  const [saving, setSaving] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [employeeCode, setEmployeeCode] = useState('');
  const [linkReason, setLinkReason] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkRequests, setLinkRequests] = useState([]);
  const [profileRequests, setProfileRequests] = useState([]);
  const [taxProfile, setTaxProfile] = useState(null);
  const [taxForm, setTaxForm] = useState({ panNumber: '', taxYear: '2083/84', taxCategory: 'GENERAL', previousTaxableIncome: '0', previousTaxWithheld: '0', declarationNotes: '' });
  const [taxCategories, setTaxCategories] = useState([{ code: 'GENERAL', label: 'General' }]);
  const [taxSaving, setTaxSaving] = useState(false);

  useEffect(() => {
    if (employee) setProfile({ firstName: employee.firstName || '', middleName: employee.middleName || '', lastName: employee.lastName || '', phone: employee.phone || '', address: employee.address || '', gender: employee.gender || '', maritalStatus: employee.maritalStatus || '', dateOfBirth: employee.dateOfBirth ? new Date(employee.dateOfBirth).toISOString().slice(0, 10) : '' });
  }, [employee]);
  useEffect(() => { if (employee) api.get('/profile-change-requests/me').then(({ data }) => setProfileRequests(data || [])).catch(() => {}); if (!employee) api.get('/account-link-requests/me').then(({ data }) => setLinkRequests(data || [])).catch(() => {}); else api.get(`/employees/${employee.id}/tax-profile`).then(({ data }) => { setTaxProfile(data); if (data) setTaxForm({ panNumber: data.panNumber || '', taxYear: data.taxYear || '2083/84', taxCategory: data.taxCategory || 'GENERAL', previousTaxableIncome: String(data.previousTaxableIncome || 0), previousTaxWithheld: String(data.previousTaxWithheld || 0), declarationNotes: data.declarationNotes || '' }); }).catch(() => {}); }, [employee]);

  useEffect(() => { if (taxForm.taxYear) api.get('/tax-categories', { params: { taxYear: taxForm.taxYear } }).then(({ data }) => { const categories = Array.isArray(data) && data.length ? data : [{ code: 'GENERAL', label: 'General' }]; setTaxCategories(categories); setTaxForm((current) => categories.some((item) => item.code === current.taxCategory) ? current : { ...current, taxCategory: categories[0].code }); }).catch(() => setTaxCategories([{ code: 'GENERAL', label: 'General' }])); }, [taxForm.taxYear]);

  const setField = (key, value) => setProfile((old) => ({ ...old, [key]: value }));
  const saveProfile = async (e) => {
    e.preventDefault(); if (!employee?.id) return;
    setSaving(true);
    try { const { data } = await api.post('/profile-change-requests', profile); setProfileRequests((old) => [data, ...old]); toast.success('Profile-change request submitted for HR/Admin review'); }
    catch (err) { toast.error(getError(err)); }
    finally { setSaving(false); }
  };
  const uploadPhoto = async (file) => {
    if (!file || !employee?.id) return;
    const form = new FormData(); form.append('photo', file); setPhotoBusy(true);
    try { await api.post(`/employees/${employee.id}/photo`, form, { headers: { 'Content-Type': 'multipart/form-data' } }); await loadMe(); toast.success('Profile photo updated'); }
    catch (err) { toast.error(getError(err)); }
    finally { setPhotoBusy(false); }
  };
  const changePassword = async (e) => {
    e.preventDefault();
    if (next !== confirm) { toast.error('New passwords do not match'); return; }
    setPasswordBusy(true);
    try { await api.post('/auth/change-password', { currentPassword: current, newPassword: next }); toast.success('Password changed'); setCurrent(''); setNext(''); setConfirm(''); await loadMe(); }
    catch (err) { toast.error(getError(err)); }
    finally { setPasswordBusy(false); }
  };
  const saveTaxProfile = async (e) => {
    e.preventDefault(); if (!employee?.id) return;
    if (taxForm.panNumber && !isValidNepalPan(taxForm.panNumber)) { toast.error('Nepal PAN must contain exactly 9 digits.'); return; }
    if (Number(taxForm.previousTaxableIncome || 0) < 0 || Number(taxForm.previousTaxWithheld || 0) < 0) { toast.error('Prior income and tax withheld cannot be negative.'); return; }
    if (Number(taxForm.previousTaxWithheld || 0) > Number(taxForm.previousTaxableIncome || 0)) { toast.error('Tax withheld cannot exceed prior taxable income.'); return; }
    setTaxSaving(true);
    try { const { data } = await api.put(`/employees/${employee.id}/tax-profile`, { ...taxForm, previousTaxableIncome: Number(taxForm.previousTaxableIncome || 0), previousTaxWithheld: Number(taxForm.previousTaxWithheld || 0) }); setTaxProfile(data); toast.success('Tax details submitted for HR/Admin verification'); }
    catch (err) { toast.error(getError(err)); }
    finally { setTaxSaving(false); }
  };

  const submitLinkRequest = async (e) => {
    e.preventDefault(); setLinkBusy(true);
    try { await api.post('/account-link-requests', { employeeCode, reason: linkReason }); toast.success('Account-link request submitted for Admin review'); setEmployeeCode(''); setLinkReason(''); const { data } = await api.get('/account-link-requests/me'); setLinkRequests(data || []); }
    catch (err) { toast.error(getError(err)); }
    finally { setLinkBusy(false); }
  };

  const name = employee ? `${employee.firstName} ${employee.lastName}` : user?.email;
  const photoUrl = employee?.profilePhotoUrl ? (employee.profilePhotoUrl.startsWith('http') ? employee.profilePhotoUrl : `${String(api.defaults.baseURL || '/api').replace(/\/api\/?$/, '')}${employee.profilePhotoUrl}`) : null;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div><h1 className="text-2xl font-bold">Personal details</h1><p className="text-sm text-slate-500">Your employee profile, account and security information.</p></div>

      <section className="card flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-full bg-slate-100 text-slate-500">{photoUrl ? <img src={photoUrl} alt="Profile" className="h-full w-full object-cover" /> : <UserRound className="h-8 w-8" />}</div>
        <div className="min-w-0 flex-1"><h2 className="font-semibold">{name}</h2><p className="text-sm text-slate-500">{user?.email} · {user?.role?.replaceAll('_', ' ')}</p>{employee?.employeeCode && <p className="mt-1 text-xs text-slate-500">Employee code: <span className="font-mono">{employee.employeeCode}</span></p>}</div>
        {employee && <label className="btn-secondary inline-flex cursor-pointer items-center gap-2"><Camera className="h-4 w-4" />{photoBusy ? 'Uploading…' : 'Change photo'}<input type="file" accept="image/jpeg,image/png,image/webp" className="hidden" disabled={photoBusy} onChange={(e) => uploadPhoto(e.target.files?.[0])} /></label>}
      </section>

      {employee ? <form onSubmit={saveProfile} className="card space-y-4">
        <div><h2 className="font-semibold">Personal information</h2><p className="text-xs text-slate-500">Changes are submitted as requests. HR/Admin must review and approve them before your employee record is updated.</p></div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div><label className="label">First name</label><input className="input" value={profile.firstName} onChange={(e) => setField('firstName', e.target.value)} required /></div>
          <div><label className="label">Middle name</label><input className="input" value={profile.middleName} onChange={(e) => setField('middleName', e.target.value)} /></div>
          <div><label className="label">Last name</label><input className="input" value={profile.lastName} onChange={(e) => setField('lastName', e.target.value)} required /></div>
          <div><label className="label">Phone</label><input className="input" value={profile.phone} onChange={(e) => setField('phone', e.target.value)} /></div>
          <div><label className="label">Date of birth</label><input type="date" className="input" value={profile.dateOfBirth} onChange={(e) => setField('dateOfBirth', e.target.value)} /></div>
          <div><label className="label">Gender</label><select className="input" value={profile.gender} onChange={(e) => setField('gender', e.target.value)}><option value="">Not specified</option><option value="Female">Female</option><option value="Male">Male</option><option value="Other">Other</option><option value="Prefer not to say">Prefer not to say</option></select></div>
          <div><label className="label">Marital status</label><select className="input" value={profile.maritalStatus} onChange={(e) => setField('maritalStatus', e.target.value)}><option value="">Not specified</option><option value="Single">Single</option><option value="Married">Married</option><option value="Divorced">Divorced</option><option value="Widowed">Widowed</option><option value="Other">Other</option></select></div>
          <div className="sm:col-span-2"><label className="label">Address</label><input className="input" value={profile.address} onChange={(e) => setField('address', e.target.value)} /></div>
        </div>
        <div className="flex justify-end"><button className="btn-primary inline-flex items-center gap-2" disabled={saving}><Save className="h-4 w-4" />{saving ? 'Submitting…' : 'Submit change request'}</button></div>
      </form> : <section className="card space-y-3"><h2 className="font-semibold">Employee profile not linked</h2><p className="text-sm text-slate-500">If you are an employee of this company, request a secure link to your existing employee record. An Admin must verify and approve the request. Do not create another account.</p><form onSubmit={submitLinkRequest} className="space-y-3"><div><label className="label">Employee code</label><input className="input" value={employeeCode} onChange={(e) => setEmployeeCode(e.target.value.toUpperCase())} placeholder="e.g. IT-002-SD" required /></div><div><label className="label">Additional information (optional)</label><textarea className="input" rows={2} value={linkReason} onChange={(e) => setLinkReason(e.target.value)} placeholder="Department or other details that help Admin verify your record" /></div><button className="btn-primary" disabled={linkBusy}>{linkBusy ? 'Submitting…' : 'Request employee account link'}</button></form>{linkRequests.length > 0 && <div className="border-t pt-3"><h3 className="text-sm font-semibold">Your previous requests</h3><div className="mt-2 space-y-2">{linkRequests.map((r) => <div key={r.id} className="flex items-center justify-between rounded-lg bg-slate-50 p-3 text-sm"><span>{r.employeeCode}</span><span className="badge">{r.status}</span></div>)}</div></div>}</section>}

      {employee && profileRequests.length > 0 && <section className="card space-y-2"><h2 className="font-semibold">Profile-change request history</h2><div className="space-y-2">{profileRequests.map((r) => <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm"><span>{Object.keys(r.changes || {}).join(', ')}</span><span className="badge">{r.status}</span><span className="text-xs text-slate-500">{new Date(r.createdAt).toLocaleString()}</span>{r.reviewReason && <p className="w-full text-xs text-slate-500">Review note: {r.reviewReason}</p>}</div>)}</div></section>}

      {employee && <form onSubmit={saveTaxProfile} className="card space-y-4"><div className="flex flex-wrap items-start justify-between gap-2"><div><h2 className="font-semibold">Tax details</h2><p className="text-xs text-slate-500">Your PAN and prior-employer income declaration are private. Prior income and tax withheld are used in annual tax projections only after HR/Admin verification.</p></div>{taxProfile && <span className="badge">{taxProfile.status}</span>}</div><div className="grid gap-3 sm:grid-cols-2"><div><label className="label">PAN number</label><input className="input" inputMode="numeric" maxLength={9} value={taxForm.panNumber} onChange={(e) => setTaxForm({ ...taxForm, panNumber: e.target.value })} /></div><p className="text-xs text-slate-500 sm:col-span-2">Enter your PAN exactly as registered with IRD. Your PAN is visible only to you and authorized tax reviewers.</p><div><label className="label">Tax year</label><input className="input" required value={taxForm.taxYear} onChange={(e) => setTaxForm({ ...taxForm, taxYear: e.target.value })} placeholder="e.g. 2083/84" /></div><div><label className="label">Tax schedule category</label><select className="input" value={taxForm.taxCategory} onChange={(e) => setTaxForm({ ...taxForm, taxCategory: e.target.value })}>{taxCategories.map((category) => <option key={category.code} value={category.code}>{category.label}</option>)}</select><p className="mt-1 text-xs text-slate-500">Choose a category available in an approved schedule for this fiscal year. HR/Admin verifies your declaration.</p></div><div><label className="label">Previous employer taxable income this fiscal year (NPR)</label><input type="number" min="0" step="0.01" className="input" value={taxForm.previousTaxableIncome} onChange={(e) => setTaxForm({ ...taxForm, previousTaxableIncome: e.target.value })} /></div><div><label className="label">Tax withheld by previous employer this fiscal year (NPR)</label><input type="number" min="0" step="0.01" className="input" value={taxForm.previousTaxWithheld} onChange={(e) => setTaxForm({ ...taxForm, previousTaxWithheld: e.target.value })} /></div><div className="sm:col-span-2"><label className="label">Declaration note / tax certificate reference (optional)</label><textarea className="input" rows={2} value={taxForm.declarationNotes} onChange={(e) => setTaxForm({ ...taxForm, declarationNotes: e.target.value })} /><p className="mt-1 text-xs text-slate-500">Enter prior-employer amounts only if you changed employers during this fiscal year. Otherwise leave both at 0. Keep tax certificates available for HR/Admin verification; never enter bank or login details here.</p></div></div>{taxProfile?.reviewReason && <p className="text-xs text-rose-700">Review note: {taxProfile.reviewReason}</p>}<div className="flex justify-end"><button className="btn-primary" disabled={taxSaving}>{taxSaving ? 'Submitting…' : 'Submit tax details for verification'}</button></div></form>}

      <section className="card space-y-2"><h2 className="font-semibold">Login account</h2><dl className="grid grid-cols-2 gap-2 text-sm"><dt className="text-slate-500">Email</dt><dd>{user?.email}</dd><dt className="text-slate-500">Role</dt><dd>{user?.role?.replaceAll('_', ' ')}</dd><dt className="text-slate-500">Account status</dt><dd>{user?.isActive ? 'Active' : 'Inactive'}</dd></dl></section>

      <form onSubmit={changePassword} className="card space-y-4"><h2 className="font-semibold">Change password</h2><div><label className="label">Current password</label><input type="password" className="input" value={current} onChange={(e) => setCurrent(e.target.value)} required /></div><div><label className="label">New password</label><input type="password" className="input" value={next} onChange={(e) => setNext(e.target.value)} required minLength={8} /></div><div><label className="label">Confirm new password</label><input type="password" className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} required minLength={8} /></div><button type="submit" disabled={passwordBusy} className="btn-primary">{passwordBusy ? 'Updating…' : 'Update password'}</button></form>
    </div>
  );
}
