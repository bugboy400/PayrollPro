# PayrollPro payroll, statutory and statement update

## Included in this update

- Employee PDF statement defaults: `period=custom`, sections `salary,tax,ssf,pf,other,payments`, and `recorded=recorded` only. Custom date range is required. Employee accounts are restricted to their own linked employee record.
- PDF statement includes persisted salary figures, tax, employee/employer SSF and PF, other deductions, other employer contributions, salary payment transactions, and recorded contribution deposit entries. Initiated salary payments are not represented as statutory deposits.
- Employee self-service includes a contribution history table and PDF export. Employee contribution and employer contribution amounts are separate.
- Company is the employer. Employer contributions are additional company costs and are not deducted from the employee's net salary. HR/Payroll Manager/Admin are system operators, not the employer.
- Verified SSF/EPF rules calculate employee and employer percentages against each employee's configured eligible contribution base. Existing SSF/EPF employee applicability controls remain in force; both schemes are not indiscriminately applied.
- Added an employer-side contribution rule model supporting percentage-of-basic/allowances/gross and fixed monthly amount per employee. Rules start inactive and unverified; Admin or Payroll Manager must review and activate them.
- Added payroll contribution ledger rows with scheme, employee/employer rates and amounts, contribution base, rule version and snapshot. Payroll deductions are marked deducted after the period's employee salary payments are fully settled. Separate remittance entries record pending/deposited status, date, authority, transaction reference and evidence URL.
- Added Admin/Payroll Manager screens for other employer contribution rules, contribution deposits, and rate-source review.
- Official rate-source monitor initializes IRD, SSF and EPF sources and checks them daily. When official page content changes, it creates a review suggestion and retains a text excerpt/hash/source URL. It does not attempt to guess or auto-activate numeric rates; a human must verify the actual publication, rates, eligibility and effective dates before editing/activating a rule.
- Added independent `basicSalaryBasis` and `allowancesSalaryBasis`. Existing salary rows retain their old behavior by migrating both new basis fields from the previous `salaryBasis`. New salary structures can use annual basic with monthly allowances. Custom components may specify their own `salaryBasis`.
- Existing company service switches remain: disabling a service stops its future calculations and does not delete finalized historical records.

## New API routes

- `GET /api/payroll-contributions` — employee own-only contribution history; management can view organization or selected employee history.
- `POST /api/payroll-contributions/:id/deposits` — record a pending or confirmed remittance.
- `POST /api/contribution-deposits/:id/confirm` — confirm an earlier pending deposit with actual date/reference.
- `GET/POST/PATCH /api/other-employer-contribution-rules` — manage other employer contribution rules.
- `POST /api/other-employer-contribution-rules/:id/verify` — verify and optionally activate a rule.
- `GET /api/compliance/rate-sources`, `POST /api/compliance/rate-sources/bootstrap`, `POST /api/compliance/rate-sources/refresh`, `GET /api/compliance/rate-suggestions` — official-source monitoring and review queue.

## Database migrations

Apply migrations in order using `npx prisma migrate deploy`. The prior `20261214090000_payroll_service_switches` migration is included for completeness. The new `20261214103000_compliance_contribution_ledger` migration adds component salary bases, employer-other contribution totals, contribution/remittance ledger tables and official-source monitoring tables. It preserves old salary basis semantics when copying the legacy basis to the new fields.

Then run `npx prisma generate`.

## Important compliance limitation

The source monitor detects publication-page changes; it does not reliably parse statutory tables into verified rates. Do not treat a detected page change as a rate change. No tax or SSF/EPF numeric rates are seeded by this package. The Admin/Payroll Manager must compare the official publication, enter exact thresholds/rates and effective dates, verify eligibility/exemptions, and activate a version. In particular, any FY-specific tax exception must be represented explicitly in the verified tax configuration before production use.

## Validation performed

- `node --check backend/src/server.js` passed.
- `node --check backend/src/services/payroll.js` passed.
- Backend test suite: 41 tests passed, including mixed annual-basic/monthly-allowance normalization and employer contribution separation.
- Prisma CLI validation and frontend production build were not run in this environment because the Prisma/Vite executables were not available in the extracted project dependencies. Run Prisma validation/generation and the frontend build locally before production use.

## Apply

