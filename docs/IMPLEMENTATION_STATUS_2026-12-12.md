# PayrollPro implementation status — 12 December 2026

This source package is an additive development update based on `PayrollPro_Updated_2026-12-12.zip`. It does not reset the database, rewrite earlier migrations, include `.env`, `node_modules`, uploads, private payment evidence, or database backups.

## Implemented in this development update

### Payroll policy and salary basis
- Adds a company-wide default salary basis (`MONTHLY` or `ANNUAL`) and monthly pay frequency.
- Adds independent company switches for overtime, income tax, SSF and EPF.
- Adds an optional employee salary-basis override; a null employee setting inherits the company default.
- Annual basic salary and fixed allowances are converted to monthly values before calculating a monthly payroll period. Overtime rate remains an hourly rate.
- Payroll calculation snapshots record the salary basis, divisor, and policy switches used for the calculation.
- Employee tax declarations now support one record per employee per tax year, preserving prior-year declarations instead of overwriting them.
- Salary-change history now retains the complete previous and proposed salary values, not only the basic salary amount.
- Company Profile and Salary pages expose the corresponding controls.

### Statutory calculation safeguards
- Disabled SSF/EPF schemes are excluded from statutory enrollment checks and calculations.
- If both statutory schemes are disabled, no enrollment is required for the calculation; if one remains enabled, only that scheme is considered.
- Income-tax-off policy does not require verified tax brackets to run a payroll calculation.
- These switches do not delete or rewrite prior payroll or payment history.
- Statutory percentages remain administrator-configured and must be verified against official sources before activation. This software does not certify Nepal legal compliance.

### Work schedules and payroll working days
- Adds effective-dated company-wide and branch-specific weekly schedules.
- Adds API and Holiday Calendar UI to create schedules and archive them; schedules cannot overlap for the same branch scope.
- Payroll working-day calculations use the applicable schedule per employee branch and per date, including mid-period effective-date changes.
- One-off holidays are excluded from scheduled working days regardless of paid/unpaid status. Paid status remains relevant to payroll policy, not whether a day is a scheduled workday.
- If no custom schedule applies, the fallback is Monday–Friday.

### Payroll financial-history protection
- Payroll recalculation checks the period status and existing payment records before changing the period.
- Recalculation is blocked after HR/Admin approval, payment, or locking.
- Any payment record blocks destructive recalculation, including failed and reversed payment attempts; those records remain part of the financial audit history.
- A second payment-history check is performed inside the payroll-record replacement transaction before any existing records are deleted.
- Unit tests cover editable unapproved periods and protected approved/paid/failed/reversed cases.
- A dedicated adjustment/reversal workflow is still required for corrections; this safeguard does not pretend that workflow is already implemented.

### Action-attempt audit
- Every POST/PUT/PATCH/DELETE API request first creates a durable `PENDING` action-attempt row.
- If the initial audit insert fails, the mutation is blocked with HTTP 503.
- Completed requests are finalized with actor, response status and classified outcome; interrupted requests are marked failed (499).
- Request bodies, query strings, passwords, tokens and uploaded file contents are not stored in this audit layer.
- A finalization failure leaves the initial `PENDING` record for later investigation rather than pretending the action was audited successfully.

## Additive migration

`20261212120000_payroll_policy_controls` adds:
- `SalaryBasis` enum;
- company payroll policy columns;
- nullable per-employee salary basis;
- complete salary-change JSON snapshots;
- `WorkSchedule` table and indexes.

Do not edit or delete any earlier migration. Do not run `prisma migrate reset`.

## Validation performed in the isolated build environment

- Backend test suite: **26 passed, 0 failed**.
- `node --check` on all backend JavaScript files: passed.
- Prisma schema validation/client generation: not completed because package installation/Prisma CLI retrieval timed out in this environment.
- Frontend production build: not completed because frontend dependencies could not be installed in this environment.
- Database migration execution and end-to-end integration: not run; this environment is not connected to the user's PostgreSQL database.

## Still required before calling the project complete

This is not a production-ready or complete-project certification. Remaining work includes:
- Recurring holiday definitions, multi-day and branch-specific holidays, calendar views and export.
- Configurable earning/deduction component catalogue and employee assignments beyond the fixed basic/housing/transport/other fields.
- Full payroll correction, adjustment, reversal and replacement lifecycle after approval/payment; avoid destructive reprocessing of finalized records.
- More complete tax declaration evidence uploads and multi-year tax profile history.
- Full Reports & Concerns triage/investigation/decision history and assignment audit.
- Dynamic permission-aware report builder and exports across HR, time, payroll, payment, audit and performance data.
- Durable notification outbox/retry and actual email delivery.
- Additional account-linking, profile-change request and security workflows.
- Full frontend build, Prisma validation, migration test against a disposable PostgreSQL database, API integration tests and end-to-end regression tests.

## Local application steps — only after backing up the database

From `D:\PayrollPro\backend` in Windows CMD:

