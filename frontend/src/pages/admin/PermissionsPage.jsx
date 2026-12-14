import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';

const ADMIN_ONLY = new Set([
  'USER_VIEW', 'USER_CREATE', 'USER_EDIT', 'USER_DEACTIVATE',
  'PERMISSION_VIEW', 'PERMISSION_GRANT', 'PERMISSION_REVOKE', 'ACCOUNT_LINK_REVIEW',
  'COMPANY_SETTINGS_MANAGE', 'SECURITY_SETTINGS_MANAGE',
]);

const FALLBACK = [
  ['EMPLOYEE_VIEW', 'View employees'], ['EMPLOYEE_CREATE', 'Create employees'], ['EMPLOYEE_EDIT', 'Edit employees'],
  ['SALARY_VIEW', 'View salary'], ['SALARY_EDIT', 'Edit salary'],
  ['PAYROLL_CONFIG_VIEW', 'View payroll and compliance configuration'], ['PAYROLL_CONFIG_MANAGE', 'Manage payroll service switches'],
  ['TAX_RULES_MANAGE', 'Create and edit income tax rules'], ['TAX_RULES_REVIEW', 'Independently verify income tax rules'],
  ['STATUTORY_RULES_MANAGE', 'Create and edit SSF and EPF rules'], ['STATUTORY_RULES_REVIEW', 'Independently review and activate SSF and EPF rules'],
  ['SCHEME_ASSIGNMENTS_MANAGE', 'Create and edit employee statutory scheme assignments'], ['SCHEME_ASSIGNMENTS_REVIEW', 'Independently verify employee statutory scheme assignments'], ['EMPLOYER_CONTRIBUTIONS_MANAGE', 'Create and edit other employer contributions'], ['EMPLOYER_CONTRIBUTIONS_REVIEW', 'Independently verify and activate employer contributions'],
  ['TAX_DECLARATIONS_REVIEW', 'Review employee tax declarations'], ['COMPLIANCE_SUGGESTIONS_REVIEW', 'Review compliance source suggestions'],
  ['CONTRIBUTION_DEPOSITS_MANAGE', 'Manage statutory contribution deposits'],
  ['ATTENDANCE_VIEW', 'View attendance'], ['ATTENDANCE_EDIT', 'Edit attendance'], ['OVERTIME_VIEW', 'View overtime'], ['OVERTIME_REQUEST', 'Submit overtime requests'], ['OVERTIME_MANAGE', 'Approve and manage overtime'],
  ['LEAVE_VIEW', 'View leave'], ['LEAVE_REQUEST', 'Submit leave requests'], ['LEAVE_MANAGE', 'Manage leave'], ['LEAVE_APPROVE', 'Approve leave'],
  ['PAYROLL_VIEW', 'View payroll'], ['PAYROLL_PROCESS', 'Process payroll'], ['PAYROLL_APPROVE', 'Approve payroll'], ['PAYROLL_PAY', 'Initiate payments'], ['PAYROLL_LOCK', 'Lock payroll'],
  ['PAYSLIP_VIEW', 'View payslips'], ['PAYMENT_VIEW', 'View payment records'], ['PAYMENT_INITIATE', 'Initiate employee payments'], ['PAYMENT_VERIFY', 'Verify payment evidence'], ['PAYMENT_RECONCILE', 'Reconcile payments'], ['PERFORMANCE_VIEW', 'View performance'], ['PERFORMANCE_MANAGE', 'Manage performance'], ['HOLIDAY_VIEW', 'View holidays'], ['HOLIDAY_MANAGE', 'Manage holidays'], ['ANALYTICS_VIEW', 'View reports and analytics'],
  ['REPORT_CREATE', 'Create reports'], ['REPORT_VIEW_OWN', 'View own reports'], ['REPORT_VIEW_ASSIGNED', 'View assigned reports'],
  ['REPORT_VIEW_ALL', 'View all reports'], ['REPORT_ASSIGN', 'Assign reports'], ['REPORT_UPDATE', 'Update reports'],
  ['REPORT_COMMENT', 'Comment on reports'], ['REPORT_RESOLVE', 'Resolve reports'], ['REPORT_CLOSE', 'Close reports'], ['REPORT_EXPORT', 'Export reports'],
  ['USER_VIEW', 'View users'], ['USER_CREATE', 'Create users'], ['USER_EDIT', 'Edit users'], ['USER_DEACTIVATE', 'Activate/deactivate users'],
  ['PERMISSION_VIEW', 'View permissions'], ['PERMISSION_GRANT', 'Grant permissions'], ['PERMISSION_REVOKE', 'Revoke permissions'],
  ['AUDIT_VIEW', 'View audit records'], ['COMPANY_SETTINGS_MANAGE', 'Manage company profile'], ['SECURITY_SETTINGS_MANAGE', 'Manage security settings'],
].map(([code, name]) => ({ code, name }));

