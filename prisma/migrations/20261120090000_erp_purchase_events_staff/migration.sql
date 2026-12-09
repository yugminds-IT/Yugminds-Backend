-- CreateEnum
CREATE TYPE "ErpPoStatus" AS ENUM ('DRAFT', 'ORDERED', 'PARTIAL', 'RECEIVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ErpBillStatus" AS ENUM ('OPEN', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ErpEventType" AS ENUM ('WORKSHOP', 'COMPETITION', 'CAMP', 'EXHIBITION', 'WEBINAR', 'OTHER');

-- CreateEnum
CREATE TYPE "ErpEventStatus" AS ENUM ('PLANNED', 'CONFIRMED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ErpExpenseCategory" AS ENUM ('TRAVEL', 'FOOD', 'ACCOMMODATION', 'MATERIALS', 'PRINTING', 'LOGISTICS', 'SALARY', 'RENT', 'UTILITIES', 'MARKETING', 'SOFTWARE', 'OTHER');

-- CreateEnum
CREATE TYPE "ErpExpenseStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'REJECTED', 'REIMBURSED');

-- AlterTable
ALTER TABLE "ErpLocation" ADD COLUMN     "eventId" TEXT;

-- CreateTable
CREATE TABLE "ErpVendor" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "gstin" TEXT,
    "stateCode" TEXT,
    "contactName" TEXT,
    "contactEmail" TEXT,
    "contactPhone" TEXT,
    "address" TEXT,
    "paymentTermsDays" INTEGER NOT NULL DEFAULT 30,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpVendor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpPurchaseOrder" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "ErpPoStatus" NOT NULL DEFAULT 'DRAFT',
    "orderDate" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expectedDate" DATE,
    "deliverToLocationId" TEXT,
    "intraState" BOOLEAN NOT NULL DEFAULT true,
    "taxable" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "tax" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "notes" TEXT,
    "cancelReason" TEXT,
    "createdByLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpPurchaseOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpPurchaseLine" (
    "id" TEXT NOT NULL,
    "poId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "productId" TEXT,
    "description" TEXT NOT NULL,
    "qty" DECIMAL(12,2) NOT NULL,
    "receivedQty" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "unitCost" DECIMAL(12,2) NOT NULL,
    "gstRate" DECIMAL(5,2) NOT NULL,
    "taxable" DECIMAL(14,2) NOT NULL,
    "tax" DECIMAL(14,2) NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "ErpPurchaseLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpVendorBill" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "poId" TEXT,
    "billNumber" TEXT NOT NULL,
    "billDate" DATE NOT NULL,
    "dueDate" DATE NOT NULL,
    "taxable" DECIMAL(14,2) NOT NULL,
    "cgst" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "sgst" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "igst" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(14,2) NOT NULL,
    "status" "ErpBillStatus" NOT NULL DEFAULT 'OPEN',
    "notes" TEXT,
    "cancelReason" TEXT,
    "actorLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpVendorBill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpVendorPayment" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "billId" TEXT,
    "paidOn" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "tds" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "mode" "ErpPaymentMode" NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "reversesId" TEXT,
    "actorLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpVendorPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpEvent" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "ErpEventType" NOT NULL,
    "status" "ErpEventStatus" NOT NULL DEFAULT 'PLANNED',
    "erpSchoolId" TEXT,
    "venue" TEXT,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "participants" INTEGER NOT NULL DEFAULT 0,
    "budget" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpEventStaff" (
    "eventId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "duty" TEXT,

    CONSTRAINT "ErpEventStaff_pkey" PRIMARY KEY ("eventId","staffId")
);

-- CreateTable
CREATE TABLE "ErpStaff" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contactEmail" TEXT,
    "contactPhone" TEXT,
    "designation" TEXT,
    "department" TEXT,
    "lmsTeacherUserId" INTEGER,
    "monthlyCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "joinedOn" DATE,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpStaff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpStaffAllocation" (
    "staffId" TEXT NOT NULL,
    "erpSchoolId" TEXT NOT NULL,
    "percent" DECIMAL(5,2) NOT NULL,

    CONSTRAINT "ErpStaffAllocation_pkey" PRIMARY KEY ("staffId","erpSchoolId")
);

-- CreateTable
CREATE TABLE "ErpExpense" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "category" "ErpExpenseCategory" NOT NULL,
    "description" TEXT NOT NULL,
    "spentOn" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "gstAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "paidByStaff" BOOLEAN NOT NULL DEFAULT false,
    "staffId" TEXT,
    "erpSchoolId" TEXT,
    "eventId" TEXT,
    "vendorId" TEXT,
    "receiptKey" TEXT,
    "receiptType" TEXT,
    "status" "ErpExpenseStatus" NOT NULL DEFAULT 'SUBMITTED',
    "submitterLmsUserId" INTEGER NOT NULL,
    "submitterEmail" TEXT NOT NULL,
    "approverLmsUserId" INTEGER,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "reimbursedOn" DATE,
    "reimbursementRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpExpense_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ErpVendor_name_idx" ON "ErpVendor"("name");

-- CreateIndex
CREATE UNIQUE INDEX "ErpPurchaseOrder_number_key" ON "ErpPurchaseOrder"("number");

-- CreateIndex
CREATE INDEX "ErpPurchaseOrder_vendorId_idx" ON "ErpPurchaseOrder"("vendorId");

-- CreateIndex
CREATE INDEX "ErpPurchaseOrder_status_idx" ON "ErpPurchaseOrder"("status");

-- CreateIndex
CREATE INDEX "ErpPurchaseLine_poId_idx" ON "ErpPurchaseLine"("poId");

-- CreateIndex
CREATE INDEX "ErpVendorBill_dueDate_idx" ON "ErpVendorBill"("dueDate");

-- CreateIndex
CREATE UNIQUE INDEX "ErpVendorBill_vendorId_billNumber_key" ON "ErpVendorBill"("vendorId", "billNumber");

-- CreateIndex
CREATE UNIQUE INDEX "ErpVendorPayment_number_key" ON "ErpVendorPayment"("number");

-- CreateIndex
CREATE UNIQUE INDEX "ErpVendorPayment_reversesId_key" ON "ErpVendorPayment"("reversesId");

-- CreateIndex
CREATE INDEX "ErpVendorPayment_vendorId_idx" ON "ErpVendorPayment"("vendorId");

-- CreateIndex
CREATE INDEX "ErpVendorPayment_billId_idx" ON "ErpVendorPayment"("billId");

-- CreateIndex
CREATE UNIQUE INDEX "ErpEvent_code_key" ON "ErpEvent"("code");

-- CreateIndex
CREATE INDEX "ErpEvent_startDate_idx" ON "ErpEvent"("startDate");

-- CreateIndex
CREATE UNIQUE INDEX "ErpStaff_lmsTeacherUserId_key" ON "ErpStaff"("lmsTeacherUserId");

-- CreateIndex
CREATE UNIQUE INDEX "ErpExpense_number_key" ON "ErpExpense"("number");

-- CreateIndex
CREATE INDEX "ErpExpense_status_idx" ON "ErpExpense"("status");

-- CreateIndex
CREATE INDEX "ErpExpense_spentOn_idx" ON "ErpExpense"("spentOn");

-- CreateIndex
CREATE INDEX "ErpExpense_erpSchoolId_idx" ON "ErpExpense"("erpSchoolId");

-- CreateIndex
CREATE INDEX "ErpExpense_eventId_idx" ON "ErpExpense"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "ErpLocation_eventId_key" ON "ErpLocation"("eventId");

-- AddForeignKey
ALTER TABLE "ErpLocation" ADD CONSTRAINT "ErpLocation_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "ErpEvent"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpPurchaseOrder" ADD CONSTRAINT "ErpPurchaseOrder_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "ErpVendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpPurchaseLine" ADD CONSTRAINT "ErpPurchaseLine_poId_fkey" FOREIGN KEY ("poId") REFERENCES "ErpPurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpPurchaseLine" ADD CONSTRAINT "ErpPurchaseLine_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ErpProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpVendorBill" ADD CONSTRAINT "ErpVendorBill_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "ErpVendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpVendorBill" ADD CONSTRAINT "ErpVendorBill_poId_fkey" FOREIGN KEY ("poId") REFERENCES "ErpPurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpVendorPayment" ADD CONSTRAINT "ErpVendorPayment_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "ErpVendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpVendorPayment" ADD CONSTRAINT "ErpVendorPayment_billId_fkey" FOREIGN KEY ("billId") REFERENCES "ErpVendorBill"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpVendorPayment" ADD CONSTRAINT "ErpVendorPayment_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "ErpVendorPayment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpEvent" ADD CONSTRAINT "ErpEvent_erpSchoolId_fkey" FOREIGN KEY ("erpSchoolId") REFERENCES "ErpSchool"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpEventStaff" ADD CONSTRAINT "ErpEventStaff_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "ErpEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpEventStaff" ADD CONSTRAINT "ErpEventStaff_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "ErpStaff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStaffAllocation" ADD CONSTRAINT "ErpStaffAllocation_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "ErpStaff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStaffAllocation" ADD CONSTRAINT "ErpStaffAllocation_erpSchoolId_fkey" FOREIGN KEY ("erpSchoolId") REFERENCES "ErpSchool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpExpense" ADD CONSTRAINT "ErpExpense_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "ErpStaff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpExpense" ADD CONSTRAINT "ErpExpense_erpSchoolId_fkey" FOREIGN KEY ("erpSchoolId") REFERENCES "ErpSchool"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpExpense" ADD CONSTRAINT "ErpExpense_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "ErpEvent"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpExpense" ADD CONSTRAINT "ErpExpense_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "ErpVendor"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ===== ERP phase 3 immutability (hand-written) =====
CREATE TRIGGER "ErpVendorPayment_append_only" BEFORE UPDATE OR DELETE ON "ErpVendorPayment"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpVendorPayment_no_truncate" BEFORE TRUNCATE ON "ErpVendorPayment"
  FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();

-- Archive/cancel only, never delete.
CREATE TRIGGER "ErpVendor_no_delete" BEFORE DELETE ON "ErpVendor" FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpVendorBill_no_delete" BEFORE DELETE ON "ErpVendorBill" FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpEvent_no_delete" BEFORE DELETE ON "ErpEvent" FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpStaff_no_delete" BEFORE DELETE ON "ErpStaff" FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpExpense_no_delete" BEFORE DELETE ON "ErpExpense" FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpExpense_no_truncate" BEFORE TRUNCATE ON "ErpExpense" FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpVendorBill_no_truncate" BEFORE TRUNCATE ON "ErpVendorBill" FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();

-- POs: only DRAFTs can be deleted; once ordered, lines are frozen except
-- receivedQty, which may only grow.
CREATE OR REPLACE FUNCTION erp_po_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' THEN
    RAISE EXCEPTION 'ERP: purchase order % is no longer a draft and cannot be deleted', OLD."number" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ErpPurchaseOrder_guard" BEFORE DELETE ON "ErpPurchaseOrder" FOR EACH ROW EXECUTE FUNCTION erp_po_guard();

CREATE OR REPLACE FUNCTION erp_po_line_guard() RETURNS trigger AS $$
DECLARE st TEXT;
BEGIN
  SELECT "status" INTO st FROM "ErpPurchaseOrder"
    WHERE "id" = (CASE WHEN TG_OP = 'DELETE' THEN OLD."poId" ELSE NEW."poId" END);
  IF NOT FOUND OR st = 'DRAFT' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW."receivedQty" >= OLD."receivedQty"
     AND (NEW."poId", NEW."productId", NEW."description", NEW."qty", NEW."unitCost", NEW."gstRate", NEW."taxable", NEW."tax", NEW."total")
         IS NOT DISTINCT FROM (OLD."poId", OLD."productId", OLD."description", OLD."qty", OLD."unitCost", OLD."gstRate", OLD."taxable", OLD."tax", OLD."total") THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ERP: lines of an ordered purchase order are frozen' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ErpPurchaseLine_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ErpPurchaseLine"
  FOR EACH ROW EXECUTE FUNCTION erp_po_line_guard();

-- Vendor bills: figures frozen; only OPEN → CANCELLED (with reason).
CREATE OR REPLACE FUNCTION erp_bill_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'CANCELLED'
     OR (NEW."vendorId", NEW."poId", NEW."billNumber", NEW."billDate", NEW."dueDate", NEW."taxable", NEW."cgst", NEW."sgst", NEW."igst", NEW."total")
        IS DISTINCT FROM (OLD."vendorId", OLD."poId", OLD."billNumber", OLD."billDate", OLD."dueDate", OLD."taxable", OLD."cgst", OLD."sgst", OLD."igst", OLD."total") THEN
    RAISE EXCEPTION 'ERP: vendor bill % is frozen (only cancellation is allowed)', OLD."billNumber" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ErpVendorBill_guard" BEFORE UPDATE ON "ErpVendorBill" FOR EACH ROW EXECUTE FUNCTION erp_bill_guard();

-- Expenses: editable while SUBMITTED; after a decision the figures are frozen
-- and the only move left is APPROVED → REIMBURSED.
CREATE OR REPLACE FUNCTION erp_expense_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'SUBMITTED' THEN
    RETURN NEW;
  END IF;
  IF OLD."status" = 'APPROVED' AND NEW."status" = 'REIMBURSED'
     AND (NEW."number", NEW."category", NEW."description", NEW."spentOn", NEW."amount", NEW."gstAmount", NEW."paidByStaff", NEW."staffId", NEW."erpSchoolId", NEW."eventId", NEW."vendorId", NEW."receiptKey", NEW."submitterLmsUserId", NEW."approverLmsUserId", NEW."decidedAt")
         IS NOT DISTINCT FROM (OLD."number", OLD."category", OLD."description", OLD."spentOn", OLD."amount", OLD."gstAmount", OLD."paidByStaff", OLD."staffId", OLD."erpSchoolId", OLD."eventId", OLD."vendorId", OLD."receiptKey", OLD."submitterLmsUserId", OLD."approverLmsUserId", OLD."decidedAt") THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ERP: expense % is %; it can no longer be changed', OLD."number", OLD."status" USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ErpExpense_guard" BEFORE UPDATE ON "ErpExpense" FOR EACH ROW EXECUTE FUNCTION erp_expense_guard();

ALTER TABLE "ErpPurchaseLine" ADD CONSTRAINT "ErpPurchaseLine_amounts" CHECK ("qty" > 0 AND "receivedQty" >= 0 AND "receivedQty" <= "qty" AND "unitCost" >= 0);
ALTER TABLE "ErpExpense" ADD CONSTRAINT "ErpExpense_amounts" CHECK ("amount" > 0 AND "gstAmount" >= 0 AND "gstAmount" <= "amount");
ALTER TABLE "ErpVendorBill" ADD CONSTRAINT "ErpVendorBill_amounts" CHECK ("taxable" >= 0 AND "total" > 0);
ALTER TABLE "ErpStaffAllocation" ADD CONSTRAINT "ErpStaffAllocation_percent" CHECK ("percent" > 0 AND "percent" <= 100);
ALTER TABLE "ErpEvent" ADD CONSTRAINT "ErpEvent_dates" CHECK ("endDate" >= "startDate" AND "participants" >= 0 AND "budget" >= 0);
