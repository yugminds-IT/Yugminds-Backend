-- CreateEnum
CREATE TYPE "ErpRole" AS ENUM ('OWNER', 'ACCOUNTS', 'SALES', 'INVENTORY', 'EVENTS', 'HR', 'VIEWER');

-- CreateEnum
CREATE TYPE "ErpProductType" AS ENUM ('PRODUCT', 'KIT', 'SERVICE');

-- CreateEnum
CREATE TYPE "ErpCategory" AS ENUM ('CODING', 'AI', 'ROBOTICS', 'STEM', 'OTHER');

-- CreateEnum
CREATE TYPE "ErpLocationKind" AS ENUM ('WAREHOUSE', 'SCHOOL', 'EVENT');

-- CreateEnum
CREATE TYPE "ErpMovementType" AS ENUM ('RECEIVE', 'ISSUE_SOLD', 'ISSUE_LOAN', 'RETURN', 'TRANSFER', 'ADJUST_IN', 'ADJUST_OUT', 'DAMAGE', 'CONSUME', 'ASSEMBLE_OUT', 'ASSEMBLE_IN', 'REVERSAL');

-- CreateTable
CREATE TABLE "ErpMember" (
    "id" TEXT NOT NULL,
    "lmsUserId" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "role" "ErpRole" NOT NULL,
    "extraPerms" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "legalName" TEXT NOT NULL DEFAULT '',
    "gstin" TEXT,
    "stateCode" TEXT,
    "address" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "bankDetails" TEXT,
    "invoiceTerms" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpCounter" (
    "key" TEXT NOT NULL,
    "value" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ErpCounter_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "ErpAuditEvent" (
    "id" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT,
    "payload" JSONB,
    "actorLmsUserId" INTEGER,
    "actorEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpSchool" (
    "id" TEXT NOT NULL,
    "lmsSchoolId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "schoolCode" TEXT,
    "city" TEXT,
    "state" TEXT,
    "contactEmail" TEXT,
    "contactPhone" TEXT,
    "principalName" TEXT,
    "studentCount" INTEGER NOT NULL DEFAULT 0,
    "teacherCount" INTEGER NOT NULL DEFAULT 0,
    "adminContacts" JSONB,
    "lmsActive" BOOLEAN NOT NULL DEFAULT true,
    "lmsDeleted" BOOLEAN NOT NULL DEFAULT false,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "gstin" TEXT,
    "billingName" TEXT,
    "billingAddress" TEXT,
    "stateCode" TEXT,
    "paymentTermsDays" INTEGER NOT NULL DEFAULT 30,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpSchool_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpProduct" (
    "id" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "type" "ErpProductType" NOT NULL DEFAULT 'PRODUCT',
    "category" "ErpCategory" NOT NULL DEFAULT 'OTHER',
    "hsnSac" TEXT,
    "gstRate" DECIMAL(5,2) NOT NULL DEFAULT 18,
    "unit" TEXT NOT NULL DEFAULT 'pcs',
    "costPrice" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "salePrice" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "reorderLevel" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpKitComponent" (
    "kitId" TEXT NOT NULL,
    "componentId" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,

    CONSTRAINT "ErpKitComponent_pkey" PRIMARY KEY ("kitId","componentId")
);

-- CreateTable
CREATE TABLE "ErpLocation" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "ErpLocationKind" NOT NULL,
    "erpSchoolId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpLocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErpStockLevel" (
    "productId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "qty" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErpStockLevel_pkey" PRIMARY KEY ("productId","locationId")
);

-- CreateTable
CREATE TABLE "ErpStockMovement" (
    "id" TEXT NOT NULL,
    "type" "ErpMovementType" NOT NULL,
    "productId" TEXT NOT NULL,
    "fromLocationId" TEXT,
    "toLocationId" TEXT,
    "qty" INTEGER NOT NULL,
    "unitCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "reference" TEXT,
    "reason" TEXT,
    "invoiceRef" TEXT,
    "purchaseRef" TEXT,
    "eventRef" TEXT,
    "reversesId" TEXT,
    "actorLmsUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErpStockMovement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ErpMember_lmsUserId_key" ON "ErpMember"("lmsUserId");

-- CreateIndex
CREATE INDEX "ErpAuditEvent_entity_entityId_idx" ON "ErpAuditEvent"("entity", "entityId");

-- CreateIndex
CREATE INDEX "ErpAuditEvent_createdAt_idx" ON "ErpAuditEvent"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ErpSchool_lmsSchoolId_key" ON "ErpSchool"("lmsSchoolId");

-- CreateIndex
CREATE INDEX "ErpSchool_name_idx" ON "ErpSchool"("name");

-- CreateIndex
CREATE UNIQUE INDEX "ErpProduct_sku_key" ON "ErpProduct"("sku");

-- CreateIndex
CREATE INDEX "ErpProduct_name_idx" ON "ErpProduct"("name");

-- CreateIndex
CREATE UNIQUE INDEX "ErpLocation_erpSchoolId_key" ON "ErpLocation"("erpSchoolId");

-- CreateIndex
CREATE INDEX "ErpStockLevel_locationId_idx" ON "ErpStockLevel"("locationId");

-- CreateIndex
CREATE UNIQUE INDEX "ErpStockMovement_reversesId_key" ON "ErpStockMovement"("reversesId");

-- CreateIndex
CREATE INDEX "ErpStockMovement_productId_idx" ON "ErpStockMovement"("productId");

-- CreateIndex
CREATE INDEX "ErpStockMovement_fromLocationId_idx" ON "ErpStockMovement"("fromLocationId");

-- CreateIndex
CREATE INDEX "ErpStockMovement_toLocationId_idx" ON "ErpStockMovement"("toLocationId");

-- CreateIndex
CREATE INDEX "ErpStockMovement_createdAt_idx" ON "ErpStockMovement"("createdAt");

-- AddForeignKey
ALTER TABLE "ErpKitComponent" ADD CONSTRAINT "ErpKitComponent_kitId_fkey" FOREIGN KEY ("kitId") REFERENCES "ErpProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpKitComponent" ADD CONSTRAINT "ErpKitComponent_componentId_fkey" FOREIGN KEY ("componentId") REFERENCES "ErpProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpLocation" ADD CONSTRAINT "ErpLocation_erpSchoolId_fkey" FOREIGN KEY ("erpSchoolId") REFERENCES "ErpSchool"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStockLevel" ADD CONSTRAINT "ErpStockLevel_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ErpProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStockLevel" ADD CONSTRAINT "ErpStockLevel_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "ErpLocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStockMovement" ADD CONSTRAINT "ErpStockMovement_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ErpProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStockMovement" ADD CONSTRAINT "ErpStockMovement_fromLocationId_fkey" FOREIGN KEY ("fromLocationId") REFERENCES "ErpLocation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStockMovement" ADD CONSTRAINT "ErpStockMovement_toLocationId_fkey" FOREIGN KEY ("toLocationId") REFERENCES "ErpLocation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErpStockMovement" ADD CONSTRAINT "ErpStockMovement_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "ErpStockMovement"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ===== ERP immutability (hand-written) =====
-- Ledger rows are append-only; master rows are archive-only (isActive=false).
-- Mistakes are corrected with reversing entries, never by editing history.
CREATE OR REPLACE FUNCTION erp_block_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ERP: % on "%" is not allowed (append-only / archive-only)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ErpStockMovement_append_only" BEFORE UPDATE OR DELETE ON "ErpStockMovement"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpAuditEvent_append_only" BEFORE UPDATE OR DELETE ON "ErpAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();

CREATE TRIGGER "ErpProduct_no_delete" BEFORE DELETE ON "ErpProduct"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpSchool_no_delete" BEFORE DELETE ON "ErpSchool"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpLocation_no_delete" BEFORE DELETE ON "ErpLocation"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpMember_no_delete" BEFORE DELETE ON "ErpMember"
  FOR EACH ROW EXECUTE FUNCTION erp_block_mutation();

-- Data sanity the app relies on.
ALTER TABLE "ErpStockMovement" ADD CONSTRAINT "ErpStockMovement_qty_positive" CHECK ("qty" > 0);
ALTER TABLE "ErpStockMovement" ADD CONSTRAINT "ErpStockMovement_has_side" CHECK ("fromLocationId" IS NOT NULL OR "toLocationId" IS NOT NULL);
ALTER TABLE "ErpKitComponent" ADD CONSTRAINT "ErpKitComponent_qty_positive" CHECK ("qty" > 0 AND "kitId" <> "componentId");
ALTER TABLE "ErpStockLevel" ADD CONSTRAINT "ErpStockLevel_qty_non_negative" CHECK ("qty" >= 0);
-- TRUNCATE bypasses row triggers; block it on the ledgers too.
CREATE TRIGGER "ErpStockMovement_no_truncate" BEFORE TRUNCATE ON "ErpStockMovement"
  FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();
CREATE TRIGGER "ErpAuditEvent_no_truncate" BEFORE TRUNCATE ON "ErpAuditEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION erp_block_mutation();
