# Backend source organization

This refactor keeps the existing Express and Prisma application model. It does not impose a new MVC architecture or change the API contract.

## Main entry points

- `src/server.js` creates the Express application, Prisma client, shared middleware, authentication and permission helpers, shared payroll/statutory helpers, and the server lifecycle.
- `src/app.js` continues to export the application and Prisma client for tests or embedding.
- `src/server-entry.js` remains the process entry point used by existing scripts.
- `src/routes/index.js` registers the route modules in their original registration order.

## Route modules

- `src/routes/system.js` — health, setup, company settings, permissions, and authentication.
- `src/routes/people.js` — dashboard, employees, profile changes, and employee-related endpoints.
- `src/routes/time-leave.js` — attendance, overtime, leave, holidays, and work schedules.
- `src/routes/salary-statutory.js` — salary changes and statutory configuration/enrollment.
- `src/routes/payroll-payments.js` — payroll processing, adjustments, deductions, payment batches, and payment lifecycle.
- `src/routes/payslips-tax.js` — payslips, payroll statements, contributions, and tax configuration.
- `src/routes/governance-reports.js` — configuration governance, users, reports, audit, notifications, and organization administration.

The route modules receive the shared application dependencies through an explicit context object created in `server.js`. Shared helper functions remain centralized so the refactor does not duplicate business rules or create circular imports.

## Existing modules retained

`src/lib/` and `src/services/` remain in place. Prisma schema, migrations, seed scripts, package manifests, lockfiles, tests, and environment configuration have not been redesigned or version-bumped.

## Compatibility note

All existing route registrations were extracted in the same relative order. The route paths, HTTP methods, middleware chains, and handler bodies were retained. No database migration or new runtime dependency is required for this organization change.
