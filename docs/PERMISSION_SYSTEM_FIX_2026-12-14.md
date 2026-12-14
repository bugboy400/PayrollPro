# PayrollPro permission-system correction — 2026-12-14

## What was corrected

- Permission-controlled payroll processing, review-stage approval, locking, attendance review, leave approval, overtime management and payment actions no longer have conflicting hard-coded role allowlists. Effective backend permissions now authorize these actions.
- Payroll Manager's existing `ATTENDANCE_VIEW` default now provides organization-wide attendance visibility for payroll checks. Employee accounts remain restricted to their own attendance and payroll records.
- Attendance request history and pending review access now follow `ATTENDANCE_VIEW` / `ATTENDANCE_EDIT` rather than treating Payroll Manager as a self-only viewer.
- Payroll and payment record data scope is no longer hard-coded to only ADMIN, HR and PAYROLL_MANAGER. The API first checks the relevant payroll/payment permission; employee accounts remain self-scoped.
- Payroll workspace tabs and payment data loading are filtered by the actual permissions, avoiding failed `/api/payments` requests for users who only have payroll or payslip access.
- The Permissions page now lists payment capabilities and account-link review in their own groups, and labels whether access is from a role default, an explicit grant or an explicit revoke.

## Safeguards retained

- Employees remain restricted to their own payroll, attendance and payment data.
- Admin-only account, security and permission-administration capabilities remain Admin-only.
- Payroll still requires the separate Admin approval stage before payment initiation.
- Payment initiators cannot verify their own payments. Independent payment verification continues to require the designated opposite management role, as covered by the payment lifecycle tests.
- Salary-change approval retains its existing HR / Payroll Manager workflow.

## Deployment

No Prisma schema change or database migration is required for this correction. After replacing the project source, run `npm run seed` from `backend` to ensure the current permission registry and Payroll Manager role defaults are present, then restart the backend and frontend.

## Payroll Manager defaults and overrides

The existing Payroll Manager role defaults include payroll viewing/processing/payment/locking, salary viewing/editing, attendance viewing, leave viewing, overtime management and payroll-configuration capabilities. `PAYROLL_APPROVE` remains an explicit override rather than a default because the workflow retains a distinct review stage; if Admin explicitly grants it, the permission now authorizes the review-stage action. The final Admin approval stage remains Admin-only.
