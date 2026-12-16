# PayrollPro — Chat 18 coordinated implementation

This package is a coordinated update to the latest Eval17/18 project source. It includes the previously discussed payroll setup fixes plus the requested tax/statutory lifecycle, Company Profile cleanup, Performance retirement and notification popover behavior.

## Main changes

### Income tax schedules
- Complete progressive annual schedules are created, edited, submitted and independently verified as one unit.
- Gender and marital-status eligibility filters remain available for flexibility. The current general schedule should use `ANY` gender and `ANY` marital status when one rate set applies to everyone; the filters do not invent different tax rates.
- Validation requires a zero starting band, contiguous non-overlapping bands and one open-ended final band.
- A correction to a verified schedule creates a new complete schedule version. The prior version remains available in history and is hidden from the default current-schedule view after it is superseded. Use **Show version history** to inspect and correct an older version.
- An unverified draft/returned schedule can be deleted by its original proposer. A verified schedule is retired only through an independently reviewed Configuration Change request; it is not physically erased.

### Progressive payroll tax and salary basis
- Payroll tax is calculated progressively by marginal band, not by applying one bracket rate to all income.
- The payroll service annualizes taxable income using actual year-to-date taxable income plus projected remaining payroll periods, calculates annual tax, credits prior withholding, and distributes the remaining liability over the remaining periods.
- Salary basis is explicit at the salary-component level (monthly or annual). The company default is now managed in Payroll Setup; annual components are divided by 12 for monthly payroll.
- Calculation snapshots retain salary basis, annual taxable income/liability, year-to-date withholding, selected schedule bands and payroll policy values.

### Statutory and employer-contribution rules
- Unverified statutory drafts/returned rules can be edited or deleted by their original proposer.
- Verified statutory rules can be corrected by requesting a new version through Configuration Changes. The existing verified rule stays active until the replacement passes its own independent verification and activation.
- Retirement of a verified statutory rule or employee statutory assignment requires an independent Configuration Change approval. Verified history is retained.
- Employee statutory assignments can request correction or retirement through the same approval workflow. Existing single-applicable-scheme overlap checks and bulk assignment review are retained.
- Verified other employer-contribution rules now use the same independent correction/retirement request flow. The direct retirement endpoint is blocked to prevent bypassing review.

### Company Profile, Payroll Setup and payroll operations
- Removed duplicate payroll policy controls from Company Profile. Salary basis, overtime and payroll service switches are managed in Payroll Setup.
- Company Profile remains for company identity, fiscal-year and payslip details.
- Renamed the navigation/page heading **Payroll Controls** to **Payroll Adjustments & Deductions**. It remains the operational area for post-payroll adjustments, reversals, recoveries and authorized employee deductions.
- Configuration Changes is the independent approval inbox/history for correcting or retiring verified configuration; it is separate from operational payroll adjustments.

### Performance module retirement
- Removed Performance from navigation, frontend routes, employee dashboard summaries, reports and permission catalogs/seeds.
- Disabled the old Performance API namespace.
- Added migration `20261216120000_remove_performance_module`, which deletes Performance-only permission assignments and drops `PerformanceReview`, `EmployeeKPI`, `PerformanceGoal`, `PerformanceCycle` and `PerformanceStatus`.
- Performance-specific data is destructive and cannot be recovered from the live database after migration unless restored from backup. Unrelated employees, payroll, HR records and general audit history are retained.

### Notifications
- The header bell opens an anchored notification popover without leaving the current page.
- Clicking outside or pressing Escape closes it; clicking the bell toggles it.
- It shows recent notifications, unread state and timestamps.
- Clicking a notification marks it read and navigates to the owning PayrollPro area based on notification type and user role.
- **Mark all read** updates notifications for the signed-in user. **Show all notifications** opens the full Notifications page, which also supports filters and individual read actions.

### Other carried-forward fixes
- Authenticated API rate limiting is bucketed by user rather than shared office/NAT IP, with separate read/write ceilings; unauthenticated traffic remains IP-limited.
- The automatic official compliance-rate monitor and its scheduled refresh path/UI are removed. Official rates must be checked and entered with a source and effective date.
- Statutory bulk assignments, deduction authorization/recovery workflows, payroll processing recovery and payment lifecycle safeguards from the prior Eval17/18 source are retained.
- Nepal/Indian digit grouping is retained for display; stored/calculated numbers remain numeric.

