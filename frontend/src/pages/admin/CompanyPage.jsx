import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';

export default function CompanyPage() {
  const [form, setForm] = useState({});
  const logoSrc = form.logoUrl ? (form.logoUrl.startsWith('http') ? form.logoUrl : `${String(api.defaults.baseURL || '/api').replace(/\/api\/?$/, '')}${form.logoUrl}`) : null;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .get('/company')
      .then(({ data }) => setForm(data || {}))
      .catch((err) => toast.error(getError(err)))
      .finally(() => setLoading(false));
  }, []);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data } = await api.patch('/company', form);
      setForm(data);
      window.dispatchEvent(new Event('payrollpro:company-updated'));
      toast.success('Company profile updated');
    } catch (err) {
      toast.error(getError(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-200 border-t-brand-600" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Company Profile</h1>
        <p className="text-sm text-slate-500">Used on payslips, reports and branding</p>
      </div>

      <form onSubmit={save} className="card space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          {[
            ['companyName', 'Company Name'],
            ['legalName', 'Legal Name'],
            ['email', 'Email'],
            ['phone', 'Phone'],
            ['website', 'Website'],
            ['pan', 'PAN'],
            ['vat', 'VAT'],
            ['registrationNumber', 'Registration Number'],
            ['currency', 'Currency'],
            ['timezone', 'Timezone'],
            ['fiscalYear', 'Fiscal Year'],
          ].map(([key, label]) => (
            <div key={key}>
              <label className="label">{label}</label>
              <input className="input" value={form[key] || ''} onChange={set(key)} />
            </div>
          ))}
          <div>
            <label className="label">Tax year starts in</label>
            <select className="input" value={form.taxYearStartMonth || 7} onChange={set('taxYearStartMonth')}>
              {['January','February','March','April','May','June','July','August','September','October','November','December'].map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
            </select>
            <p className="mt-1 text-xs text-slate-500">Used for year-to-date income tax withholding. Nepal's usual tax year starts in July.</p>
          </div>
          <div className="sm:col-span-2 mt-2 border-t border-slate-200 pt-4">
            <h2 className="font-semibold">Payroll policy</h2>
            <p className="mt-1 text-xs text-slate-500">These settings control new payroll calculations. Existing processed payroll records retain their calculation snapshots.</p>
          </div>
          <div>
            <label className="label">Default salary basis</label>
            <select className="input" value={form.salaryBasis || 'MONTHLY'} onChange={set('salaryBasis')}>
              <option value="MONTHLY">Monthly salary amounts</option>
              <option value="ANNUAL">Annual salary amounts (divided by 12)</option>
            </select>
          </div>
          <div>
            <label className="label">Pay frequency</label>
            <select className="input" value={form.payFrequency || 'MONTHLY'} onChange={set('payFrequency')}>
              <option value="MONTHLY">Monthly</option>
            </select>
          </div>
          <div className="sm:col-span-2 grid gap-3 sm:grid-cols-2">
            {[
              ['enableOvertime', 'Include approved overtime'],
              ['enableIncomeTax', 'Calculate income tax'],
              ['enableSSF', 'Apply SSF contributions'],
              ['enableEPF', 'Apply EPF / provident fund contributions'],
            ].map(([key, label]) => (
              <label key={key} className="flex items-center gap-3 rounded-lg border border-slate-200 p-3 text-sm">
                <input type="checkbox" checked={form[key] !== false} onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.checked }))} />
                <span>{label}</span>
              </label>
            ))}
          </div>
          <div className="sm:col-span-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-900">
            Turning a statutory or tax switch off changes future calculations; it does not erase prior deductions, payment records or audit history. Confirm the legal and company-policy basis before changing these controls.
          </div>
          <div className="sm:col-span-2">
            <label className="label">Address</label>
            <input className="input" value={form.address || ''} onChange={set('address')} />
          </div>
          <div className="sm:col-span-2">
            <label className="label">Payslip Footer</label>
            <textarea className="input" value={form.payslipFooter || ''} onChange={set('payslipFooter')} />
          </div>
          <div className="sm:col-span-2">
            <label className="label">Payslip Signature</label>
            <input className="input" value={form.payslipSignature || ''} onChange={set('payslipSignature')} />
          </div>
        </div>
        <button type="submit" disabled={saving} className="btn-primary">
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </form>

      <div className="card space-y-4">
        <div>
          <h2 className="font-semibold">Company identity</h2>
          <p className="text-sm text-slate-500">Your logo appears in the application sidebar and as a subtle watermark on downloaded payslips.</p>
        </div>
        <div className="flex min-h-28 items-center gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <div className="flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-white p-2 shadow-sm">
            {logoSrc ? <img src={logoSrc} alt="Company logo preview" className="max-h-full max-w-full object-contain" /> : <span className="text-2xl font-bold text-brand-600">{(form.companyName || 'C').slice(0, 1).toUpperCase()}</span>}
          </div>
          <div className="min-w-0"><p className="font-semibold text-slate-900">{form.companyName || 'Your company'}</p><p className="text-sm text-slate-500">Live brand preview</p></div>
        </div>
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const fd = new FormData();
            fd.append('logo', file);
            try {
              const { data } = await api.post('/company/logo', fd, {
                headers: { 'Content-Type': 'multipart/form-data' },
              });
              setForm((f) => ({ ...f, logoUrl: data.logoUrl }));
              window.dispatchEvent(new Event('payrollpro:company-updated'));
              toast.success('Logo uploaded. It will now appear in the application and payslips.');
            } catch (err) {
              toast.error(getError(err));
            }
          }}
        />
      </div>
    </div>
  );
}
