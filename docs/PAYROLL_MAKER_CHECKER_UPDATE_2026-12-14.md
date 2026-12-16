> Historical implementation note dated 2026-12-14. Current setup and database instructions are in `SETUP.md` and the 2026-12-15 hardening note. Do not follow old seed instructions against a database with company data.

# Payroll maker-checker controls — 14 December 2026

## Scope

This update separates payroll-configuration editing permissions from independent review permissions for income-tax rules, statutory SSF/EPF rules, employer contributions, and employee statutory scheme assignments.

## Permission codes

- `TAX_RULES_MANAGE` / `TAX_RULES_REVIEW`
- `STATUTORY_RULES_MANAGE` / `STATUTORY_RULES_REVIEW`
- `SCHEME_ASSIGNMENTS_MANAGE` / `SCHEME_ASSIGNMENTS_REVIEW`
- `EMPLOYER_CONTRIBUTIONS_MANAGE` / `EMPLOYER_CONTRIBUTIONS_REVIEW`

Payroll Managers receive the reviewer permissions by default. HR users may be granted editing permissions separately; reviewer permissions must be granted separately. Admin retains the platform's administrative permission bypass, but the maker-checker rule still prevents an Admin from reviewing their own creation or edit.

## Maker-checker behavior

The API records creator and last editor attribution. The creator or most recent editor cannot verify/activate the same tax, statutory, employer-contribution or employee-scheme record. The API enforces this even if a user manually calls the endpoint. New employee scheme assignments are always saved as `PENDING`; verification is a separate reviewer action.

Income tax rules now follow `DRAFT -> PENDING_REVIEW -> VERIFIED` or `DRAFT -> PENDING_REVIEW -> RETURNED -> DRAFT -> PENDING_REVIEW`. A return requires reviewer comments, notifies the original proposer, and keeps the rule inactive/unverified. The original proposer edits and resubmits. Only an independent reviewer can verify it, at which point it becomes active. Audit records are retained.

## Migration

Apply `backend/prisma/migrations/20261214180000_payroll_maker_checker/migration.sql` through the normal Prisma migration process. Then run the seed script to synchronize the permission catalogue and role defaults:

```bash
cd backend
npx prisma migrate deploy
npx prisma generate
```

The SQL migration also inserts the four reviewer permissions and grants them to the Payroll Manager role. The seed command is safe to rerun for these upserted permissions.

## Operational note

The migration backfills TaxBracket creator attribution from existing audit records where possible. Legacy rows with no creator audit record may have null creator attribution; new and edited records are fully attributed. Existing verified tax rules remain verified and immutable.

## Official rate monitor resources

The monitor now tracks specific official publication/category pages instead of relying on authority homepages alone:

- IRD: [Tax rates and incentives](https://ird.gov.np/category/taxrateincentives/), [Finance Acts](https://ird.gov.np/category/financeact/), and [Income Tax Acts](https://ird.gov.np/category/incometaxact/).
- SSF: [Acts and regulations](https://ssf.gov.np/list/act_regulation), [Contribution notice](https://ssf.gov.np/list/Information/notice-regarding-contribution-in-ssf), and [Rate notice](https://ssf.gov.np/list/Information/rate-list-20810413).
- EPF: [Regular contribution](https://epf.org.np/service/regular-contribution/) and [Acts and rules](https://epf.org.np/publication-category/acts-and-rules/).

The monitor hashes normalized visible text rather than raw HTML. It keeps one open review suggestion per source, updates that suggestion if the same source changes again, and retains consolidated older alerts as historical rows. The monitor still detects content changes only; it does not infer, verify or activate statutory percentages.
