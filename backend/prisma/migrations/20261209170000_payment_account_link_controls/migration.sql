CREATE TYPE "PaymentMethod" AS ENUM ('BANK_TRANSFER', 'CASH', 'CHEQUE', 'OTHER');
CREATE TYPE "PaymentStatus" AS ENUM ('PROCESSING', 'EVIDENCE_SUBMITTED', 'VERIFIED', 'EMPLOYEE_CONFIRMED', 'DISPUTED', 'FAILED', 'REVERSED', 'RECONCILED');
CREATE TYPE "AccountLinkStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

CREATE TABLE "PaymentRecord" (
  "id" SERIAL NOT NULL,
  "payrollRecordId" INTEGER NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "method" "PaymentMethod" NOT NULL,
  "status" "PaymentStatus" NOT NULL DEFAULT 'PROCESSING',
  "paymentDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "transactionRef" TEXT,
  "payeeAccountLast4" TEXT,
  "notes" TEXT,
  "initiatedById" INTEGER NOT NULL,
  "verifiedById" INTEGER,
  "verifiedAt" TIMESTAMP(3),
  "confirmedById" INTEGER,
  "employeeConfirmedAt" TIMESTAMP(3),
  "reconciledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentRecord_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PaymentEvidence" (
  "id" SERIAL NOT NULL,
  "paymentId" INTEGER NOT NULL,
  "fileUrl" TEXT NOT NULL,
  "fileName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "uploadedById" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentEvidence_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PaymentEvent" (
  "id" SERIAL NOT NULL,
  "paymentId" INTEGER NOT NULL,
  "actorId" INTEGER NOT NULL,
  "action" TEXT NOT NULL,
  "fromStatus" "PaymentStatus",
  "toStatus" "PaymentStatus",
  "details" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentEvent_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PaymentDispute" (
  "id" SERIAL NOT NULL,
  "paymentId" INTEGER NOT NULL,
  "employeeId" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "resolution" TEXT,
  "reviewedById" INTEGER,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentDispute_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AccountLinkRequest" (
  "id" SERIAL NOT NULL,
  "requesterId" INTEGER NOT NULL,
  "employeeCode" TEXT NOT NULL,
  "reason" TEXT,
  "status" "AccountLinkStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedById" INTEGER,
  "reviewReason" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AccountLinkRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PaymentRecord_payrollRecordId_status_idx" ON "PaymentRecord"("payrollRecordId", "status");
CREATE INDEX "PaymentRecord_status_paymentDate_idx" ON "PaymentRecord"("status", "paymentDate");
CREATE INDEX "PaymentRecord_transactionRef_idx" ON "PaymentRecord"("transactionRef");
CREATE INDEX "PaymentEvidence_paymentId_idx" ON "PaymentEvidence"("paymentId");
CREATE INDEX "PaymentEvent_paymentId_createdAt_idx" ON "PaymentEvent"("paymentId", "createdAt");
CREATE INDEX "PaymentEvent_actorId_createdAt_idx" ON "PaymentEvent"("actorId", "createdAt");
CREATE INDEX "PaymentDispute_paymentId_status_idx" ON "PaymentDispute"("paymentId", "status");
CREATE INDEX "PaymentDispute_employeeId_status_idx" ON "PaymentDispute"("employeeId", "status");
CREATE INDEX "AccountLinkRequest_requesterId_status_idx" ON "AccountLinkRequest"("requesterId", "status");
CREATE INDEX "AccountLinkRequest_status_createdAt_idx" ON "AccountLinkRequest"("status", "createdAt");
CREATE INDEX "AccountLinkRequest_employeeCode_idx" ON "AccountLinkRequest"("employeeCode");

ALTER TABLE "PaymentRecord" ADD CONSTRAINT "PaymentRecord_payrollRecordId_fkey" FOREIGN KEY ("payrollRecordId") REFERENCES "PayrollRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentRecord" ADD CONSTRAINT "PaymentRecord_initiatedById_fkey" FOREIGN KEY ("initiatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentRecord" ADD CONSTRAINT "PaymentRecord_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PaymentRecord" ADD CONSTRAINT "PaymentRecord_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PaymentEvidence" ADD CONSTRAINT "PaymentEvidence_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "PaymentRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PaymentEvidence" ADD CONSTRAINT "PaymentEvidence_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentEvent" ADD CONSTRAINT "PaymentEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "PaymentRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PaymentEvent" ADD CONSTRAINT "PaymentEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "PaymentRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AccountLinkRequest" ADD CONSTRAINT "AccountLinkRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AccountLinkRequest" ADD CONSTRAINT "AccountLinkRequest_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
