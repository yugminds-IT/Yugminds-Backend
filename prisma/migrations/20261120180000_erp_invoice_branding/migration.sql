-- Company logo + buyer contact/PAN on invoices (all nullable, no data change)
ALTER TABLE "ErpSettings" ADD COLUMN "logo" TEXT;
ALTER TABLE "ErpSchool" ADD COLUMN "billingEmail" TEXT, ADD COLUMN "billingPhone" TEXT, ADD COLUMN "pan" TEXT;
ALTER TABLE "ErpSalesDoc" ADD COLUMN "buyerEmail" TEXT, ADD COLUMN "buyerPhone" TEXT, ADD COLUMN "buyerPan" TEXT;
