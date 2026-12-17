import { Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from './contexts/AuthContext';
import AppLayout from './layouts/AppLayout';
import LoginPage from './pages/auth/LoginPage';
import SetupPage from './pages/auth/SetupPage';
import ForgotPasswordPage from './pages/auth/ForgotPasswordPage';
import ResetPasswordPage from './pages/auth/ResetPasswordPage';
import VerifyEmailPage from './pages/auth/VerifyEmailPage';
import DashboardPage from './pages/shared/DashboardPage';
import EmployeesPage from './pages/shared/EmployeesPage';
import EmployeeDetailPage from './pages/shared/EmployeeDetailPage';
import TimeLeavePage from './pages/shared/TimeLeavePage';
import SalaryPage from './pages/shared/SalaryPage';
import PayrollPage from './pages/shared/PayrollPage';
import PayrollControlsPage from './pages/shared/PayrollControlsPage';
import EmailDeliveryPage from './pages/admin/EmailDeliveryPage';
import PayslipsPage from './pages/shared/PayslipsPage';
import UsersPage from './pages/admin/UsersPage';
import AccountLinkRequestsPage from './pages/admin/AccountLinkRequestsPage';
import ProfileChangeRequestsPage from './pages/admin/ProfileChangeRequestsPage';
import CompanyPage from './pages/admin/CompanyPage';
import AccountLimitsPage from './pages/admin/AccountLimitsPage';
import AuditPage from './pages/admin/AuditPage';
import PermissionsPage from './pages/admin/PermissionsPage';
import ReportsPage from './pages/shared/ReportsPage';
import ReportsAnalyticsPage from './pages/shared/ReportsAnalyticsPage';
import SettingsPage from './pages/shared/SettingsPage';
import NotificationsPage from './pages/shared/NotificationsPage';
import ProfilePage from './pages/shared/ProfilePage';
import PayrollSetupPage from './pages/admin/PayrollSetupPage';
import AdministrationPage from './pages/admin/AdministrationPage';
import OrgPage from './pages/admin/OrgPage';
import HolidaysPage from './pages/shared/HolidaysPage';
import LoadingScreen from './components/LoadingScreen';
import ConfigurationChangesPage from './pages/shared/ConfigurationChangesPage';

function Protected({ children, roles, permissions }) {
  const { user, loading, hasRole, hasAnyPermission } = useAuth();
  if (loading) return <LoadingScreen />;
  if (!user) return <Navigate to="/login" replace />;
  if (roles && !hasRole(...roles) && (!permissions || !hasAnyPermission(...permissions))) return <Navigate to="/" replace />;
  if (permissions && !hasAnyPermission(...permissions)) return <Navigate to="/" replace />;
  return children;
}

function PublicOnly({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <LoadingScreen />;
  if (user) return <Navigate to="/" replace />;
  return children;
}

export default function App() {
  return (
    <Routes>
      <Route path="/setup" element={<SetupPage />} />
      <Route path="/login" element={<PublicOnly><LoginPage /></PublicOnly>} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />

      <Route element={<Protected><AppLayout /></Protected>}>
        <Route index element={<DashboardPage />} />
        <Route path="employees" element={<Protected permissions={['EMPLOYEE_VIEW', 'EMPLOYEE_CREATE', 'EMPLOYEE_EDIT']}><EmployeesPage /></Protected>} />
        <Route path="employees/:id" element={<Protected permissions={['EMPLOYEE_VIEW', 'EMPLOYEE_EDIT']}><EmployeeDetailPage /></Protected>} />
        <Route path="time-leave" element={<Protected permissions={['ATTENDANCE_VIEW', 'ATTENDANCE_EDIT', 'LEAVE_VIEW', 'LEAVE_REQUEST', 'LEAVE_MANAGE', 'LEAVE_APPROVE', 'OVERTIME_VIEW', 'OVERTIME_REQUEST', 'OVERTIME_MANAGE']}><TimeLeavePage /></Protected>} />
        <Route path="attendance" element={<Navigate to="/time-leave?tab=attendance" replace />} />
        <Route path="leave" element={<Navigate to="/time-leave?tab=leave" replace />} />
        <Route path="overtime" element={<Navigate to="/time-leave?tab=overtime" replace />} />
        <Route path="salary" element={<Protected roles={['ADMIN', 'HR', 'PAYROLL_MANAGER']} permissions={['SALARY_VIEW', 'SALARY_EDIT']}><SalaryPage /></Protected>} />
        <Route path="payroll" element={<Protected permissions={['PAYROLL_VIEW', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE', 'PAYROLL_PAY', 'PAYROLL_LOCK', 'PAYSLIP_VIEW', 'PAYMENT_VIEW']}><PayrollPage /></Protected>} />
        <Route path="payroll-controls" element={<Protected permissions={['PAYROLL_CONFIG_VIEW', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE']}><PayrollControlsPage /></Protected>} />
        <Route path="configuration-changes" element={<Protected permissions={['TAX_RULES_MANAGE', 'TAX_RULES_REVIEW', 'STATUTORY_RULES_MANAGE', 'STATUTORY_RULES_REVIEW', 'SCHEME_ASSIGNMENTS_MANAGE', 'SCHEME_ASSIGNMENTS_REVIEW', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE']}><ConfigurationChangesPage /></Protected>} />
        <Route path="payslips" element={<Navigate to="/payroll?tab=payslips" replace />} />
        <Route path="reports" element={<Protected permissions={['REPORT_CREATE', 'REPORT_VIEW_OWN', 'REPORT_VIEW_ASSIGNED', 'REPORT_VIEW_ALL', 'REPORT_COMMENT', 'REPORT_UPDATE', 'REPORT_ASSIGN', 'REPORT_RESOLVE', 'REPORT_CLOSE']}><ReportsPage /></Protected>} />
        <Route path="reports-analytics" element={<Protected permissions={['ANALYTICS_VIEW', 'REPORT_EXPORT']}><ReportsAnalyticsPage /></Protected>} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="profile" element={<ProfilePage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="holidays" element={<Protected permissions={['HOLIDAY_VIEW', 'HOLIDAY_MANAGE']}><HolidaysPage /></Protected>} />
        <Route path="audit" element={<Protected permissions={['AUDIT_VIEW']}><AuditPage /></Protected>} />

        <Route path="admin" element={<Protected roles={['ADMIN']}><AdministrationPage /></Protected>} />
        <Route path="admin/account-limits" element={<Protected roles={['ADMIN']}><AccountLimitsPage /></Protected>} />
        <Route path="admin/company" element={<Protected roles={['ADMIN', 'PAYROLL_MANAGER']}><CompanyPage /></Protected>} />
        <Route path="admin/organization" element={<Protected roles={['ADMIN', 'HR']}><OrgPage /></Protected>} />
        <Route path="admin/users" element={<Protected roles={['ADMIN']}><UsersPage /></Protected>} />
        <Route path="admin/account-linking" element={<Protected roles={['ADMIN']}><AccountLinkRequestsPage /></Protected>} />
        <Route path="admin/profile-changes" element={<Protected roles={['ADMIN', 'HR']} permissions={['EMPLOYEE_EDIT']}><ProfileChangeRequestsPage /></Protected>} />
        <Route path="admin/permissions" element={<Protected roles={['ADMIN']}><PermissionsPage /></Protected>} />
        <Route path="admin/records" element={<Protected roles={['ADMIN']}><AuditPage /></Protected>} />
        <Route path="admin/tax-brackets" element={<Navigate to="/admin/payroll-setup" replace />} />
        <Route path="admin/payroll-setup" element={<Protected permissions={['PAYROLL_CONFIG_VIEW']}><PayrollSetupPage /></Protected>} />
        <Route path="admin/email" element={<Protected roles={['ADMIN']}><EmailDeliveryPage /></Protected>} />

        <Route path="users" element={<Navigate to="/admin/users" replace />} />
        <Route path="company" element={<Navigate to="/admin/company" replace />} />
        <Route path="account-limits" element={<Navigate to="/admin/account-limits" replace />} />
        <Route path="org" element={<Navigate to="/admin/organization" replace />} />
        <Route path="tax-brackets" element={<Navigate to="/admin/tax-brackets" replace />} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
