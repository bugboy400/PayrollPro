# PayrollPro coordinated configuration and notification update

This update is an additive implementation tranche based on the December 15 complete project archive. It does not reset or delete the existing database.

## Included in this tranche

### Notifications
- Global toast placement is bottom-centre rather than top-right.
- Success, error and loading durations are differentiated.
- Login already presents a welcome heading in the dashboard's page content; it is not duplicated as a transient popup.
- Logout feedback uses the same global toast placement.

### Statutory assignments
- Added bulk assignment UI with employee search, department and designation filters, selection of all active employees, selection of all matching employees, and individual exclusions by unticking employees.
- Added `POST /api/statutory/enrollments/bulk`.
- A batch creates separate pending assignment records per employee, each with its own ID, audit entries, evidence reference/URL and shared batch ID.
- The endpoint reports employees skipped due to missing/inactive employees or overlapping assignments.
- Pending SSF and EPF assignments may coexist while awaiting review. A reviewer must resolve one as not applicable/exempt before the other can be approved as applicable. Two overlapping applicable schemes remain blocked.
- Payroll preflight now requires an explicit applicability outcome for every enabled scheme. If both SSF and EPF are enabled, each employee needs a verified outcome for both schemes (for example, SSF APPLICABLE and EPF NOT_APPLICABLE). Missing records are not treated as exemptions.

### Tax schedules
- Added a `taxCategory` key to tax bands and employee tax profiles.
- Bands can coexist for the same fiscal year when they belong to different category schedules; overlap checks are scoped to the same fiscal year and category.
- Payroll selects the verified schedule matching the employee's verified tax profile category and stores the category and selected bands in the payroll snapshot.
- Employee profile offers only categories that have an active, verified schedule for the selected fiscal year.
- No gender or marital-status category or rate is pre-populated. Configure only categories supported by the official tax law for that fiscal year.

### Employee deductions
- New deduction assignments require a stated authorization basis, reference and date.
- Optional supporting-document reference is stored on the assignment.
- Optional recovery balance caps total recurring recovery; the recovered amount is updated in the same payroll transaction as the deduction line.
- Legacy assignments without authorization reference/date are excluded from new payroll deductions until the evidence is completed. Review these rows before the next payroll.

### Compliance monitor
- Added a shared database-backed check history with timestamp, result, detected-change flag and checker identity.
- Source cards display clickable official links, last check result and recent shared history.
- Manual source creation normalizes URLs and avoids semantically duplicate entries; bootstrap remains idempotent.
- The monitor still detects page-content changes only and never automatically activates rates.

### Payroll recovery and fiscal-year correction
- Corrected Nepal fiscal-year conversion (Gregorian FY start 2026 maps to 2083/84).
- Added `FAILED` payroll period status, failure reason, processing start timestamp and processing claim token.
- A processing error is marked recoverable only if no payroll records or payment records exist.
- Stale processing runs can be recovered after 15 minutes only after checking that no payroll records, payment records or contribution deposits exist.
- A failed empty run can be retried or cancelled back to DRAFT. Periods with financial history cannot be deleted or automatically recalculated.
- The claim token prevents a recovered worker from writing after its claim has been invalidated.

## New additive migrations

Run these in timestamp order using `prisma migrate deploy`:

- `20261215150000_bulk_assignments_and_payroll_recovery`
- `20261215153000_compliance_shared_check_history`
- `20261215160000_tax_schedule_categories`
- `20261215163000_payroll_processing_claims`
- `20261215170000_deduction_authorization_and_balances`
- `20261215171000_statutory_assignment_evidence`

First run `npx prisma validate`; stop if it reports an error. Then run `npx prisma generate` and only then `npx prisma migrate deploy`.

Do not use `prisma migrate reset`, do not delete migration folders, and do not run demo/seed scripts against the existing database.

## Verification performed in the working environment

- Backend JavaScript syntax check: passed.
- Frontend JSX syntax transpilation check for changed pages: passed.
- Backend unit tests: 74 passed, 0 failed.
- Frontend production build: not run because dependency installation timed out in this environment.
- Prisma schema validation / client generation: not run because the Prisma CLI package was not available offline in this environment.
- Live PostgreSQL migration and UI end-to-end verification: not run; this package has not been connected to the user's local database.

## Remaining work before calling the broader request complete

This tranche does not yet implement the full versioned correction and approval-based retirement/deletion request lifecycle across every configuration type. In particular, verified statutory enrollment corrections, tax-band superseding versions, deduction-rule/assignment retirement, and a unified configuration change-request interface still require a separate integration pass. Existing statutory rule and tax/deduction maker-checker workflows remain in place; this update does not bypass them.

It also does not add binary document uploads for deduction/statutory authorization; it stores references/URLs. Add secure upload handling and access control before storing sensitive consent or loan documents directly.

## Configuration correction and retirement workflow (additional implementation)

The application now exposes **Payroll Controls → Configuration Changes** and these authenticated API routes:

- `GET /api/configuration-changes` — shared request history for configuration types the user can manage or review.
- `POST /api/configuration-changes` — submit `CORRECT` or `RETIRE` request with an entity type, record ID and reason.
- `POST /api/configuration-changes/:id/review` — independently `APPROVE`, `RETURN` or `REJECT` a request.

Supported entity types are `TAX_BRACKET`, `STATUTORY_CONFIG`, `STATUTORY_ENROLLMENT`, `EMPLOYEE_DEDUCTION_RULE`, and `EMPLOYEE_DEDUCTION_ASSIGNMENT`. The API uses the existing type-specific maker and reviewer permissions and prevents the requester from reviewing their own request.

An approved correction creates a replacement **draft** record and retires/supersedes the previous active record in the same database transaction. The replacement must still pass its normal module-specific submit and verification workflow before payroll can use it. When a deduction rule is corrected, active employee assignments are copied as individual pending drafts and must each be reviewed again. An approved retirement is a soft retirement; no physical delete occurs. Payroll references and historical audit records remain intact.

The UI is a centralized request console. Makers currently enter the existing record ID and a JSON object containing only the editable fields for that entity type. Direct inline Edit/Delete buttons have not yet been added to every configuration table. For safety, this console does not expose hard deletion.

New additive migration: `20261215180000_configuration_change_requests`.

### Important operational effect

Approval of a correction retires the previous active configuration immediately and creates a replacement draft. Payroll preflight will therefore block affected processing until the replacement completes its normal verification workflow. This intentionally fails closed rather than silently continuing with a configuration the organization has identified as incorrect.
