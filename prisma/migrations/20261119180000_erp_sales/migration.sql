-- CreateEnum
CREATE TYPE "ErpDocKind" AS ENUM ('QUOTATION', 'INVOICE', 'CREDIT_NOTE');

-- CreateEnum
CREATE TYPE "ErpDocStatus" AS ENUM ('DRAFT', 'ISSUED', 'ACCEPTED', 'DECLINED', 'CONVERTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ErpPaymentMode" AS ENUM ('UPI', 'NEFT', 'RTGS', 'IMPS', 'CHEQUE', 'CASH', 'CARD', 'OTHER');

-- CreateTable
CREATE TABLE "ErpSalesDoc" (
    "id" TEXT NOT NULL,
    "kind" "ErpDocKind" NOT NULL,
    "status" "ErpDocStatus" NOT NULL DEFAULT 'DRAFT',
    "number" TEXT,
    "erpSchoolId" TEXT NOT NULL,
    "issueDate" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dueDate" DATE,
    "sourceDocId" TEXT,
    "billingName" TEXT,
    "billingAddress" TEXT,
    "buyerGstin" TEXT,
    "placeOfSupply" TEXT,
    "intraState" BOOLEAN NOT NULL DEFAULT true,
    "taxable" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "cgst" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "sgst" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "igst" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "roundOff" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "stockLocationId" TEXT,
    "eventRef" TEXT,
    "notes" TEXT,
    "terms" TEXT,
    "reason" TEXT,
    "cancelReason" TEXT,
    "issuedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdByLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpSalesDoc_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpSalesLine" (
    "id" TEXT NOT NULL,
    "docId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "productId" TEXT,
    "sourceLineId" TEXT,
    "description" TEXT NOT NULL,
    "hsnSac" TEXT,
    "unit" TEXT NOT NULL DEFAULT 'pcs',
    "qty" DECIMAL(12,2) NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "discountPct" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "gstRate" DECIMAL(5,2) NOT NULL,
    "taxable" DECIMAL(14,2) NOT NULL,
    "cgst" DECIMAL(14,2) NOT NULL,
    "sgst" DECIMAL(14,2) NOT NULL,
    "igst" DECIMAL(14,2) NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "ErpSalesLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpPayment" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "erpSchoolId" TEXT NOT NULL,
    "receivedOn" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "tds" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "mode" "ErpPaymentMode" NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "reversesId" TEXT,
    "actorLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpPaymentAllocation" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpPaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ErpSalesDoc_number_key" ON "ErpSalesDoc"("number");

-- CreateIndex
CREATE INDEX "ErpSalesDoc_kind_status_idx" ON "ErpSalesDoc"("kind", "status");

-- CreateIndex
CREATE INDEX "ErpSalesDoc_erpSchoolId_idx" ON "ErpSalesDoc"("erpSchoolId");

-- CreateIndex
CREATE INDEX "ErpSalesDoc_issueDate_idx" ON "ErpSalesDoc"("issueDate");

-- CreateIndex
CREATE INDEX "ErpSalesLine_docId_idx" ON "ErpSalesLine"("docId");

-- CreateIndex
CREATE INDEX "ErpSalesLine_sourceLineId_idx" ON "ErpSalesLine"("sourceLineId");

-- CreateIndex
CREATE UNIQUE INDEX "ErpPayment_number_key" ON "ErpPayment"("number");

-- CreateIndex
CREATE UNIQUE INDEX "ErpPayment_reversesId_key" ON "ErpPayment"("reversesId");

-- CreateIndex
CREATE INDEX "ErpPayment_erpSchoolId_idx" ON "ErpPayment"("erpSchoolId");

-- CreateIndex
CREATE INDEX "ErpPayment_receivedOn_idx" ON "ErpPayment"("receivedOn");

-- CreateIndex
CREATE INDEX "ErpPaymentAllocation_paymentId_idx" ON "ErpPaymentAllocation"("paymentId");

-- CreateIndex
CREATE INDEX "ErpPaymentAllocation_invoiceId_idx" ON "ErpPaymentAllocation"("invoiceId");

-- AddForeignKey
ALTER TABLE "ErpSalesDoc" ADD CONSTRAINT "ErpSalesDoc_erpSchoolId_fkey" FOREIGN KEY ("erpSchoolId") REFERENCES "ErpSchool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpSalesDoc" ADD CONSTRAINT "ErpSalesDoc_sourceDocId_fkey" FOREIGN KEY ("sourceDocId") REFERENCES "ErpSalesDoc"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpSalesLine" ADD CONSTRAINT "ErpSalesLine_docId_fkey" FOREIGN KEY ("docId") REFERENCES "ErpSalesDoc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpSalesLine" ADD CONSTRAINT "ErpSalesLine_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ErpProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpPayment" ADD CONSTRAINT "ErpPayment_erpSchoolId_fkey" FOREIGN KEY ("erpSchoolId") REFERENCES "ErpSchool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpPayment" ADD CONSTRAINT "ErpPayment_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "ErpPayment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpPaymentAllocation" ADD CONSTRAINT "ErpPaymentAllocation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "ErpPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpPaymentAllocation" ADD CONSTRAINT "ErpPaymentAllocation_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "ErpSalesDoc"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ===== ERP sales immutability (hand-written) =====
-- Payments and their allocations are append-only (reversal rows undo them).
CREATE TRIGGER "ErpPayment_append_only" BEFORE UPDATE OR DELETE ON "ErpPayment"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpPayment_no_truncate" BEFORE TRUNCATE ON "ErpPayment"
  FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpPaymentAllocation_append_only" BEFORE UPDATE OR DELETE ON "ErpPaymentAllocation"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpPaymentAllocation_no_truncate" BEFORE TRUNCATE ON "ErpPaymentAllocation"
  FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpSalesDoc_no_truncate" BEFORE TRUNCATE ON "ErpSalesDoc"
  FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();

-- Sales documents: only unnumbered drafts can be deleted. Once an invoice or
-- credit note leaves DRAFT its figures are frozen; the only change allowed is
-- ISSUED → CANCELLED (with reason/time).
CREATE OR REPLACE FUNCTION erp_sales_doc_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."number" IS NOT NULL THEN
      RAISE EXCEPTION 'ERP: numbered sales document % cannot be deleted', OLD."number" USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD."kind" = 'QUOTATION' OR OLD."status" = 'DRAFT' THEN
    RETURN NEW;
  END IF;
  IF OLD."status" <> 'ISSUED' OR NEW."status" NOT IN ('ISSUED', 'CANCELLED')
     OR NEW."number" IS DISTINCT FROM OLD."number"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."erpSchoolId" IS DISTINCT FROM OLD."erpSchoolId"
     OR NEW."issueDate" IS DISTINCT FROM OLD."issueDate"
     OR NEW."dueDate" IS DISTINCT FROM OLD."dueDate"
     OR NEW."sourceDocId" IS DISTINCT FROM OLD."sourceDocId"
     OR NEW."billingName" IS DISTINCT FROM OLD."billingName"
     OR NEW."billingAddress" IS DISTINCT FROM OLD."billingAddress"
     OR NEW."buyerGstin" IS DISTINCT FROM OLD."buyerGstin"
     OR NEW."placeOfSupply" IS DISTINCT FROM OLD."placeOfSupply"
     OR NEW."intraState" IS DISTINCT FROM OLD."intraState"
     OR NEW."taxable" IS DISTINCT FROM OLD."taxable"
     OR NEW."cgst" IS DISTINCT FROM OLD."cgst"
     OR NEW."sgst" IS DISTINCT FROM OLD."sgst"
     OR NEW."igst" IS DISTINCT FROM OLD."igst"
     OR NEW."roundOff" IS DISTINCT FROM OLD."roundOff"
     OR NEW."total" IS DISTINCT FROM OLD."total"
     OR NEW."stockLocationId" IS DISTINCT FROM OLD."stockLocationId"
     OR NEW."issuedAt" IS DISTINCT FROM OLD."issuedAt" THEN
    RAISE EXCEPTION 'ERP: issued document % is frozen (only cancellation is allowed)', OLD."number" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ErpSalesDoc_guard" BEFORE UPDATE OR DELETE ON "ErpSalesDoc"
  FOR EACH ROW EXECUTE FUNCTION erp_sales_doc_guard();

-- Lines of an issued invoice / credit note can't be added, changed or removed.
CREATE OR REPLACE FUNCTION erp_sales_line_guard() RETURNS trigger AS $$
DECLARE d RECORD;
BEGIN
  SELECT "kind", "status", "number" INTO d FROM "ErpSalesDoc"
    WHERE "id" = (CASE WHEN TG_OP = 'DELETE' THEN OLD."docId" ELSE NEW."docId" END);
  IF FOUND AND d."kind" <> 'QUOTATION' AND d."status" <> 'DRAFT' THEN
    RAISE EXCEPTION 'ERP: lines of issued document % are frozen', d."number" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ErpSalesLine_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ErpSalesLine"
  FOR EACH ROW EXECUTE FUNCTION erp_sales_line_guard();

ALTER TABLE "ErpPaymentAllocation" ADD CONSTRAINT "ErpPaymentAllocation_amount_nonzero" CHECK ("amount" <> 0);
ALTER TABLE "ErpSalesLine" ADD CONSTRAINT "ErpSalesLine_amounts" CHECK ("qty" > 0 AND "unitPrice" >= 0 AND "discountPct" BETWEEN 0 AND 100);
