import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { isValidEmail } from '../../lib/format';

export default function UsersPage() {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [roleDrafts, setRoleDrafts] = useState({});
  const [savingRoleId, setSavingRoleId] = useState(null);

  const load = () => {
    setLoading(true);
    api
      .get('/users')
      .then(({ data }) => { const rows = Array.isArray(data) ? data : []; setUsers(rows); setRoleDrafts(Object.fromEntries(rows.map((u) => [u.id, u.role]))); })
      .catch((err) => toast.error(getError(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);


  const toggleStatus = async (id, isActive) => {
    try {
      await api.patch(`/users/${id}/status`, { isActive: !isActive });
      toast.success(isActive ? 'Deactivated' : 'Reactivated');
      load();
    } catch (err) {
      toast.error(getError(err));
    }
  };

  const saveRole = async (user) => {
    const role = roleDrafts[user.id];
    if (!role) return;
    setSavingRoleId(user.id);
    try {
      const { data } = await api.patch(`/users/${user.id}/role`, { role });
      toast.success(data?.message || 'Role access synchronized. Sign in again to refresh the workspace.');
      load();
    } catch (err) {
      toast.error(getError(err));
      setRoleDrafts((current) => ({ ...current, [user.id]: user.role }));
    } finally {
      setSavingRoleId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold">Users & Accounts</h1>
          <p className="text-sm text-slate-500">Manage existing accounts. New employee accounts are created automatically from the Employees section.</p>
        </div>
      </div>


      <div className="card overflow-hidden p-0">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500 dark:border-slate-800 dark:bg-slate-900/50">
            <tr>
              <th className="px-4 py-3">Email</th>
              <th className="px-4 py-3">Role</th>
              <th className="px-4 py-3">Employee</th>
              <th className="px-4 py-3">Account status</th>
              <th className="px-4 py-3">Email verification</th>
              <th className="px-4 py-3">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {loading ? (
              <tr>
                <td colSpan={6} className="px-4 py-12 text-center text-slate-400">
                  Loading…
                </td>
              </tr>
            ) : (
              users.map((u) => (
                <tr key={u.id}>
                  <td className="px-4 py-3">{u.email}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{u.role?.replaceAll('_', ' ')}</span>
                      {u.employee && u.role !== 'ADMIN' && (
                        <>
                          <select aria-label={`Role for ${u.email}`} className="input min-w-[145px] py-1 text-xs" value={roleDrafts[u.id] || u.role} disabled={!u.activatedAt || !u.isActive || savingRoleId === u.id} onChange={(e) => setRoleDrafts((current) => ({ ...current, [u.id]: e.target.value }))}>
                            <option value="EMPLOYEE">Employee</option>
                            <option value="HR">HR</option>
                            <option value="PAYROLL_MANAGER">Payroll Manager</option>
                          </select>
                          {(roleDrafts[u.id] !== u.role || ['HR', 'PAYROLL_MANAGER'].includes(roleDrafts[u.id] || u.role)) && <button type="button" className="btn-primary text-xs" disabled={savingRoleId === u.id} onClick={() => saveRole(u)}>{savingRoleId === u.id ? 'Saving…' : roleDrafts[u.id] !== u.role ? 'Save role' : 'Refresh access'}</button>}
                        </>
                      )}
                    </div>
                    {u.employee && <p className="mt-1 text-[11px] text-slate-500">Role assignment preserves this employee profile and code.</p>}
                  </td>
                  <td className="px-4 py-3">
                    {u.employee
                      ? `${u.employee.employeeCode} — ${u.employee.firstName} ${u.employee.lastName}`
                      : '—'}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`badge ${
                        !u.activatedAt
                          ? 'bg-amber-100 text-amber-800'
                          : u.isActive ? 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300' : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {!u.activatedAt ? 'Pending verification' : u.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-4 py-3"><span className={`badge ${u.activatedAt ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}`}>{u.activatedAt ? 'Verified' : 'Pending verification'}</span></td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-2 justify-end">
                      <button type="button" className="btn-ghost text-xs" onClick={async () => { const nextEmail = window.prompt('Enter the corrected email address:', u.email); if (!nextEmail || nextEmail.trim().toLowerCase() === u.email.toLowerCase()) return; if (!isValidEmail(nextEmail)) { toast.error('Enter a valid email address and check the domain spelling.'); return; } try { await api.patch(`/users/${u.id}/email`, { email: nextEmail.trim().toLowerCase() }); toast.success('Email updated. The account must verify the new address before signing in.'); load(); } catch (err) { toast.error(getError(err)); } }}>Change email</button>
                      {!u.activatedAt && <button type="button" className="btn-ghost text-xs" onClick={async () => { try { await api.post(`/users/${u.id}/resend-activation`); toast.success('Verification email sent'); } catch (err) { toast.error(getError(err)); } }}>Resend verification</button>}
                      <button
                        type="button"
                        className="btn-ghost text-xs"
                        onClick={() => toggleStatus(u.id, u.isActive)}
                      >
                        {u.isActive ? 'Deactivate' : 'Reactivate'}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost text-xs"
                        onClick={async () => {
                          try {
                            await api.post(`/users/${u.id}/force-password-reset`);
                            toast.success('Password change required at next sign-in');
                          } catch (err) {
                            toast.error(getError(err));
                          }
                        }}
                      >
                        Force reset
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
