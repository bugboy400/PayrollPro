# Payroll payments, reports and notifications update — 2026-12-12

## Payroll payments
- Payment records are retained as financial history; reversal changes status and appends a PaymentEvent rather than deleting the original record.
- Reversal requires an independent HR/Admin reviewer, a reason, and (for reconciled payments) a bank reversal reference.
- Failed/reversed payments do not count toward covered balance. The outstanding balance can be initiated as a new payment record, including after a payroll period has been locked.
- Batch and individual payment initiation use serializable transactions to reduce concurrent overpayment risk.
- Reconciliation requires a bank reference, prevents reuse of a reference on another settled payment, and preserves the original transfer reference.
- Dispute outcomes are recorded as confirmed, failed, or replacement-required. Confirmed outcomes record the reviewer as verifier.
- Employee confirmation and disputes remain separate from employer verification; silence is not treated as confirmation.

## Reports & Concerns
- Assignment/unassignment requires a documented reason.
- Every assignment change creates an append-only ReportAssignmentHistory row in the same transaction as the report update.
- Assignment history is visible to HR/Admin reviewers only; confidential report access remains restricted by existing visibility rules.
- Reopening a finalized report remains Admin-only and reason-required.

## Email notification delivery
- Notifications respect in-app and email preferences independently.
- Email-enabled notifications are persisted with PENDING delivery state before delivery.
- A background worker sends queued notifications when SMTP is configured.
- Failures are retried with exponential backoff; after eight attempts the item is marked FAILED and retains the last error.
- Email delivery is non-blocking for the underlying HR/payroll operation.
- Configure SMTP in backend `.env` using `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM`.
- No SMTP credentials are included. Without SMTP configuration, email remains queued and is not delivered.

## Database migration
New migration: `20261212140000_notification_email_outbox_report_assignment_history`.
It adds email delivery/retry fields to Notification and creates ReportAssignmentHistory. Apply with `npx prisma migrate deploy` after reviewing the migration and taking a database backup.

## Validation status
- Backend test suite: 35 passed, 0 failed.
- Backend JavaScript syntax checks: run before packaging.
- Prisma validation and frontend production build could not be completed in the isolated packaging environment because the Prisma CLI and Vite executable were unavailable and dependency installation timed out.
- Live SMTP delivery and real PostgreSQL integration tests require configured infrastructure and have not been claimed as verified.
