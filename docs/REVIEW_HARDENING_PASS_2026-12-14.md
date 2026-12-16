# PayrollPro review and hardening pass — 14 December 2026

## Scope of this pass

This is an additive source update based on the uploaded `backend.zip`, `frontend.zip`, and `docs.zip`. Existing migrations and business records are not rewritten. A new migration is included:

- `20261214193000_review_lifecycle_and_worker_claims`

## Changes implemented

### 1. Maker-checker lifecycle consistency

- Statutory SSF/EPF rules now use `DRAFT -> PENDING_REVIEW -> VERIFIED` or `DRAFT -> PENDING_REVIEW -> RETURNED -> DRAFT -> PENDING_REVIEW`.
- Employer contribution rules now use the same submit, return-with-required-comments, edit/resubmit and independent verification lifecycle.
- Employee statutory scheme assignments now retain a separate review status, support reviewer return comments, and can be corrected/resubmitted by the original proposer.
- Reviewer endpoints reject the creator and latest editor even when that user has both manage and review permissions.
- Review/return actions write audit history and notify the proposer or reviewer queue.
- Existing active/verified statutory and employer-contribution records are backfilled as `VERIFIED`; existing pending scheme assignments are backfilled as `PENDING_REVIEW`.
- Income tax maker-checker workflow was already present in the uploaded source and remains in place.

### 2. Reports and concerns

- Concern list now supports status, priority, category, assigned-user, date-range and text-search filters.
- List results are paginated and include total counts.
- A permission-protected CSV export uses the same visibility and filter constraints.
- Every workflow status transition now requires an investigation note, preserving the decision context in the report update history.
- CSV cells beginning with spreadsheet formula characters are neutralized to reduce formula-injection risk.

### 3. Official rate monitor

- Visible-page text normalization removes common non-content elements (scripts, styles, navigation, headers/footers, forms, hidden markup, comments and invisible characters), decodes common/numeric HTML entities, collapses whitespace and bounds captured text.
- Per-source refreshes are serialized with a PostgreSQL transaction advisory lock.
- A nullable unique `openSourceId` key enforces at most one open suggestion per source while retaining unlimited historical rows.
- Existing duplicate open suggestions are retained as historical rows with `DUPLICATE_SUPERSEDED` status.
- The monitor still detects publication-page content changes only. It does not infer a tax/contribution percentage, validate legal applicability, or activate a rate.

### 4. Email worker concurrency

- Notifications are claimed with a compare-and-set database update and a per-worker claim token.
- Multiple backend instances should not concurrently claim the same pending email.
- A `SENDING` claim older than ten minutes is eligible for recovery after a worker crash.
- Claim ownership is checked again before success/failure state is written.
- Delivery remains at-least-once: if SMTP accepts a message and the process crashes before recording `SENT`, a recovered lease can cause a duplicate delivery. SMTP itself does not provide a general exactly-once guarantee.

### 5. Frontend changes

- Payroll Setup now exposes submit, return and verify actions for statutory rules and employer contributions.
- Employee scheme assignments display review state and return notes; the original proposer can correct and resubmit returned assignments.
- Reports & Concerns includes filters and authenticated CSV export.

## Validation performed in this source copy

- Backend test suite: **63 passed, 0 failed**.
- Backend JavaScript syntax: checked separately for every `.js` source/test file.
- Frontend JSX/TSX parse: **40 files parsed, 0 syntax errors** using the installed TypeScript parser.
- Full Vite production build: not run because dependency installation did not complete in this environment.
- Prisma schema validation/client generation: not run because Prisma CLI dependencies were unavailable after install timeout.
- PostgreSQL migration execution and database integration: not run; no PostgreSQL instance or user database was available.
- SMTP delivery and multi-process concurrency: not exercised against a live SMTP provider / multi-instance deployment.

## Still open — do not treat as implemented

### Payroll post-approval adjustment/reversal/replacement ledger

The existing application protects approved, paid and locked payroll records from destructive recalculation. This pass does not add the full adjustment lifecycle. A correct implementation must preserve original payroll snapshots, support independent approval, represent supplemental payments/recoveries, reconcile adjustments against payment history and contribution deposits, and show adjusted balances without overwriting historical payslips.

### Reusable employee deduction catalogue

The existing payroll calculation still uses deduction components stored in the salary structure. This pass does not add a separate deduction-rule catalogue and employee assignment lifecycle. That requires effective-dated rule definitions, employee-level assignments, independent authorization, proration, calculation snapshots, payslip breakdowns and controls against duplicate deductions.

### Further reports/concerns work

The current reports module has assignment history, status updates and comments, and this pass adds filtering/export. A configurable report designer, spreadsheet/PDF export, evidence retention/attachment access review, and formal investigation outcome templates remain future work.

## Deployment precautions

1. Back up the PostgreSQL database.
2. Test the full migration chain against a disposable PostgreSQL database created from the same starting migration state.
3. Run `npx prisma validate` and `npx prisma generate` with the project's locked dependencies.
4. Apply `npx prisma migrate deploy` only after migration testing and a backup.
5. Do not run `prisma migrate reset` against the existing company database.
6. Do not run the seed script as part of this migration unless separately reviewed; this pass does not require new permission codes.
7. Run the frontend production build and role-based browser regression tests before deployment.
