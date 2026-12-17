import { useState, useRef, useEffect } from 'react';
import { NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import {
  LayoutDashboard,
  Users,
  Calendar,
  CalendarDays,
  Wallet,
  FileText,
  Bell,
  Shield,
  Settings,
  LogOut,
  Menu,
  X,
  User,
  ClipboardList,
  ShieldCheck,
  TreePine,
  Download,
  ChevronDown,
  CheckCheck,
  Clock3,
  ArrowRight,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import toast from 'react-hot-toast';
import api from '../api/client';
import { getNotificationDestination } from '../lib/notificationNavigation';

const primaryNav = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, always: true },
  { to: '/employees', label: 'Employees', icon: Users, permissions: ['EMPLOYEE_VIEW', 'EMPLOYEE_CREATE', 'EMPLOYEE_EDIT'] },
  { to: '/time-leave', label: 'Time & Leave', icon: Calendar, permissions: ['ATTENDANCE_VIEW', 'ATTENDANCE_EDIT', 'LEAVE_VIEW', 'LEAVE_REQUEST', 'LEAVE_MANAGE', 'LEAVE_APPROVE', 'OVERTIME_VIEW', 'OVERTIME_REQUEST', 'OVERTIME_MANAGE'] },
  { to: '/salary', label: 'Salary', icon: Wallet, permissions: ['SALARY_VIEW', 'SALARY_EDIT'] },
  { to: '/payroll', label: 'Payroll', icon: FileText, permissions: ['PAYROLL_VIEW', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE', 'PAYROLL_PAY', 'PAYROLL_LOCK', 'PAYSLIP_VIEW', 'PAYMENT_VIEW'] },
  { to: '/payroll-controls', label: 'Payroll Adjustments & Deductions', icon: ClipboardList, permissions: ['PAYROLL_CONFIG_VIEW', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE'] },
  { to: '/configuration-changes', label: 'Configuration Changes', icon: ShieldCheck, permissions: ['TAX_RULES_MANAGE', 'TAX_RULES_REVIEW', 'STATUTORY_RULES_MANAGE', 'STATUTORY_RULES_REVIEW', 'SCHEME_ASSIGNMENTS_MANAGE', 'SCHEME_ASSIGNMENTS_REVIEW', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE'] },
  { to: '/admin/payroll-setup', label: 'Payroll Setup', icon: Wallet, permissions: ['PAYROLL_CONFIG_VIEW'] },
  { to: '/holidays', label: 'Company Calendar', icon: TreePine, permissions: ['HOLIDAY_VIEW', 'HOLIDAY_MANAGE'] },
  { to: '/audit', label: 'Audit', icon: Shield, permissions: ['AUDIT_VIEW'] },
  { to: '/reports-analytics', label: 'Reports & Analytics', icon: Download, permissions: ['ANALYTICS_VIEW', 'REPORT_EXPORT'] },
  { to: '/reports', label: 'Reports & Concerns', icon: ClipboardList, permissions: ['REPORT_CREATE', 'REPORT_VIEW_OWN', 'REPORT_VIEW_ASSIGNED', 'REPORT_VIEW_ALL', 'REPORT_COMMENT', 'REPORT_UPDATE', 'REPORT_ASSIGN', 'REPORT_RESOLVE', 'REPORT_CLOSE'] },
];

const adminTabs = [
  { to: '/admin', label: 'Overview' },
  { to: '/admin/account-limits', label: 'Account Limits' },
  { to: '/admin/company', label: 'Company Profile' },
  { to: '/admin/organization', label: 'Organization' },
  { to: '/admin/users', label: 'Users' },
  { to: '/admin/account-linking', label: 'Account Linking' },
  { to: '/admin/profile-changes', label: 'Profile Change Requests' },
  { to: '/admin/permissions', label: 'Permissions' },
  { to: '/admin/records', label: 'Admin Records' },
  { to: '/admin/payroll-setup', label: 'Payroll Setup' },
  { to: '/admin/email', label: 'Email Delivery' },
];

export default function AppLayout() {
  const { user, logout, hasRole, hasAnyPermission } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notificationRows, setNotificationRows] = useState([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [markingNotificationsRead, setMarkingNotificationsRead] = useState(false);
  const [company, setCompany] = useState(null);
  const [workCounts, setWorkCounts] = useState({});
  const profileRef = useRef(null);
  const notificationsRef = useRef(null);

  const isAdminSection = location.pathname.startsWith('/admin');
  const logoUrl = company?.logoUrl
    ? (company.logoUrl.startsWith('http') ? company.logoUrl : `${String(api.defaults.baseURL || '/api').replace(/\/api\/?$/, '')}${company.logoUrl}`)
    : null;

  useEffect(() => {
    let active = true;
    api.get('/settings').then(({ data }) => {
      if (!active) return;
      const settings = data || {};
      const dark = settings.theme === 'dark' || (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.toggle('dark', dark);
      document.documentElement.style.setProperty('--brand-accent', settings.accentColor || '#2563eb');
      document.documentElement.dataset.fontScale = settings.fontScale || 'normal';
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const loadCompany = () => api.get('/company').then(({ data }) => { if (active) setCompany(data || null); }).catch(() => {});
    loadCompany();
    window.addEventListener('payrollpro:company-updated', loadCompany);
    return () => {
      active = false;
      window.removeEventListener('payrollpro:company-updated', loadCompany);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const refresh = () => api.get('/work-queue/counts').then(({ data }) => { if (active) setWorkCounts(data || {}); }).catch(() => {});
    const handleCountsChanged = () => refresh();
    refresh();
    window.addEventListener('payrollpro:notifications-changed', handleCountsChanged);
    const timer = window.setInterval(refresh, 30000);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('payrollpro:notifications-changed', handleCountsChanged); };
  }, []);

  useEffect(() => {
    const onPointerDown = (event) => {
      if (profileRef.current && !profileRef.current.contains(event.target)) setProfileOpen(false);
      if (notificationsRef.current && !notificationsRef.current.contains(event.target)) setNotificationsOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        setProfileOpen(false);
        setNotificationsOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  useEffect(() => {
    setNotificationsOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!notificationsOpen) return undefined;
    let active = true;
    setNotificationsLoading(true);
    api.get('/notifications')
      .then(({ data }) => {
        if (active) setNotificationRows((Array.isArray(data) ? data : []).filter((item) => String(item.title || '').trim().toLowerCase() !== 'all notifications marked as read').slice(0, 100));
      })
      .catch((error) => { if (active) toast.error(error?.response?.data?.error || 'Could not load notifications'); })
      .finally(() => { if (active) setNotificationsLoading(false); });
    return () => { active = false; };
  }, [notificationsOpen]);

  const markNotificationRead = async (notification) => {
    if (!notification?.id) return;
    try {
      if (!notification.isRead) {
        await api.patch(`/notifications/${notification.id}/read`);
        setNotificationRows((rows) => rows.map((row) => row.id === notification.id ? { ...row, isRead: true } : row));
        window.dispatchEvent(new Event('payrollpro:notifications-changed'));
      }
    } catch (error) {
      toast.error(error?.response?.data?.error || 'Could not update notification');
      return;
    }
    setNotificationsOpen(false);
    navigate(getNotificationDestination(notification, user?.role));
  };

  const markAllNotificationsRead = async () => {
    const unread = notificationUnreadCount;
    if (!unread || markingNotificationsRead) return;
    setMarkingNotificationsRead(true);
    try {
      await api.patch('/notifications/read-all');
      setNotificationRows((rows) => rows.map((row) => ({ ...row, isRead: true })));
      window.dispatchEvent(new Event('payrollpro:notifications-changed'));
      toast.success('All notifications marked as read');
    } catch (error) {
      toast.error(error?.response?.data?.error || 'Could not mark notifications as read');
    } finally {
      setMarkingNotificationsRead(false);
    }
  };

  // Close mobile sidebar on route change
  useEffect(() => {
    setSidebarOpen(false);
    setProfileOpen(false);
    setNotificationsOpen(false);
  }, [location.pathname]);

  const handleLogout = async () => {
    setProfileOpen(false);
    await logout();
    toast.success('Signed out');
    navigate('/login');
  };

  const visible = primaryNav.filter((item) => item.always || hasAnyPermission(...(item.permissions || [])));
  const getNavCount = (to) => to === '/time-leave' ? (workCounts.attendance || 0) + (workCounts.leave || 0) + (workCounts.overtime || 0) : to === '/payroll' ? (hasRole('EMPLOYEE') ? workCounts.myPay || 0 : (workCounts.payroll || 0) + (workCounts.payments || 0)) : to === '/salary' ? workCounts.salary || 0 : to === '/reports' ? workCounts.reports || 0 : 0;

  const displayName = user?.employee
    ? `${user.employee.firstName} ${user.employee.lastName}`
    : user?.email?.split('@')[0] || 'User';

  const roleLabel = user?.role?.replace('_', ' ') || '';
  const notificationUnreadCount = Math.max(Number(workCounts.unreadNotifications || 0), notificationRows.filter((row) => !row.isRead).length);

  return (
    <div className="flex h-screen overflow-hidden bg-slate-50">
      {/* Mobile overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* ========== SIDEBAR — fixed height, Settings/Logout always at bottom ========== */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex h-full w-[260px] flex-col bg-slate-900 text-slate-200 transition-transform lg:static lg:translate-x-0 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Top: logo (fixed) */}
        <NavLink to="/" title="Go to Dashboard" className="shrink-0 flex items-center gap-3 px-5 py-5 hover:opacity-90">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-white/10 bg-white/10 shadow-sm">
            {logoUrl ? <img src={logoUrl} alt={`${company?.companyName || 'Company'} logo`} className="h-full w-full object-contain p-1" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <span className="text-sm font-bold text-white">{(company?.companyName || 'P').slice(0, 1).toUpperCase()}</span>}
          </div>
          <div className="min-w-0">
            <div className="truncate text-[14px] font-semibold text-white leading-tight">{company?.companyName || 'PayrollPro'}</div>
            <div className="text-[11px] text-slate-400 leading-tight">Enterprise HR Suite</div>
          </div>
        </NavLink>
        <button className="absolute right-4 top-6 ml-auto lg:hidden text-slate-400" onClick={() => setSidebarOpen(false)}>
          <X className="h-5 w-5" />
        </button>

        {/* User card (fixed) */}
        <div className="shrink-0 mx-3 mb-3 rounded-xl bg-slate-800/80 px-3 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-slate-700 text-slate-200">
              {user?.employee?.profilePhotoUrl ? <img src={user.employee.profilePhotoUrl.startsWith('http') ? user.employee.profilePhotoUrl : `${String(api.defaults.baseURL || '/api').replace(/\/api\/?$/, '')}${user.employee.profilePhotoUrl}`} alt="Profile" className="h-full w-full object-cover" /> : <User className="h-4 w-4" />}
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-white">{displayName}</p>
              <p className="truncate text-[11px] uppercase tracking-wide text-slate-400">{roleLabel}</p>
            </div>
          </div>
        </div>

        {/* Middle: scrollable nav only */}
        <nav className="min-h-0 flex-1 overflow-y-auto px-3 py-1 space-y-0.5">
          {visible.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2.5 text-[13.5px] font-medium transition ${
                  isActive
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                }`
              }
            >
              <item.icon className="h-[18px] w-[18px] shrink-0 opacity-80" />
              <span className="min-w-0 flex-1 truncate">{hasRole('EMPLOYEE') && item.to === '/payroll' && !hasAnyPermission('PAYROLL_PROCESS', 'PAYROLL_APPROVE', 'PAYROLL_PAY', 'PAYROLL_LOCK') ? 'My Pay' : item.label}</span>
              {Number(getNavCount(item.to) || 0) > 0 && <span className="min-w-[20px] rounded-full bg-rose-500 px-1.5 py-0.5 text-center text-[10px] font-semibold text-white">{getNavCount(item.to)}</span>}
            </NavLink>
          ))}

          {hasRole('ADMIN') && (
            <NavLink
              to="/admin"
              className={() =>
                `flex items-center gap-3 rounded-lg px-3 py-2.5 text-[13.5px] font-medium transition ${
                  isAdminSection
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                }`
              }
            >
              <Shield className="h-[18px] w-[18px] shrink-0 opacity-80" />
              <span className="flex-1">Administration</span>
              {Number(workCounts.accountLinks || 0) > 0 && <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">{workCounts.accountLinks}</span>}
            </NavLink>
          )}
          {hasRole('HR') && (
            <NavLink
              to="/admin/profile-changes"
              className={({ isActive }) => `flex items-center gap-3 rounded-lg px-3 py-2.5 text-[13.5px] font-medium transition ${isActive ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'}`}
            >
              <Users className="h-[18px] w-[18px] shrink-0 opacity-80" />
              Profile Change Requests
              {Number(workCounts.profileChanges || 0) > 0 && <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">{workCounts.profileChanges}</span>}
            </NavLink>
          )}
          {hasRole('HR') && (
            <NavLink
              to="/admin/organization"
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2.5 text-[13.5px] font-medium transition ${
                  isActive ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                }`
              }
            >
              <TreePine className="h-[18px] w-[18px] shrink-0 opacity-80" />
              Organization
            </NavLink>
          )}
        </nav>

        {/* Bottom: Settings + Sign out — ALWAYS pinned, never moves with page content */}
        <div className="shrink-0 border-t border-slate-800 px-3 py-3 space-y-0.5 bg-slate-900">
          <NavLink
            to="/settings"
            className={({ isActive }) =>
              `flex items-center gap-3 rounded-lg px-3 py-2.5 text-[13.5px] font-medium transition ${
                isActive
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
              }`
            }
          >
            <Settings className="h-[18px] w-[18px] shrink-0 opacity-80" />
            Settings
          </NavLink>
          <button
            type="button"
            onClick={handleLogout}
            className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-[13.5px] font-medium text-slate-300 transition hover:bg-slate-800/70 hover:text-white"
          >
            <LogOut className="h-[18px] w-[18px] shrink-0 opacity-80" />
            Sign out
          </button>
        </div>
      </aside>

      {/* ========== MAIN COLUMN ========== */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top bar */}
        <header className="shrink-0 z-30 flex h-14 items-center gap-4 border-b border-slate-200 bg-white px-4 lg:px-6">
          <button type="button" className="lg:hidden" onClick={() => setSidebarOpen(true)}>
            <Menu className="h-5 w-5 text-slate-600" />
          </button>

          <div className="flex items-center gap-1.5 text-sm text-slate-500">
            {isAdminSection ? (
              <>
                <span className="font-medium text-slate-800">Administration</span>
                <span className="text-slate-300">/</span>
                <span>PayrollPro workspace</span>
              </>
            ) : (
              <span className="font-medium text-slate-800 capitalize">
                {location.pathname === '/'
                  ? 'Dashboard'
                  : location.pathname.replace(/^\//, '').replace(/-/g, ' ')}
              </span>
            )}
          </div>

          <div className="flex-1" />

          <div className="relative" ref={notificationsRef}>
            <button
              type="button"
              aria-label="Notifications"
              aria-haspopup="dialog"
              aria-expanded={notificationsOpen}
              onClick={() => setNotificationsOpen((open) => !open)}
              className={`relative rounded-lg p-2 transition ${notificationsOpen ? 'bg-slate-100 text-slate-800' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-700'}`}
            >
              <Bell className="h-5 w-5" />
              {Number(workCounts.unreadNotifications || 0) > 0 && <span className="absolute -right-0.5 -top-0.5 min-w-[17px] rounded-full bg-rose-500 px-1 text-center text-[10px] font-bold leading-[17px] text-white">{workCounts.unreadNotifications > 99 ? '99+' : workCounts.unreadNotifications}</span>}
            </button>
            {notificationsOpen && (
              <div role="dialog" aria-label="Recent notifications" className="absolute right-0 top-[calc(100%+10px)] z-[60] w-[min(92vw,400px)] overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl ring-1 ring-black/5">
                <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">Notifications</h2>
                    <p className="text-xs text-slate-500">{notificationUnreadCount} unread</p>
                  </div>
                  <button type="button" onClick={markAllNotificationsRead} disabled={markingNotificationsRead || notificationUnreadCount === 0} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-40">
                    <CheckCheck className="h-3.5 w-3.5" /> {markingNotificationsRead ? 'Marking…' : 'Mark all read'}
                  </button>
                </div>
                <div className="max-h-[min(65vh,430px)] overflow-y-auto">
                  {notificationsLoading ? (
                    <div className="px-4 py-10 text-center text-sm text-slate-500">Loading notifications…</div>
                  ) : notificationRows.length === 0 ? (
                    <div className="px-4 py-10 text-center">
                      <Bell className="mx-auto h-7 w-7 text-slate-300" />
                      <p className="mt-2 text-sm font-medium text-slate-700">You’re all caught up</p>
                      <p className="mt-1 text-xs text-slate-500">New updates and alerts will appear here.</p>
                    </div>
                  ) : notificationRows.slice(0, 8).map((notification) => (
                    <button key={notification.id} type="button" onClick={() => markNotificationRead(notification)} className={`flex w-full items-start gap-3 border-b border-slate-100 px-4 py-3 text-left transition hover:bg-slate-50 ${!notification.isRead ? 'bg-brand-50/60' : ''}`}>
                      <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${!notification.isRead ? 'bg-brand-600' : 'bg-transparent'}`} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold text-slate-800">{notification.title || 'Notification'}</span>
                        <span className="mt-0.5 block line-clamp-2 text-xs leading-5 text-slate-600">{notification.message}</span>
                        <span className="mt-1 flex items-center gap-1 text-[11px] text-slate-400"><Clock3 className="h-3 w-3" />{notification.createdAt ? new Date(notification.createdAt).toLocaleString() : 'Recently'}</span>
                      </span>
                      <ArrowRight className="mt-1 h-4 w-4 shrink-0 text-slate-300" />
                    </button>
                  ))}
                </div>
                <div className="border-t border-slate-100 bg-slate-50 px-4 py-3">
                  <button type="button" onClick={() => { setNotificationsOpen(false); navigate('/notifications'); }} className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-brand-700 transition hover:bg-brand-50">
                    Show all notifications <ArrowRight className="h-4 w-4" />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Profile dropdown */}
          <div className="relative" ref={profileRef}>
            <button
              type="button"
              onClick={() => setProfileOpen((o) => !o)}
              className="flex items-center gap-2 rounded-lg py-1.5 pl-1.5 pr-2 hover:bg-slate-50"
            >
              <div className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-full bg-slate-200 text-slate-600">
                {user?.employee?.profilePhotoUrl ? <img src={user.employee.profilePhotoUrl.startsWith('http') ? user.employee.profilePhotoUrl : `${String(api.defaults.baseURL || '/api').replace(/\/api\/?$/, '')}${user.employee.profilePhotoUrl}`} alt="Profile" className="h-full w-full object-cover" /> : <User className="h-4 w-4" />}
              </div>
              <div className="hidden text-left sm:block">
                <p className="text-sm font-medium text-slate-800 leading-tight">{displayName}</p>
                <p className="text-[11px] text-slate-500 leading-tight">{roleLabel}</p>
              </div>
              <ChevronDown className="hidden h-4 w-4 text-slate-400 sm:block" />
            </button>

            {profileOpen && (
              <div className="absolute right-0 z-50 mt-2 w-56 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg">
                <div className="border-b border-slate-100 px-4 py-3">
                  <p className="truncate text-sm font-semibold text-slate-900">{displayName}</p>
                  <p className="truncate text-xs text-slate-500">{user?.email}</p>
                  <p className="mt-0.5 text-[11px] uppercase tracking-wide text-slate-400">{roleLabel}</p>
                </div>
                <div className="py-1">
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50"
                    onClick={() => {
                      setProfileOpen(false);
                      navigate('/profile');
                    }}
                  >
                    <User className="h-4 w-4 text-slate-400" />
                    Personal details
                  </button>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50"
                    onClick={() => {
                      setProfileOpen(false);
                      navigate('/settings');
                    }}
                  >
                    <Settings className="h-4 w-4 text-slate-400" />
                    Settings
                  </button>
                </div>
                <div className="border-t border-slate-100 py-1">
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-red-600 hover:bg-red-50"
                    onClick={handleLogout}
                  >
                    <LogOut className="h-4 w-4" />
                    Sign out
                  </button>
                </div>
              </div>
            )}
          </div>
        </header>

        {/* Admin tabs */}
        {isAdminSection && hasRole('ADMIN') && (
          <div className="shrink-0 border-b border-slate-200 bg-white px-4 lg:px-6">
            <div className="flex gap-1 overflow-x-auto py-2">
              {adminTabs.map((tab) => (
                <NavLink
                  key={tab.to}
                  to={tab.to}
                  end={tab.to === '/admin'}
                  className={({ isActive }) =>
                    `whitespace-nowrap rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
                      isActive
                        ? 'bg-white text-slate-900 shadow-sm ring-1 ring-slate-200'
                        : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'
                    }`
                  }
                >
                  {tab.label}
                </NavLink>
              ))}
            </div>
          </div>
        )}

        {/* Page content — only this area scrolls; sidebar bottom stays fixed */}
        <main className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