1. Back up your current project and PostgreSQL database.
2. Copy the contents of the changed-files package into the matching project paths (overwrite those files).
3. From `backend`, run `npx prisma migrate deploy`, `npx prisma generate`, and `npm test`.
4. From `frontend`, run `npm install` if needed and `npm run build`.
5. Restart backend and frontend. Open Payroll & Compliance Setup, review service switches and statutory rules, then check official rate sources.
6. Do not process live payroll until verified tax/statutory rules and employee scheme applicability have been reviewed.

## Application-wide validation and Nepal number-format update (2026-12-14)

### Shared validation architecture
- Added `backend/src/lib/validation.js` for normalized email validation, common email-domain typo rejection (including `.commm`), Nepal mobile normalization, 9-digit PAN validation, positive/non-negative amount checks, percentage bounds, strict calendar dates, date ranges, employee-code format, bank-account-number format, request string trimming, and text-length checks.
- Added `frontend/src/lib/format.js` for consistent Nepali/Indian comma grouping with English digits (`NPR 1,00,000.00`) and matching client-side email/phone/PAN validation.
- API request strings are trimmed and NUL characters removed; text fields over 10,000 characters are rejected. React escapes rendered text; do not treat this as a substitute for context-aware escaping in any future HTML output.

### Integrated checks
- Email: setup, user creation, employee creation/edit and login validate and normalize addresses. Duplicate employee/user emails are checked case-insensitively. Login now requires the account's activation timestamp (activation link sent to the mailbox) before creating a session.
- User administration: shows account state separately from email verification state, allows Admins to correct an account email, and offers Admin-only resend of an activation flow. Changing an email deactivates the account, revokes existing sessions, invalidates older activation links, synchronizes a linked employee email and requires verification of the new mailbox before sign-in.
- Phone: Nepal mobile numbers are accepted in local 10-digit or +977 format and normalized to +977; malformed values are rejected.
- PAN: exact 9-digit format and cross-employee duplicate check on employee tax declarations. Prior-employer income and withholding must be non-negative and withholding cannot exceed declared taxable income.
- Salary: amounts are bounded and non-negative; active salary structure proposals require positive basic salary.
- Tax rules: percentage bounds, non-negative annual bands, effective dates and active band overlap are checked on create and update.
- Statutory and other employer rules: percentage, amount and effective date ranges are checked.
- Dates: strict calendar-date and date-range checks added to employee and leave workflows, salary effective dates, tax/statutory/contribution configuration and payment/deposit dates.
- Attendance: check-out must occur after check-in; existing duplicate/pending check-in and check-out protections remain.
- Leave: overlapping pending/approved requests are blocked; paid leave requires a configured balance and cannot exceed remaining balance. Unpaid leave does not consume paid balance.
- Payroll: duplicate processing requests for an already PROCESSING year/month are rejected. Payroll period uniqueness remains enforced by the database's existing year/month key.
- Contributions: deposits must be positive, cannot exceed outstanding amounts, duplicate transaction references are rejected, and a deposit date is required/validated for confirmed deposits.
- Uploads: existing size and MIME allow-lists are retained; uploaded file signatures are now checked for PDF/JPEG/PNG/WebP before records are saved.
- Employee IDs: generated codes are checked against the project's department-sequence-initials format; the existing database unique constraint remains authoritative.

### Display integration
- Shared Nepal/Indian grouping with English digits is used for dashboard, salary, employee detail, payroll, tax setup, contribution ledger and payslip amounts.
- Amounts remain numeric internally; formatting is display-only.
- Small-font guidance text was added to email, phone, PAN/tax and Nepal statutory setup sections.

### Scope notes / limitations
- The current Prisma schema has no employee bank-account fields or bank-details form. A reusable bank-account-number validator is included, but no bank details are stored or displayed; adding a bank-details feature requires a separate protected data model, access controls and migration.
- Email syntax validation cannot prove that a mailbox or arbitrary domain exists. Mailbox ownership is verified by the existing activation-link flow; delivery still depends on SMTP configuration.
- A fixed list of common typo TLDs is blocked (including `.commm`); this is not a live DNS/registry lookup.
- Contribution transaction-reference duplicate checks are application-level checks. For strict cross-request concurrency guarantees, a future migration should add a partial unique database index after checking existing records for duplicate references.
- Paid leave requests now require an existing yearly leave-balance row. HR must configure balances before employees can request paid leave.
- Frontend dependency installation timed out in this environment, so a Vite production build could not be run. All 40 frontend JS/JSX files passed TypeScript parser/transpilation syntax checks. Backend syntax checks and automated tests passed.