const groups = [
  ['Employees', ['EMPLOYEE_']], ['Salary', ['SALARY_']],
  ['Payroll configuration', ['PAYROLL_CONFIG_', 'TAX_RULES_', 'STATUTORY_RULES_', 'SCHEME_ASSIGNMENTS_', 'EMPLOYER_CONTRIBUTIONS_', 'TAX_DECLARATIONS_', 'COMPLIANCE_SUGGESTIONS_', 'CONTRIBUTION_DEPOSITS_']], ['Attendance & overtime', ['ATTENDANCE_', 'OVERTIME_']],
  ['Leave', ['LEAVE_']], ['Payroll & payslips', ['PAYROLL_', 'PAYSLIP_']], ['Performance & holidays', ['PERFORMANCE_', 'HOLIDAY_']],
  ['Payments', ['PAYMENT_']], ['Reports & concerns', ['REPORT_']], ['Administration', ['USER_', 'PERMISSION_', 'COMPANY_', 'SECURITY_', 'AUDIT_', 'ANALYTICS_', 'ACCOUNT_LINK_']],
];

export default function PermissionsPage() {
  const { refreshPermissions } = useAuth();
  const [users, setUsers] = useState([]);
  const [allPerms, setAllPerms] = useState([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [overrides, setOverrides] = useState({});
  const [effective, setEffective] = useState([]);
  const [defaults, setDefaults] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadingUser, setLoadingUser] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    Promise.all([api.get('/users'), api.get('/permissions')])
      .then(([u, p]) => {
        setUsers(Array.isArray(u.data) ? u.data : []);
        setAllPerms(Array.isArray(p.data) ? p.data : []);
      })
      .catch((err) => toast.error(getError(err)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!selectedUserId) {
      setOverrides({}); setEffective([]); setDefaults([]);
      return;
    }
    setLoadingUser(true);
    api.get(`/users/${selectedUserId}/permissions`)
      .then(({ data }) => {
        setOverrides(data.overrides || {});
        setEffective(data.permissions || []);
        setDefaults(data.defaults || []);
      })
      .catch((err) => toast.error(getError(err)))
      .finally(() => setLoadingUser(false));
  }, [selectedUserId]);

  const selected = users.find((u) => String(u.id) === String(selectedUserId));
  const permList = allPerms.length ? allPerms : FALLBACK;
  const grouped = useMemo(() => groups.map(([label, prefixes]) => ({
    label,
    items: permList.filter((p) => prefixes.some((prefix) => p.code.startsWith(prefix))),
  })).filter((g) => g.items.length), [permList]);

  const changeOverride = (code, value) => {
    setOverrides((current) => {
      const next = { ...current };
      if (value === 'DEFAULT') next[code] = null;
      else next[code] = value === 'GRANT';
      return next;
    });
    setEffective((current) => {
      const has = current.includes(code);
      const shouldHave = value === 'GRANT' || (value === 'DEFAULT' && defaults.includes(code));
      if (has === shouldHave) return current;
      return shouldHave ? [...current, code] : current.filter((x) => x !== code);
    });
  };

  const save = async () => {
    if (!selectedUserId || !selected) return;
    const payload = Object.entries(overrides).filter(([code]) => !ADMIN_ONLY.has(code)).map(([code, granted]) => ({ code, granted }));
    setSaving(true);
    try {
      const { data } = await api.put(`/users/${selectedUserId}/permissions`, { overrides: payload });
      setOverrides(data.overrides || {});
      setEffective(data.permissions || []);
      setDefaults(data.defaults || []);
      toast.success(`Permissions saved. ${data.granted?.length || 0} granted, ${data.revoked?.length || 0} revoked.`);
      await refreshPermissions();
    } catch (err) {
      toast.error(getError(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="flex h-64 items-center justify-center"><div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-200 border-t-brand-600" /></div>;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Permissions</h1>
        <p className="text-sm text-slate-500">Grant or revoke individual capabilities independently of the user's role.</p>
      </div>

      <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-950">
        <p className="font-semibold">How permission overrides work</p>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li><strong>Use role default:</strong> inherit the permission assigned to the user's role.</li>
          <li><strong>Grant:</strong> allow this task even when the role does not normally include it.</li>
          <li><strong>Revoke:</strong> deny this task even when the role normally includes it.</li>
          <li>Changes are saved in the database, recorded in the audit log and sent to the affected user's notifications.</li>
          <li>Administrative controls remain restricted to ADMIN.</li>
        </ul>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <label className="label" htmlFor="permission-user">Select user</label>
        <select id="permission-user" className="input max-w-md" value={selectedUserId} onChange={(e) => setSelectedUserId(e.target.value)}>
          <option value="">Choose a user…</option>
          {users.map((u) => <option key={u.id} value={u.id}>{u.email} ({u.role?.replace('_', ' ')}){u.employee ? ` — ${u.employee.employeeCode}` : ''}</option>)}
        </select>
      </div>

      {selectedUserId && (
        <div className="rounded-xl border border-slate-200 bg-white shadow-sm">
          <div className="flex flex-col gap-3 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="font-semibold text-slate-900">{selected?.email}</h2>
              <p className="text-sm text-slate-500">Role: {selected?.role?.replace('_', ' ')} · {effective.length} effective permissions</p>
            </div>
            <button type="button" className="btn-primary" disabled={saving || loadingUser || selected?.role === 'ADMIN'} onClick={save}>
              {saving ? 'Saving…' : 'Save permission changes'}
            </button>
          </div>

          {selected?.role === 'ADMIN' ? (
            <p className="p-5 text-sm text-slate-600">Administrators have full access and cannot be modified through individual overrides.</p>
          ) : loadingUser ? (
            <p className="p-5 text-sm text-slate-500">Loading permission settings…</p>
          ) : (
            <div className="space-y-6 p-5">
              {grouped.map((group) => (
                <section key={group.label}>
                  <h3 className="mb-3 text-sm font-semibold text-slate-800">{group.label}</h3>
                  <div className="grid gap-3 md:grid-cols-2">
                    {group.items.map((p) => {
                      const code = p.code;
                      const adminOnly = ADMIN_ONLY.has(code);
                      const value = overrides[code] === true ? 'GRANT' : overrides[code] === false ? 'REVOKE' : 'DEFAULT';
                      const isEffective = effective.includes(code);
                      return (
                        <div key={code} className="flex flex-col gap-2 rounded-lg border border-slate-200 p-3 sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-slate-800">{p.name || code}</p>
                            <p className="font-mono text-[11px] text-slate-400">{code}</p>
                            <p className="mt-1 text-xs text-slate-500">{isEffective ? 'Currently allowed' : 'Currently denied'} · {value === 'GRANT' ? 'Explicit grant' : value === 'REVOKE' ? 'Explicit revoke' : 'Role default'}{adminOnly ? ' · Admin only' : ''}</p>
                          </div>
                          <select className="input w-full text-sm sm:w-44" value={adminOnly ? 'DEFAULT' : value} disabled={adminOnly} onChange={(e) => changeOverride(code, e.target.value)}>
                            <option value="DEFAULT">Use role default</option>
                            <option value="GRANT">Grant</option>
                            <option value="REVOKE">Revoke</option>
                          </select>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