```bat
npm install
npx prisma validate
npx prisma generate
npx prisma migrate deploy
npm test
```

From `D:\PayrollPro\frontend`:

```bat
npm install
npm run build
```

Do not run `prisma migrate reset`, do not delete the database, and do not run seed scripts against the live company database as part of this update. Stop if validation or migration reports an error.

## Additional development pass — configurable salary components

The development copy now includes configurable employee-specific salary components in addition to the standard basic/housing/transport/other fields:

- Earnings and deductions can be added to the salary-change request as a JSON array (up to 30 entries).
- Each component has a name, type, amount, and optional `taxable` and `statutory` flags.
- Components are validated server-side and remain pending until the existing separate HR and Admin salary approvals are complete.
- Annual-basis component amounts are converted to monthly values by the payroll calculator.
- Earnings contribute to gross; deductions reduce net; taxable and statutory flags control the corresponding calculation bases.
- Component definitions and calculated amounts are retained in the salary/payroll snapshots.
- The Salary page includes an editor for these components.

New additive migration: `20261212130000_custom_salary_components` adds nullable JSONB `SalaryStructure.customComponents`. Existing employees remain valid and default to no additional components.

### Additional validation
- Backend test suite: **28 passed, 0 failed** after this development pass.
- `node --check` passed for backend server, payroll service, and audit middleware.
- Frontend production build could not be run in this environment: frontend dependency installation timed out and Vite was not available. Do not treat the frontend build as verified.
- Prisma CLI is unavailable in this environment; schema validation, client generation, and migration execution against PostgreSQL remain unverified.

This is still a development build, not a production-certified or legally compliant release. Remaining work includes complete correction/reversal lifecycle, full recurring holiday management, report triage/investigation history, durable notification outbox and email delivery, dynamic report builder/exports, and full database-backed integration/regression testing.

### Additional development pass — holiday calendar history

- Holidays now support a start and optional end date; multi-day ranges are expanded across the payroll period when calculating scheduled working days.
- The holiday API returns multi-day holidays overlapping the requested year, including ranges that begin in the previous year.
- Archiving a holiday now preserves its database record and audit history. Archived holidays are excluded from payroll working-day calculations and can be restored.
- Added focused tests for single-day, multi-day, and invalid holiday ranges.
- Backend test suite: **30 passed, 0 failed**.

New additive migrations:
- `20261212131000_multi_day_holidays`
- `20261212132000_archive_holidays`

Together with the custom salary-component migration, the development copy now contains 22 migrations in total. The new migrations have not been applied to the user's database in this environment.

### Additional pass — Company Calendar and branch scope

- Replaced the holiday list-only screen with a Company Calendar workspace supporting month, quarter and year views, date navigation, branch filtering, holiday type/status indicators, and CSV export.
- Added holiday create/edit/archive/restore controls, including company-wide or branch-specific scope and multi-day closures.
- Added branch relation to Holiday and removed the global unique-date constraint so different branches can have distinct holidays on the same date.
- Payroll working-day calculation now excludes company-wide holidays and only the employee's own branch holidays. Other branches' closures do not affect that employee's payable-day calculation.
- Holiday list API includes branch details and supports a branch filter while always including company-wide holidays.
- Renamed the navigation entry to Company Calendar.
- Overtime list API now includes employee identity fields. Overtime approval/rejection is restricted to HR and Admin at both API and UI levels; Payroll Manager may not approve by default.
- Added branch-holiday scope unit coverage.

New additive migration: `20261212150000_branch_scoped_holidays`.

Validation in this isolated source copy:
- Backend tests: **36 passed, 0 failed**.
- `node --check` for all backend JavaScript files: passed.
- Frontend production build: **not verified**; dependency installation timed out and Vite was unavailable.
- Prisma schema validation/client generation and PostgreSQL migration execution: **not verified** in this environment.

This remains a development update, not a completed or deployment-certified project. Other previously identified work remains open: employee profile-change request/review workflow; full payroll post-approval adjustment/reversal/replacement lifecycle; statutory effective-date overlap and rule version safeguards; report/concern end-to-end triage and audit; complete permission-aware dynamic report builder/export formats; notification outbox delivery/retry verification; broader end-to-end API/browser regression; and validation against the user's actual PostgreSQL database. Do not deploy this package until those items and the checks above are completed.

## Follow-up completion pass — profile approvals, task queues and payroll continuation

This follow-up adds an additive profile-change approval workflow:
- Employees submit proposed changes to their own personal profile through `POST /api/profile-change-requests`.
- Employees can view their own request history; HR/Admin users with `EMPLOYEE_EDIT` can view the pending queue.
- HR/Admin reviewers approve or reject; rejection requires a documented reason, and a requester cannot review their own request.
- Approved changes are applied transactionally. Submission, approval and rejection use the durable action-attempt middleware and explicit audit entries; notifications are sent to reviewers and the requester.
- Direct self-edit through `PATCH /api/employees/:id` is blocked. The profile page now submits a request and displays its status/history; HR/Admin have a review queue page.
- An additive migration creates `ProfileChangeRequest`; no existing employee data or migration is rewritten.

