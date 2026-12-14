ALTER TABLE "PayrollRecord" ADD COLUMN "salarySnapshot" JSONB;
ALTER TABLE "PayrollRecord" ADD COLUMN "taxBracketSnapshot" JSONB;
ALTER TABLE "PayrollRecord" ADD COLUMN "statutorySnapshot" JSONB;
ALTER TABLE "PayrollRecord" ADD COLUMN "calculationSnapshot" JSONB;
