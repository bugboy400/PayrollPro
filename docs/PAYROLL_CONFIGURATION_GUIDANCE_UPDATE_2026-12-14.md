> Historical implementation note dated 2026-12-14. Current setup and database instructions are in `SETUP.md` and the 2026-12-15 hardening note. Do not follow old seed instructions against a database with company data.

# Payroll configuration guidance update — 2026-12-14

## Included changes

- Added dedicated permissions for payroll configuration visibility, payroll service switches, tax rules, SSF/EPF rules, statutory scheme assignments, employer contributions, tax declaration review, compliance suggestion review, and contribution deposits.
- Payroll Manager receives the payroll-configuration permissions through the reference seed. Admin continues to receive all permissions. HR and other non-admin roles receive no new payroll-configuration access by default; Admin can grant individual permissions in Administration → Permissions.
- Added the Payroll Setup navigation item for users with `PAYROLL_CONFIG_VIEW` and changed the route to use the existing permission system.
- Added backend permission checks to configuration read/write/review routes. UI hiding is not the only access control.
- Added guided field descriptions and tax-band entry guidance. No current Nepal income-tax bands are prefilled.
- Added explicitly illustrative SSF and EPF draft templates. They remain drafts and require source verification and human activation.
- Added other-employer-contribution examples, calculation guidance, fixed-versus-percentage behavior, internal policy references, and a monthly estimate based on active employees with salary assigned.
- `OtherEmployerContributionRule.sourceUrl` is now optional when an internal `sourceReference` is supplied.
- Added a compliance-suggestion review endpoint and detail modal with source URL, detected/checked/changed timestamps, captured page text, reviewer notes, and a path to prefill a tax or statutory draft. The monitor still only detects page-content changes; it does not identify, verify, or activate numerical rates.
- Retained the daily source-check worker and all existing draft/verification safeguards.

## Other employee deductions limitation

This source version has a company-level enable/disable switch and a payroll-record `Other deductions` amount, but it does not yet contain a reusable employee-deduction rule catalogue. The update adds guidance explaining authorization, calculation details, dates and evidence; it does not pretend that the missing rule catalogue has been implemented.

## Apply to the local project

From the `backend` directory:

```bash
npx prisma migrate deploy
npx prisma generate
```

Then restart the backend and frontend. The seed uses upserts for permission records and Payroll Manager role defaults; it does not delete employees, users, salary structures or payroll history.

## Validation performed

- `node --check backend/src/server.js` — passed.
- `node --check backend/prisma/seed.js` — passed.
- Backend test suite — 46 passed, 0 failed.
- TypeScript parser JSX syntax checks for changed React files — passed.
- Full Vite production build and Prisma CLI validation were not run in this environment because dependency installation did not complete before timeout. Run the project's normal install/build and `npx prisma validate` locally after applying the ZIP.
