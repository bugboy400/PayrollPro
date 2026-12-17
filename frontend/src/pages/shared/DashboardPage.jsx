import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import api, { getError } from '../../api/client';
import {
  Users, Wallet, CalendarDays, FileText, AlertCircle, UserRound,
  ClipboardCheck, Clock3, ShieldCheck, Banknote, BriefcaseBusiness,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { formatNPR } from '../../lib/format';

function StatCard({ title, value, icon: Icon, subtitle, emptyLabel = 'No data yet' }) {
  const display = value === null || value === undefined || value === '' ? emptyLabel : value;
  return (
    <div className="card flex min-w-0 items-start gap-4">
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600 dark:bg-brand-950/50 dark:text-brand-300">
        <Icon className="h-5 w-5" />
      </div>
      <div className="min-w-0">
        <p className="text-sm text-slate-500">{title}</p>
        <p className="mt-0.5 break-words text-2xl font-bold text-slate-900 dark:text-white">{display}</p>
        {subtitle && <p className="mt-0.5 text-xs text-slate-400">{subtitle}</p>}
      </div>
    </div>
  );
}

const money = (value) => value === null || value === undefined || value === '' ? '—' : formatNPR(value);

const periodLabel = (period) => period
  ? new Date(Number(period.year), Number(period.month) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  : 'No payroll period';

export default function DashboardPage() {
  const { user, hasAnyPermission } = useAuth();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    api.get('/dashboard')
      .then(({ data: response }) => {
        if (active) { setData(response || {}); setError(''); }
      })
      .catch((err) => {
        if (active) {
          setError(getError(err));
          toast.error(getError(err));
        }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const name = user?.employee
    ? `${user.employee.firstName || ''} ${user.employee.lastName || ''}`.trim()
    : user?.email?.split('@')[0] || 'User';
  const role = user?.role || data?.role || '';
  const employee = data?.employee || {};
  const latestPayroll = employee.lastPayroll;
  const latestPeriod = data?.payroll?.latestPeriod || data?.period;
  const employeeSelfService = role === 'EMPLOYEE' && !hasAnyPermission('EMPLOYEE_CREATE', 'EMPLOYEE_EDIT', 'SALARY_EDIT', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE', 'PAYROLL_PAY', 'PAYROLL_LOCK', 'LEAVE_MANAGE', 'LEAVE_APPROVE', 'OVERTIME_MANAGE', 'PAYMENT_INITIATE', 'PAYMENT_VERIFY', 'PAYMENT_RECONCILE', 'REPORT_VIEW_ALL', 'REPORT_VIEW_ASSIGNED', 'REPORT_ASSIGN', 'REPORT_UPDATE', 'REPORT_RESOLVE', 'REPORT_CLOSE', 'HOLIDAY_MANAGE', 'PAYROLL_CONFIG_MANAGE', 'TAX_RULES_MANAGE', 'STATUTORY_RULES_MANAGE', 'SCHEME_ASSIGNMENTS_MANAGE', 'EMPLOYER_CONTRIBUTIONS_MANAGE', 'TAX_DECLARATIONS_REVIEW');

  const cards = useMemo(() => {
    if (employeeSelfService) {
      return [
        { title: 'Leave Balance', value: employee.leaveBalance == null ? null : `${Number(employee.leaveBalance).toLocaleString()} days`, icon: CalendarDays, subtitle: `${Number(employee.leaveUsed || 0).toLocaleString()} days used this year`, emptyLabel: 'Not available' },
        { title: 'Latest Payroll', value: latestPayroll?.period ? periodLabel(latestPayroll.period) : null, icon: FileText, subtitle: latestPayroll?.period?.status || 'No processed payroll', emptyLabel: 'No payroll record' },
        { title: 'Net Pay', value: latestPayroll ? money(latestPayroll.net) : null, icon: Banknote, subtitle: 'Latest payroll record', emptyLabel: 'No payroll record' },
        { title: 'Open Reports', value: employee.openReports ?? 0, icon: AlertCircle, subtitle: 'Reports you submitted' },
      ];
    }

    const common = [
      { title: 'Total Employees', value: data?.employees ?? data?.organization?.employees, icon: Users },
      { title: 'Active Employees', value: data?.activeEmployees ?? data?.active, icon: UserRound, subtitle: 'Currently active' },
    ];
    if (role === 'ADMIN') {
      common.push(
        { title: 'User Accounts', value: data?.accounts?.users, icon: ShieldCheck, subtitle: `${data?.accounts?.activeUsers ?? 0} active accounts`, emptyLabel: 'Not available' },
        { title: 'Pending Approvals', value: data?.pendingApprovals, icon: ClipboardCheck },
        { title: 'Pending Leave', value: data?.pendingLeaves ?? data?.leavePending, icon: CalendarDays },
        { title: 'Pending Payroll', value: data?.pendingPayroll, icon: Wallet },
        { title: 'Open Reports', value: data?.openReports, icon: AlertCircle },
      );
    } else if (role === 'PAYROLL_MANAGER') {
      common.push(
        { title: 'Pending Payroll', value: data?.pendingPayroll, icon: Wallet },
        { title: 'Latest Payroll Period', value: latestPeriod ? periodLabel(latestPeriod) : null, icon: BriefcaseBusiness, subtitle: latestPeriod?.status || 'No period created', emptyLabel: 'No payroll period' },
        { title: 'Pending Approvals', value: data?.pendingApprovals, icon: ClipboardCheck },
        { title: 'Open Reports', value: data?.openReports, icon: AlertCircle },
      );
    } else {
      common.push(
        { title: 'Pending Leave', value: data?.pendingLeaves ?? data?.leavePending, icon: CalendarDays },
        { title: 'Pending Attendance', value: data?.pendingAttendance, icon: Clock3 },
        { title: 'Pending Overtime', value: data?.pendingOvertime, icon: ClipboardCheck },
        { title: 'Open Reports', value: data?.openReports, icon: AlertCircle },
      );
    }
    return common;
  }, [role, data, employee, latestPayroll, latestPeriod, employeeSelfService]);

  if (loading) {
    return <div className="flex h-64 items-center justify-center"><div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-200 border-t-brand-600" /></div>;
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Welcome, {name}</h1>
        <p className="text-sm text-slate-500">
          {role.replaceAll('_', ' ')} · {new Date().toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
        </p>
      </div>

      {error && <div className="card border border-rose-200 text-sm text-rose-700 dark:border-rose-900 dark:text-rose-300">Dashboard could not be refreshed: {error}</div>}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {cards.map((card) => <StatCard key={card.title} {...card} />)}
      </div>

      {employeeSelfService && latestPayroll && (
        <section className="card space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Latest payroll summary</h2>
              <p className="text-sm text-slate-500">{periodLabel(latestPayroll.period)} · {latestPayroll.period?.status || 'Status unavailable'}</p>
            </div>
            <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">{latestPayroll.payslip ? 'Payslip available' : 'Payroll record available'}</span>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div><p className="text-xs text-slate-500">Basic</p><p className="mt-1 font-semibold">{money(latestPayroll.basic)}</p></div>
            <div><p className="text-xs text-slate-500">Allowances</p><p className="mt-1 font-semibold">{money(latestPayroll.allowances)}</p></div>
            <div><p className="text-xs text-slate-500">Overtime</p><p className="mt-1 font-semibold">{money(latestPayroll.overtime)}</p></div>
            <div><p className="text-xs text-slate-500">Net Pay</p><p className="mt-1 text-lg font-bold">{money(latestPayroll.net)}</p></div>
          </div>
        </section>
      )}

      {role === 'ADMIN' && data?.accounts && (
        <section className="card">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Account overview</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-3">
            <div><p className="text-xs text-slate-500">Active HR accounts</p><p className="text-xl font-semibold">{data.accounts.hrUsers}</p></div>
            <div><p className="text-xs text-slate-500">Active Payroll Managers</p><p className="text-xl font-semibold">{data.accounts.payrollManagers}</p></div>
            <div><p className="text-xs text-slate-500">Active accounts</p><p className="text-xl font-semibold">{data.accounts.activeUsers} / {data.accounts.users}</p></div>
          </div>
        </section>
      )}
    </div>
  );
}
