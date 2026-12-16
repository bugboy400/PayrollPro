import test from 'node:test';
import assert from 'node:assert/strict';
import { getNotificationDestination } from '../../frontend/src/lib/notificationNavigation.js';

test('configuration and tax notifications route to their owning setup workflows', () => {
  assert.equal(getNotificationDestination({ type: 'CONFIGURATION_CHANGE_REVIEW' }, 'ADMIN'), '/configuration-changes');
  assert.equal(getNotificationDestination({ type: 'TAX_RULE_RETURNED' }, 'PAYROLL_MANAGER'), '/admin/payroll-setup');
  assert.equal(getNotificationDestination({ type: 'STATUTORY_RULE_VERIFIED' }, 'ADMIN'), '/admin/payroll-setup');
});

test('profile and account-link notifications respect the recipient role', () => {
  assert.equal(getNotificationDestination({ type: 'PROFILE_CHANGE' }, 'EMPLOYEE'), '/profile');
  assert.equal(getNotificationDestination({ type: 'PROFILE_CHANGE' }, 'HR'), '/admin/profile-changes');
  assert.equal(getNotificationDestination({ type: 'ACCOUNT_LINK_REQUEST' }, 'ADMIN'), '/admin/account-linking');
  assert.equal(getNotificationDestination({ type: 'ACCOUNT_LINK_REQUEST' }, 'EMPLOYEE'), '/profile');
});

test('payroll, deduction and report notifications route to their relevant areas', () => {
  assert.equal(getNotificationDestination({ type: 'PAYROLL' }, 'PAYROLL_MANAGER'), '/payroll');
  assert.equal(getNotificationDestination({ type: 'DEDUCTION_REVIEW' }, 'PAYROLL_MANAGER'), '/payroll-controls');
  assert.equal(getNotificationDestination({ type: 'REPORT_UPDATE' }, 'EMPLOYEE'), '/reports');
});

test('unknown notification types fall back to the notification center', () => {
  assert.equal(getNotificationDestination({ type: 'GENERAL_INFO' }, 'ADMIN'), '/notifications');
});
