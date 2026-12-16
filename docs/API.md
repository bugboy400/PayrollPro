# PayrollPro API

Base path: `/api`

## Authentication
- `POST /auth/login`
- `POST /auth/logout`
- `GET /auth/me`
- `POST /auth/change-password`
- `POST /auth/forgot-password`
- `POST /auth/reset-password`

JWTs are short-lived bearer tokens. Passwords are bcrypt hashes only. Reset tokens are stored as SHA-256 hashes, expire after 15 minutes and are single-use.

## Organization / employees
- `GET /employees?page=&limit=&q=`
- `GET /employees/:id`
- `POST /employees` — ADMIN/HR
- `PATCH /employees/:id` — ADMIN/HR
- `POST /employees/:id/photo`
- `GET /org/departments`
- `GET /org/designations?departmentId=`
- `GET /org/branches`

Employee directory search and pagination are server-side.

## Attendance
- `GET /attendance`
- `POST /attendance` — HR/ADMIN review/update
- `POST /attendance/check-in` — EMPLOYEE, server timestamp
- `POST /attendance/check-out` — EMPLOYEE, server timestamp

## Leave / holidays
- `GET /leave-types`
- `POST /leave-types` — HR
- `GET /leaves`
- `POST /leaves`
- `PATCH /leaves/:id` — HR
- `GET /leave-balances/me`
- `GET /holidays`
- `POST /holidays` — HR/ADMIN
- `PATCH /holidays/:id` — HR/ADMIN
- `DELETE /holidays/:id` — ADMIN

## Salary / payroll
- `GET /salary`
- `PUT /salary/:employeeId` — HR/PAYROLL_MANAGER
- `GET /payroll`
- `POST /payroll/process` — PAYROLL_MANAGER
- `POST /payroll/:id/hr-approve` — HR
- `POST /payroll/:id/admin-approve` — ADMIN
- `POST /payroll/:id/pay` — PAYROLL_MANAGER
- `POST /payroll/:id/lock` — PAYROLL_MANAGER
- `GET /payslips/:id`
- `GET /payslips/:id/pdf`
- `GET /reports/payroll.csv`
- `GET /tax-brackets`
- `POST /tax-brackets` — ADMIN
- `PATCH /tax-brackets/:id` — ADMIN

Payroll is calculated on the backend from the active salary, approved attendance, approved leave, holidays and active tax configuration. Unpaid leave is deducted from basic salary using the calculated working-day divisor.

## Performance
- `GET /performance/cycles`
- `POST /performance/cycles` — HR
- `POST /performance/goals` — HR
- `GET /performance/me`
- `POST /performance/reviews`
- `PATCH /performance/reviews/:id` — HR

## Users / governance
- `GET /users` — ADMIN/HR
- `POST /users` — ADMIN/HR, with HR restricted to EMPLOYEE accounts
- `PATCH /users/:id/status` — ADMIN/HR according to role scope
- `POST /users/:id/force-password-reset` — ADMIN
- `GET /notifications`
- `PATCH /notifications/:id/read`
- `GET /security/history`
- `GET /settings`
- `PATCH /settings` — `system`, `light`, `dark`
- `GET /audit` — ADMIN full scope, HR/Payroll Manager role scope

## Operational requirements
All protected endpoints enforce authorization server-side. Production errors are sanitized, rate limiting and Helmet are enabled, and graceful shutdown disconnects Prisma.

## 14 December 2026 hardening additions

- `POST /api/statutory/configs/:id/submit` submits a statutory rule for independent review.
- `POST /api/statutory/configs/:id/return` returns a submitted statutory rule with mandatory `returnNotes`.
- `POST /api/statutory/enrollments/:id/return` returns a submitted employee scheme assignment with mandatory `returnNotes`; the original proposer edits the returned assignment to resubmit it.
- `POST /api/other-employer-contribution-rules/:id/submit` and `/return` provide the same submission/return lifecycle for employer contribution rules. The existing `/verify` endpoint now accepts only submitted items and requires `{ "confirmed": true, "activate": true }` for activation.
- `GET /api/reports/concerns` accepts `q`, `status`, `priority`, `category`, `assignedToId`, `from`, `to`, `page`, and `pageSize`; it returns `{ rows, page, pageSize, total, totalPages }`.
- `GET /api/reports/concerns/export.csv` exports filtered concerns for users with `REPORT_EXPORT`, preserving report visibility scope.

See `REVIEW_HARDENING_PASS_2026-12-14.md` for migration, validation and remaining-work notes.

## Payroll adjustments, employee deductions and report builder (2026-12-15)

- `GET /api/payroll-adjustments`
- `GET /api/payroll-records/:id/adjustments`
- `POST /api/payroll-records/:id/adjustments`
- `POST /api/payroll-adjustments/:id/review`
- `POST /api/payroll-adjustments/:id/resubmit`
- `GET /api/deductions/rules`
- `POST /api/deductions/rules`
- `PATCH /api/deductions/rules/:id`
- `POST /api/deductions/rules/:id/submit`
- `POST /api/deductions/rules/:id/review`
- `GET /api/deductions/assignments`
- `POST /api/deductions/assignments`
- `PATCH /api/deductions/assignments/:id`
- `POST /api/deductions/assignments/:id/submit`
- `POST /api/deductions/assignments/:id/review`
- `POST /api/deductions/assignments/:id/resubmit`
- `GET /api/reports/builder/metadata`
- `POST /api/reports/builder/export`
- `GET /api/admin/email/status` (Admin only)
- `POST /api/admin/email/test` (Admin only)

See `POST_APPROVAL_ADJUSTMENTS_DEDUCTIONS_REPORTING_EMAIL_2026-12-15.md` for workflow, calculation and delivery semantics.
