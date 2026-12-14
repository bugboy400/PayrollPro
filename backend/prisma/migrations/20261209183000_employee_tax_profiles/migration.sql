CREATE TYPE "TaxProfileStatus" AS ENUM ('PENDING', 'VERIFIED', 'REJECTED');
CREATE TABLE "EmployeeTaxProfile" (
  "id" SERIAL NOT NULL,
  "employeeId" INTEGER NOT NULL,
  "panNumber" TEXT,
  "taxYear" TEXT NOT NULL,
  "previousTaxableIncome" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "previousTaxWithheld" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declarationNotes" TEXT,
  "status" "TaxProfileStatus" NOT NULL DEFAULT 'PENDING',
  "reviewReason" TEXT,
  "verifiedById" INTEGER,
  "verifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EmployeeTaxProfile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EmployeeTaxProfile_employeeId_key" ON "EmployeeTaxProfile"("employeeId");
CREATE INDEX "EmployeeTaxProfile_status_taxYear_idx" ON "EmployeeTaxProfile"("status", "taxYear");
CREATE INDEX "EmployeeTaxProfile_verifiedById_idx" ON "EmployeeTaxProfile"("verifiedById");
ALTER TABLE "EmployeeTaxProfile" ADD CONSTRAINT "EmployeeTaxProfile_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeTaxProfile" ADD CONSTRAINT "EmployeeTaxProfile_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
