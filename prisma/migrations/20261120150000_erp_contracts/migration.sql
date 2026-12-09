-- CreateEnum
CREATE TYPE "ErpContractStatus" AS ENUM ('DRAFT', 'ACTIVE', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ErpInstalmentKind" AS ENUM ('SCHEDULED', 'REVISION');

-- CreateTable
CREATE TABLE "ErpContract" (
    "id" TEXT NOT NULL,
    "erpSchoolId" TEXT NOT NULL,
    "academicYear" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT 'STEM Program',
    "ratePerStudent" DECIMAL(12,2) NOT NULL,
    "agreedStudents" INTEGER NOT NULL,
    "gstRate" DECIMAL(5,2) NOT NULL DEFAULT 18,
    "hsnSac" TEXT NOT NULL DEFAULT '999293',
    "status" "ErpContractStatus" NOT NULL DEFAULT 'DRAFT',
    "startDate" DATE,
    "endDate" DATE,
    "notes" TEXT,
    "createdByLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpContract_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpContractRevision" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "date" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deltaStudents" INTEGER NOT NULL,
    "ratePerStudent" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "createdByLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpContractRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpInstalment" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "kind" "ErpInstalmentKind" NOT NULL DEFAULT 'SCHEDULED',
    "dueDate" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "invoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpInstalment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ErpContract_erpSchoolId_academicYear_name_key" ON "ErpContract"("erpSchoolId", "academicYear", "name");
CREATE INDEX "ErpContractRevision_contractId_idx" ON "ErpContractRevision"("contractId");
CREATE UNIQUE INDEX "ErpInstalment_invoiceId_key" ON "ErpInstalment"("invoiceId");
CREATE UNIQUE INDEX "ErpInstalment_contractId_seq_key" ON "ErpInstalment"("contractId", "seq");

-- AddForeignKey
ALTER TABLE "ErpContract" ADD CONSTRAINT "ErpContract_erpSchoolId_fkey" FOREIGN KEY ("erpSchoolId") REFERENCES "ErpSchool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ErpContractRevision" ADD CONSTRAINT "ErpContractRevision_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "ErpContract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ErpInstalment" ADD CONSTRAINT "ErpInstalment_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "ErpContract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ErpInstalment" ADD CONSTRAINT "ErpInstalment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "ErpSalesDoc"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Never hard-delete contracts; revisions are an append-only history.
CREATE TRIGGER "ErpContract_no_delete" BEFORE DELETE ON "ErpContract"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpContractRevision_append_only" BEFORE UPDATE OR DELETE ON "ErpContractRevision"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpContractRevision_no_truncate" BEFORE TRUNCATE ON "ErpContractRevision"
  FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();
ALTER TABLE "ErpContract" ADD CONSTRAINT "ErpContract_positive" CHECK ("ratePerStudent" >= 0 AND "agreedStudents" > 0);
ALTER TABLE "ErpInstalment" ADD CONSTRAINT "ErpInstalment_amount_positive" CHECK ("amount" > 0);
