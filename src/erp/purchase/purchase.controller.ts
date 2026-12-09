import {
  Body,
  Get,
  Param,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Actor, ErpController, ErpPermission } from '../access/erp.guard';
import type { ErpActor } from '../access/erp.guard';
import { EventsService } from '../ops/events.service';
import { PeopleService, RECEIPT_MAX } from '../ops/people.service';
import { ReasonDto } from '../sales/sales.dto';
import {
  BillDto,
  DecideDto,
  EventDto,
  EventKitDto,
  EventStaffListDto,
  ExpenseDto,
  PoDto,
  ReceiveDto,
  ReimburseDto,
  StaffAllocationsDto,
  StaffDto,
  VendorDto,
  VendorPaymentDto,
} from './purchase.dto';
import { PurchaseService } from './purchase.service';

@ErpController('')
export class ErpPurchaseController {
  constructor(private readonly purchase: PurchaseService) {}

  // vendors
  @Get('vendors')
  vendors(@Query() q: { search?: string; active?: string }) {
    return this.purchase.listVendors(q);
  }

  @Get('vendors/:id')
  @ErpPermission('finance.view')
  vendor(@Param('id') id: string) {
    return this.purchase.getVendor(id);
  }

  @Post('vendors')
  @ErpPermission('purchase.manage')
  createVendor(@Body() dto: VendorDto, @Actor() a: ErpActor) {
    return this.purchase.createVendor(dto, a);
  }

  @Put('vendors/:id')
  @ErpPermission('purchase.manage')
  updateVendor(
    @Param('id') id: string,
    @Body() dto: VendorDto,
    @Actor() a: ErpActor,
  ) {
    return this.purchase.updateVendor(id, dto, a);
  }

  // purchase orders
  @Get('purchase-orders')
  pos(@Query() q: { status?: string; vendorId?: string; page?: string }) {
    return this.purchase.listPos(q);
  }

  @Get('purchase-orders/:id')
  po(@Param('id') id: string) {
    return this.purchase.getPo(id);
  }

  @Post('purchase-orders')
  @ErpPermission('purchase.manage')
  createPo(@Body() dto: PoDto, @Actor() a: ErpActor) {
    return this.purchase.createPo(dto, a);
  }

  @Put('purchase-orders/:id')
  @ErpPermission('purchase.manage')
  updatePo(@Param('id') id: string, @Body() dto: PoDto, @Actor() a: ErpActor) {
    return this.purchase.updatePo(id, dto, a);
  }

  @Post('purchase-orders/:id/place')
  @ErpPermission('purchase.manage')
  place(@Param('id') id: string, @Actor() a: ErpActor) {
    return this.purchase.setPoStatus(id, 'ORDERED', undefined, a);
  }

  @Post('purchase-orders/:id/cancel')
  @ErpPermission('purchase.manage')
  cancelPo(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @Actor() a: ErpActor,
  ) {
    return this.purchase.setPoStatus(id, 'CANCELLED', dto.reason, a);
  }

  @Post('purchase-orders/:id/receive')
  @ErpPermission('purchase.receive')
  receive(
    @Param('id') id: string,
    @Body() dto: ReceiveDto,
    @Actor() a: ErpActor,
  ) {
    return this.purchase.receive(id, dto, a);
  }

  // bills & vendor payments
  @Get('bills')
  @ErpPermission('finance.view')
  bills(@Query() q: { vendorId?: string; status?: string; page?: string }) {
    return this.purchase.bills(q);
  }

  @Post('bills')
  @ErpPermission('purchase.manage')
  createBill(@Body() dto: BillDto, @Actor() a: ErpActor) {
    return this.purchase.createBill(dto, a);
  }

  @Post('bills/:id/cancel')
  @ErpPermission('purchase.manage')
  cancelBill(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @Actor() a: ErpActor,
  ) {
    return this.purchase.cancelBill(id, dto.reason, a);
  }

  @Get('vendor-payments')
  @ErpPermission('finance.view')
  vendorPayments(@Query() q: { vendorId?: string; page?: string }) {
    return this.purchase.listVendorPayments(q);
  }

  @Post('vendor-payments')
  @ErpPermission('payables.pay')
  pay(@Body() dto: VendorPaymentDto, @Actor() a: ErpActor) {
    return this.purchase.payVendor(dto, a);
  }

  @Post('vendor-payments/:id/reverse')
  @ErpPermission('payables.pay')
  reversePay(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @Actor() a: ErpActor,
  ) {
    return this.purchase.reverseVendorPayment(id, dto.reason, a);
  }

  @Get('finance/payables')
  @ErpPermission('finance.view')
  payables() {
    return this.purchase.payables();
  }
}

