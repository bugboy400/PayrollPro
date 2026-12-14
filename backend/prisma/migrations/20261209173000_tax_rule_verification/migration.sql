ALTER TABLE "TaxBracket" ADD COLUMN "effectiveTo" TIMESTAMP(3);
ALTER TABLE "TaxBracket" ADD COLUMN "fiscalYear" TEXT;
ALTER TABLE "TaxBracket" ADD COLUMN "authority" TEXT;
ALTER TABLE "TaxBracket" ADD COLUMN "sourceUrl" TEXT;
ALTER TABLE "TaxBracket" ADD COLUMN "isVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "TaxBracket" ADD COLUMN "verifiedAt" TIMESTAMP(3);
ALTER TABLE "TaxBracket" ADD COLUMN "verifiedById" INTEGER;
ALTER TABLE "TaxBracket" ADD CONSTRAINT "TaxBracket_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "TaxBracket_verifiedById_idx" ON "TaxBracket"("verifiedById");

CREATE INDEX "TaxBracket_effectiveTo_idx" ON "TaxBracket"("effectiveTo");
