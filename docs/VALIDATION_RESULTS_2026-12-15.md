# Validation results — 2026-12-15 coordinated update

## Passed in this environment

- Backend JavaScript syntax check across all backend source and test files.
- `npm test`: 74 tests passed, 0 failed, 0 skipped.
- TypeScript parser JSX syntax validation across every frontend `.jsx` / `.tsx` file, including the new Configuration Changes page.
- Notification placement is configured globally at bottom-centre with differentiated success, error and loading durations.
- Added configuration change request API and UI source, with type-specific permissions, maker-checker enforcement, transactional approval, soft retirement and replacement drafts.
- Existing database migration files were preserved; the new change-request table is an additive migration.

## Not run / cannot be certified here

- `npx prisma validate` and `npx prisma generate`: dependency installation did not complete; Prisma CLI/client dependencies are unavailable in this environment.
- Applying migrations to PostgreSQL: no PostgreSQL server or disposable database was available.
- Frontend Vite production build: `npm run build` could not run because Vite was not installed after dependency installation timed out.
- Browser interaction and role-by-role UI regression.
- API integration tests for configuration change requests against PostgreSQL.
- SMTP connection, actual inbox delivery and two-live-instance concurrency testing.

## Required local acceptance tests before production

1. Back up the existing PostgreSQL database and keep the current project folder as rollback copy.
2. Run `npm ci`, `npx prisma validate`, and `npx prisma generate` in backend. Stop if validation fails.
3. Restore a copy of the current PostgreSQL backup to a disposable database and run `npx prisma migrate deploy` there.
4. Run backend `npm test` and frontend `npm ci && npm run build`.
5. Test a correction request and a retirement request for each supported type: tax band, statutory rule, statutory enrollment, deduction rule and deduction assignment. Confirm the maker cannot review their own request.
6. Confirm an approved correction creates a replacement draft and that the original module's normal verification is still required before payroll can use it. For a deduction-rule correction, verify copied employee assignments are individually reviewed.
7. Confirm retirement never physically deletes records and payroll history remains readable.
8. Test bulk statutory assignment, per-scheme explicit applicability outcomes, tax progressive bands, deductions authorization and recovery balances, compliance shared history, and failed payroll recovery.
9. Complete role-based browser testing for Admin, HR Manager, Payroll Manager and Employee.

Do not run seed or reset scripts against production/company data. This archive has not been applied to the user's live database.