@ErpController('')
export class ErpOpsController {
  constructor(
    private readonly events: EventsService,
    private readonly people: PeopleService,
  ) {}

  // events
  @Get('events')
  listEvents(
    @Query()
    q: {
      status?: string;
      from?: string;
      to?: string;
      erpSchoolId?: string;
    },
  ) {
    return this.events.list(q);
  }

  @Get('events/:id')
  event(@Param('id') id: string) {
    return this.events.get(id);
  }

  @Post('events')
  @ErpPermission('events.manage')
  createEvent(@Body() dto: EventDto, @Actor() a: ErpActor) {
    return this.events.create(dto, a);
  }

  @Put('events/:id')
  @ErpPermission('events.manage')
  updateEvent(
    @Param('id') id: string,
    @Body() dto: EventDto,
    @Actor() a: ErpActor,
  ) {
    return this.events.update(id, dto, a);
  }

  @Put('events/:id/staff')
  @ErpPermission('events.manage')
  eventStaff(
    @Param('id') id: string,
    @Body() dto: EventStaffListDto,
    @Actor() a: ErpActor,
  ) {
    return this.events.setStaff(id, dto, a);
  }

  @Post('events/:id/kits')
  @ErpPermission('stock.move')
  eventKits(
    @Param('id') id: string,
    @Body() dto: EventKitDto,
    @Actor() a: ErpActor,
  ) {
    return this.events.kits(id, dto, a);
  }

  // staff
  @Get('staff')
  staff(@Query() q: { active?: string; search?: string }) {
    return this.people.listStaff(q);
  }

  @Get('staff/lms-teachers')
  @ErpPermission('staff.manage')
  lmsTeachers() {
    return this.people.lmsTeachers();
  }

  @Get('staff/:id')
  @ErpPermission('staff.manage')
  staffMember(@Param('id') id: string) {
    return this.people.getStaff(id);
  }

  @Post('staff')
  @ErpPermission('staff.manage')
  createStaff(@Body() dto: StaffDto, @Actor() a: ErpActor) {
    return this.people.createStaff(dto, a);
  }

  @Put('staff/:id')
  @ErpPermission('staff.manage')
  updateStaff(
    @Param('id') id: string,
    @Body() dto: StaffDto,
    @Actor() a: ErpActor,
  ) {
    return this.people.updateStaff(id, dto, a);
  }

  @Put('staff/:id/allocations')
  @ErpPermission('staff.manage')
  allocations(
    @Param('id') id: string,
    @Body() dto: StaffAllocationsDto,
    @Actor() a: ErpActor,
  ) {
    return this.people.setAllocations(id, dto, a);
  }

  // expenses
  @Get('expenses')
  @ErpPermission('expenses.submit')
  expenses(@Query() q: Record<string, string>, @Actor() a: ErpActor) {
    return this.people.listExpenses(q, a);
  }

  @Post('expenses')
  @ErpPermission('expenses.submit')
  createExpense(@Body() dto: ExpenseDto, @Actor() a: ErpActor) {
    return this.people.createExpense(dto, a);
  }

  @Put('expenses/:id')
  @ErpPermission('expenses.submit')
  updateExpense(
    @Param('id') id: string,
    @Body() dto: ExpenseDto,
    @Actor() a: ErpActor,
  ) {
    return this.people.updateExpense(id, dto, a);
  }

  @Post('expenses/:id/decide')
  @ErpPermission('expenses.approve')
  decide(
    @Param('id') id: string,
    @Body() dto: DecideDto,
    @Actor() a: ErpActor,
  ) {
    return this.people.decide(id, dto, a);
  }

  @Post('expenses/:id/reimburse')
  @ErpPermission('payables.pay')
  reimburse(
    @Param('id') id: string,
    @Body() dto: ReimburseDto,
    @Actor() a: ErpActor,
  ) {
    return this.people.reimburse(id, dto, a);
  }

  @Post('expenses/:id/receipt')
  @ErpPermission('expenses.submit')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: RECEIPT_MAX } }),
  )
  attachReceipt(
    @Param('id') id: string,
    @UploadedFile()
    file: { buffer: Buffer; mimetype: string; size: number } | undefined,
    @Actor() a: ErpActor,
  ) {
    return this.people.attachReceipt(id, file, a);
  }

  @Get('expenses/:id/receipt')
  @ErpPermission('expenses.submit')
  async receipt(
    @Param('id') id: string,
    @Actor() a: ErpActor,
    @Res() res: Response,
  ) {
    const r = await this.people.receipt(id, a);
    res.setHeader('Content-Type', r.contentType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(r.body);
  }
}
