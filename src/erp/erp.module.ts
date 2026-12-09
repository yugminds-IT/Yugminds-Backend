import { Module } from '@nestjs/common';
import { ErpGuard } from './access/erp.guard';
import {
  ErpCoreController,
  ErpInventoryController,
  ErpSchoolsController,
} from './erp.controller';
import { ErpCoreService } from './erp-core.service';
import { InventoryService } from './inventory/inventory.service';
import { StockService } from './inventory/stock.service';
import { LmsGateway } from './lms/lms.gateway';
import { ErpSchoolsService } from './lms/schools.service';
import {
  ErpFinanceController,
  ErpPaymentsController,
  ErpSalesController,
} from './sales/sales.controller';
import { SalesService } from './sales/sales.service';
import { PaymentsService } from './sales/payments.service';
import { FinanceService } from './sales/finance.service';
import {
  ErpOpsController,
  ErpPurchaseController,
} from './purchase/purchase.controller';
import { PurchaseService } from './purchase/purchase.service';
import { EventsService } from './ops/events.service';
import { PeopleService } from './ops/people.service';
import { ErpContractsController } from './contracts/contracts.controller';
import { ContractsService } from './contracts/contracts.service';
import { ErpReportsController } from './reports/reports.controller';
import { ReportsService } from './reports/reports.service';

/** Business ERP: own Erp* tables, LMS admins as members (see access/erp.guard.ts). */
@Module({
  controllers: [
    ErpCoreController,
    ErpSchoolsController,
    ErpInventoryController,
    ErpSalesController,
    ErpPaymentsController,
    ErpFinanceController,
    ErpPurchaseController,
    ErpOpsController,
    ErpReportsController,
    ErpContractsController,
  ],
  providers: [
    ErpGuard,
    ErpCoreService,
    ErpSchoolsService,
    InventoryService,
    StockService,
    LmsGateway,
    SalesService,
    PaymentsService,
    FinanceService,
    PurchaseService,
    EventsService,
    PeopleService,
    ReportsService,
    ContractsService,
  ],
  exports: [LmsGateway],
})
export class ErpModule {}
