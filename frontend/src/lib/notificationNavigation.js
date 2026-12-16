/** Resolve a notification to the owning PayrollPro workspace area. */
export function getNotificationDestination(notification = {}, role = '') {
  const type = String(notification.type || '').toUpperCase();
  const title = String(notification.title || '').toLowerCase();
  const userRole = String(role || '').toUpperCase();

  if (/CONFIGURATION_CHANGE/.test(type)) return '/configuration-changes';
  if (/ACCOUNT_LINK/.test(type)) return userRole === 'ADMIN' ? '/admin/account-linking' : '/profile';
  if (/TAX_PROFILE/.test(type)) return userRole === 'EMPLOYEE' ? '/profile' : '/admin/payroll-setup';
  if (/TAX_RULE|STATUTORY_RULE|SCHEME_ASSIGNMENT|EMPLOYER_CONTRIBUTION/.test(type)) return '/admin/payroll-setup';
  if (/DEDUCTION/.test(type) || title.includes('adjustment')) return '/payroll-controls';
  if (/PAYMENT|PAYROLL/.test(type)) return '/payroll';
  if (/PROFILE/.test(type)) return ['ADMIN', 'HR'].includes(userRole) ? '/admin/profile-changes' : '/profile';
  if (/REPORT/.test(type)) return '/reports';
  if (/SECURITY/.test(type)) return '/settings';
  return '/notifications';
}
