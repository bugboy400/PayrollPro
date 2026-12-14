import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';

const defaults = { theme: 'system', accentColor: '#2563eb', fontScale: 'normal', inAppNotifications: true, emailNotifications: false };

function applyAppearance(settings) {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.style.setProperty('--brand-accent', settings.accentColor || defaults.accentColor);
  document.documentElement.dataset.fontScale = settings.fontScale || 'normal';
}

export default function SettingsPage() {
  const { user } = useAuth();
  const [prefs, setPrefs] = useState(defaults);
  const [security, setSecurity] = useState(null);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    Promise.all([
      api.get('/settings').catch(() => ({ data: defaults })),
      api.get('/settings/security').catch(() => ({ data: null })),
      api.get('/security/history').catch(() => ({ data: [] })),
    ]).then(([s, sec, h]) => {
      const value = { ...defaults, ...(s.data || {}) };
      setPrefs(value);
      applyAppearance(value);
      setSecurity(sec.data);
      setHistory(Array.isArray(h.data) ? h.data : []);
    }).finally(() => setLoading(false));
  }, []);

  const save = async (patch) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    applyAppearance(next);
    setSaving(true);
    try {
      const { data } = await api.patch('/settings', patch);
      const saved = { ...defaults, ...data };
      setPrefs(saved);
      applyAppearance(saved);
      toast.success('Preferences saved');
    } catch (err) {
      toast.error(getError(err));
      const { data } = await api.get('/settings').catch(() => ({ data: defaults }));
      const restored = { ...defaults, ...(data || {}) };
      setPrefs(restored);
      applyAppearance(restored);
    } finally { setSaving(false); }
  };

  if (loading) return <div className="flex h-64 items-center justify-center"><div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-200 border-t-brand-600" /></div>;

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div><h1 className="text-2xl font-bold text-slate-900 dark:text-white">Settings</h1><p className="text-sm text-slate-500">Personal appearance, notifications and security preferences</p></div>
      <section className="card space-y-4">
        <div><h2 className="font-semibold">Appearance</h2><p className="text-sm text-slate-500">These preferences apply across your PayrollPro workspace.</p></div>
        <div><label className="label">Theme</label><select className="input" value={prefs.theme} disabled={saving} onChange={(e) => save({ theme: e.target.value })}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div><label className="label">Accent color</label><div className="flex items-center gap-3"><input aria-label="Accent color" type="color" className="h-10 w-14 cursor-pointer rounded border border-slate-300" value={prefs.accentColor} disabled={saving} onChange={(e) => setPrefs({ ...prefs, accentColor: e.target.value })} /><span className="text-sm text-slate-500">{prefs.accentColor}</span><button className="btn-secondary" type="button" disabled={saving} onClick={() => save({ accentColor: prefs.accentColor })}>Apply</button></div></div>
          <div><label className="label">Font size</label><select className="input" value={prefs.fontScale} disabled={saving} onChange={(e) => save({ fontScale: e.target.value })}><option value="small">Small</option><option value="normal">Normal</option><option value="large">Large</option></select></div>
        </div>
      </section>
      <section className="card space-y-3">
        <h2 className="font-semibold">Notifications</h2>
        <label className="flex items-center justify-between gap-4 text-sm"><span><strong className="block">In-app notifications</strong><span className="text-slate-500">Show alerts and updates inside PayrollPro.</span></span><input type="checkbox" checked={prefs.inAppNotifications} disabled={saving} onChange={(e) => save({ inAppNotifications: e.target.checked })} /></label>
        <label className="flex items-center justify-between gap-4 text-sm"><span><strong className="block">Email notifications</strong><span className="text-slate-500">Email alerts are queued and retried automatically when company SMTP is configured.</span></span><input type="checkbox" checked={prefs.emailNotifications} disabled={saving} onChange={(e) => save({ emailNotifications: e.target.checked })} /></label>
      </section>
      <section className="card space-y-2">
        <h2 className="font-semibold">Security</h2>
        <dl className="grid grid-cols-2 gap-2 text-sm"><dt className="text-slate-500">Account status</dt><dd>{security?.accountStatus === false ? 'Inactive' : 'Active'}</dd><dt className="text-slate-500">Password change</dt><dd>{security?.passwordChange ? 'Available' : '—'}</dd><dt className="text-slate-500">Password reset</dt><dd>{security?.passwordReset ? 'Available' : '—'}</dd></dl>
        <p className="text-sm text-slate-500">Change your password from Personal details. Signed in as {user?.email}.</p>
      </section>
      <section className="card"><h2 className="font-semibold">Recent security events</h2>{history.length === 0 ? <p className="mt-2 text-sm text-slate-400">No events</p> : <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">{history.slice(0, 15).map((e) => <li key={e.id} className="flex justify-between py-2 text-sm"><span>{e.action}</span><span className="text-xs text-slate-400">{e.createdAt ? new Date(e.createdAt).toLocaleString() : ''}</span></li>)}</ul>}</section>
    </div>
  );
}
