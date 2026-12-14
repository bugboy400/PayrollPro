import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import AttendancePage from './AttendancePage';
import LeavePage from './LeavePage';
import OvertimePage from './OvertimePage';

const tabs = [
  { id: 'attendance', label: 'Attendance', permissions: ['ATTENDANCE_VIEW', 'ATTENDANCE_EDIT'] },
  { id: 'leave', label: 'Leave', permissions: ['LEAVE_VIEW', 'LEAVE_REQUEST', 'LEAVE_MANAGE', 'LEAVE_APPROVE'] },
  { id: 'overtime', label: 'Overtime', permissions: ['OVERTIME_VIEW', 'OVERTIME_REQUEST', 'OVERTIME_MANAGE'] },
];

export default function TimeLeavePage() {
  const { hasAnyPermission } = useAuth();
  const [params, setParams] = useSearchParams();
  const available = useMemo(() => tabs.filter((tab) => hasAnyPermission(...tab.permissions)), [hasAnyPermission]);
  const requested = params.get('tab') || 'attendance';
  const [active, setActive] = useState(requested);

  useEffect(() => {
    const next = available.some((tab) => tab.id === requested) ? requested : available[0]?.id || 'attendance';
    setActive(next);
  }, [requested, available]);

  const select = (id) => { setActive(id); setParams({ tab: id }, { replace: true }); };

  return (
    <div className="space-y-5">
      <div><h1 className="text-2xl font-bold text-slate-900 dark:text-white">Time & Leave</h1><p className="text-sm text-slate-500">Attendance, leave requests, balances and overtime in one workspace.</p></div>
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800">
        {available.map((tab) => <button key={tab.id} type="button" onClick={() => select(tab.id)} className={`px-4 py-2 text-sm font-medium ${active === tab.id ? 'border-b-2 border-brand-600 text-brand-700 dark:text-brand-400' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'}`}>{tab.label}</button>)}
      </div>
      {active === 'attendance' && available.some((tab) => tab.id === 'attendance') && <AttendancePage />}
      {active === 'leave' && available.some((tab) => tab.id === 'leave') && <LeavePage />}
      {active === 'overtime' && available.some((tab) => tab.id === 'overtime') && <OvertimePage />}
      {available.length === 0 && <div className="card text-sm text-slate-500">No time or leave permissions have been assigned to this account.</div>}
    </div>
  );
}
