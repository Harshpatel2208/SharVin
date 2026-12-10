ALTER TYPE "PaymentMethod" ADD VALUE 'neft';
ALTER TYPE "PaymentMethod" ADD VALUE 'rtgs';
ALTER TABLE "wholesaler_profiles" ADD COLUMN "bank_branch" TEXT, ADD COLUMN "upi_id" TEXT;
ALTER TABLE "payment_records" ADD COLUMN "direct_settlement_notes" TEXT, ADD COLUMN "direct_settlement_cycle" TEXT;
