import { useEffect, useState } from 'react';
import { Users, UserRound, ClipboardCheck, Wallet } from 'lucide-react';
import api, { getError } from '../../api/client';
import toast from 'react-hot-toast';

function Summary({ label, value, icon: Icon }) {
  return (
    <div className="card flex items-center gap-3">
      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
        <Icon className="h-5 w-5" />
      </div>
      <div>
        <p className="text-xs text-slate-500">{label}</p>
        <p className="text-xl font-semibold text-slate-900">{value ?? '—'}</p>
      </div>
    </div>
  );
}

export default function AdministrationPage() {
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    api.get('/dashboard')
      .then(({ data }) => { if (active) setSummary(data || {}); })
      .catch((err) => { if (active) toast.error(getError(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Administration</h1>
        <p className="text-sm text-slate-500">Manage your PayrollPro workspace, access, organization and statutory settings.</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Summary label="Total employees" value={loading ? '…' : summary?.employees ?? 0} icon={Users} />
        <Summary label="Active employees" value={loading ? '…' : summary?.activeEmployees ?? summary?.active ?? 0} icon={UserRound} />
        <Summary label="User accounts" value={loading ? '…' : summary?.accounts?.users ?? 0} icon={Users} />
        <Summary label="Pending approvals" value={loading ? '…' : summary?.pendingApprovals ?? 0} icon={ClipboardCheck} />
      </div>

      <section className="rounded-2xl border border-slate-200 bg-gradient-to-br from-white to-slate-50 p-6 shadow-sm">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-brand-600">Workspace control centre</p>
            <h2 className="mt-1 text-lg font-semibold text-slate-900">Your administration tools are in the navigation above</h2>
            <p className="mt-1 max-w-2xl text-sm text-slate-500">Use the single horizontal navigation bar to manage account limits, company identity, branches and organization, users, permissions, admin records and tax brackets.</p>
          </div>
          <div className="hidden h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-brand-50 text-brand-600 sm:flex">
            <Wallet className="h-7 w-7" />
          </div>
        </div>
      </section>

      <div className="card flex items-center gap-3">
        <Wallet className="h-5 w-5 text-slate-500" />
        <p className="text-sm text-slate-600">Changes to permissions and account access are enforced by the backend and recorded in the audit trail.</p>
      </div>
    </div>
  );
}