Queue and payroll usability corrections:
- Employee-owned pending leave, overtime and attendance requests now use separate `my*Requests` response fields rather than the same approval-task counters used by managers.
- HR/Admin pending profile-change requests are included in the work-queue count.
- A payroll period left in `PROCESSING` can be resumed by an authorized Payroll Manager by re-running the same period calculation. `LOCKED` periods remain read-only in the period actions UI.

Validation for this follow-up:
- `node --check` passed for every backend JavaScript source file.
- Backend test suite: **36 passed, 0 failed**.
- Frontend dependency installation timed out in this isolated environment, so the frontend production build was **not verified**.
- Prisma CLI/schema validation and migration execution were **not verified** in this environment. Apply the additive migration only after taking a database backup and validating the schema locally.

Still outstanding before release:
- Complete post-approval payroll adjustment/reversal/replacement accounting workflow (payment reversals exist, but this does not yet provide a full payroll-record adjustment ledger).
- Effective-date statutory-rule overlap edge cases and dedicated regression coverage.
- Full dynamic, permission-aware report builder and CSV/Excel/PDF export coverage.
- Complete Reports & Concerns workflow verification and end-to-end authorization tests.
- End-to-end tests for profile-change requests, notification delivery/retry, payroll resume and all database transactions.
- Frontend production build, Prisma validate/generate and migration testing against a disposable PostgreSQL database.

Do not treat this development package as production-ready. Do not run `prisma migrate reset` or seed against the live company database.

## Integrated issue-resolution update (2026-12-12)

This source update incorporates the following fixes based on the live application review:

- Payment evidence upload is restricted to the user who initiated that payment. HR remains able to inspect payment records/evidence but cannot upload or independently verify payments.
- Payment verification is a reciprocal, backend-enforced separation of duties: an Admin-initiated payment must be verified by a different Payroll Manager; a Payroll-Manager-initiated payment must be verified by a different Admin. HR is not a payment verifier.
- Payment verification is no longer blocked by the legacy HR-only `PAYMENT_VERIFY` role default for Payroll Managers; the endpoint applies the stricter role-pair rule directly.
- Payroll is no longer considered paid at evidence verification alone. Employee receipt confirmation is required before reconciliation, and only reconciled payment records count as settled for payroll-period payment completion.
- Payment ledger is grouped by payroll month. Evidence downloads use the authenticated API client rather than a direct unauthenticated browser link. Upload controls are shown only to the payment initiator.
- Payment verification, employee dispute, reversal, dispute resolution and reconciliation now use in-app forms rather than browser prompts. Reversal reason validation remains enforced by the backend.
- Notification center now supports unread/read filters, mark-all-as-read and category-based navigation to the relevant application area. Payroll navigation badge includes payment-verification tasks.
- Profile-change approvals use an in-app approval/rejection form rather than `window.prompt`.
- Holiday edit scrolls to a clearly titled, pre-populated editor; archive confirmation is in-app; archived records are revealed immediately after archiving and can be restored.
- Payroll Setup now embeds income-tax bands instead of exposing a separate Tax Brackets navigation item. Unverified tax drafts can be edited; verified rules remain immutable and must be superseded with a new effective-dated rule.
- Draft SSF/EPF statutory rules can be edited through a backend-protected draft-only endpoint. Active and superseded rules cannot be overwritten.
- Holiday date expansion uses UTC calendar-day arithmetic to avoid local-timezone offsets.
- Removed a frontend `console.error` from the attendance request loader in favor of the in-app toast error channel.

### Validation for this update

- Backend JavaScript syntax checks: passed.
- Backend automated tests: 38/38 passed, including new tests for reciprocal payment verification and employee-confirmation-before-reconciliation.
- Frontend production build: not verified in this environment because frontend dependency installation timed out and the npm cache did not contain all required packages. Run `npm run build` in the user's existing frontend installation after copying the update.
- No new Prisma schema migration is included in this update. It uses the two migrations already applied in the user's local database (`20261212150000_branch_scoped_holidays` and `20261212151000_profile_change_requests`).

### Still requires end-to-end validation / further implementation

- Browser-level testing of all changed workflows against the user's PostgreSQL database and all four roles.
- Inspection of the July 2026 calculation snapshot and company tax-policy switches to establish why its tax/SSF/PF were zero. The historical payslip must not be rewritten. The test tax rule previously created with a December 10, 2026 effective date cannot by itself explain July withholding; the July snapshot and fiscal-year rule coverage must be inspected.
- A full payroll adjustment/reversal/replacement ledger for corrections to already approved, paid or locked periods is not yet implemented. Locked periods remain read-only; do not edit their payroll records directly.
- Full reports builder/export coverage and complete end-to-end notification/email-outbox retry tests remain outstanding.
- Browser UI compilation and runtime checks remain necessary because this environment could not install frontend dependencies.