## Validation performed in the packaging environment

- Backend automated tests: **83 passed, 0 failed** (`npm test`).
- Backend JavaScript syntax checks: passed for `server.js`, `seed.js` and `seed.demo.js`.
- Frontend JSX/JavaScript parse checks: **45 files, 0 parse errors**.
- Notification destination checks: **6 passed**.
- Prisma CLI `format` / `validate` / client generation: **not run** because the Prisma package could not be installed in this environment (npm registry request timed out).
- Vite production build: **not run** because frontend dependencies were not installed.
- PostgreSQL migration/integration tests and a 100-user concurrency/load test: **not run**. User-based rate limiting is a code-level improvement, not proof of measured 100-user capacity. Multi-instance deployments need a shared rate-limit store.


## Payroll run lifecycle update

The current package includes the additional payroll run lifecycle changes documented in [PAYROLL_RUN_LIFECYCLE_UPDATE.md](PAYROLL_RUN_LIFECYCLE_UPDATE.md): Draft/Failed deletion with financial-history protection, separate Retry and Reprocess actions, failed-run cancellation, exact-period display, and atomic processing claims for concurrent requests. This update makes no Prisma schema changes and adds no migration.

## Windows installation

1. Stop backend and frontend terminals with `Ctrl+C`.
2. Keep a copy of your current `D:\PayrollPro` folder and a fresh PostgreSQL backup.
3. Extract this ZIP to a temporary folder, for example `D:\PayrollPro_Chat18_Update`.
4. Copy the extracted `PayrollPro` source into the existing `D:\PayrollPro` folder without deleting `.env`, `.env.local`, `node_modules`, uploads or private uploads. Example:

```cmd
robocopy "D:\PayrollPro_Chat18_Update\PayrollPro" "D:\PayrollPro" /E /XD node_modules .git
```

5. Because `robocopy /E` does not delete files removed from the new source, remove the old unused Performance page if it still exists:

```cmd
del "D:\PayrollPro\frontend\src\pages\shared\PerformancePage.jsx"
```

Do not overwrite your existing `backend\.env` or `frontend\.env` files. The ZIP does not contain secrets or `node_modules`.

## Validate and migrate

Run in Command Prompt:

```cmd
cd /d D:\PayrollPro\backend
npx prisma format
npx prisma validate
npx prisma generate
```

If all three succeed, create a fresh backup before migration. Example for PostgreSQL 18:

```cmd
"C:\Program Files\PostgreSQL\18\bin\pg_dump.exe" -Fc -h localhost -p 5432 -U postgres -d payrollpro -f "D:\PayrollPro\payrollpro_before_chat18_update.dump"
```

Then deploy migrations:

```cmd
npx prisma migrate deploy
```

This package includes these additional migrations beyond the earlier deployed baseline:

- `20261215210000_tax_schedule_eligibility_and_versions`
- `20261215213000_configuration_change_resubmission`
- `20261216120000_remove_performance_module`

The Performance migration is destructive only to Performance module data/permissions. Do not continue if Prisma validation or migration reports an error. Do not run `prisma migrate reset`, `prisma db push`, or manually edit `_prisma_migrations`.

## Run

Backend terminal:

```cmd
cd /d D:\PayrollPro\backend
npm test
npm run dev
```

Frontend terminal:

```cmd
cd /d D:\PayrollPro\frontend
npm run build
npm run dev
```

Open `http://localhost:5173/` and hard-refresh with `Ctrl+Shift+R`.

## Important configuration notes

- Do not treat illustrative SSF/EPF rates or example tax bands as verified law. Confirm the official authority, coverage, contribution base, eligibility and effective dates before activating rules.
- Keep the current general tax schedule as `ANY` gender / `ANY` marital status when the same rates apply to all employees. Retain the filters for future legally supported distinctions.
- Do not physically delete verified rules or processed payroll snapshots. Retire/supersede verified rules through independent approval so historical payroll can still identify the rule version it used.
- No production claim is made for 100+ concurrent users until a staging load test is run against the actual PostgreSQL deployment.
