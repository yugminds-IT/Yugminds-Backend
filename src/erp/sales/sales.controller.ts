import {
  BadRequestException,
  Body,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { DatabaseService } from '../../database/database.service';
import { Actor, ErpController, ErpPermission } from '../access/erp.guard';
import type { ErpActor } from '../access/erp.guard';
import { ErpPerm } from '../access/permissions';
import { FinanceService } from './finance.service';
import { PaymentsService } from './payments.service';
import { buildSalesPdf } from './sales-pdf';
import {
  AllocationsDto,
  CreditNoteDto,
  PaymentDto,
  QuoteStatusDto,
  ReasonDto,
  SalesDocDto,
} from './sales.dto';
import { SalesService } from './sales.service';

const ISO = /^\d{4}-\d{2}-\d{2}$/;

@ErpController('sales')
export class ErpSalesController {
  constructor(
    private readonly sales: SalesService,
    private readonly db: DatabaseService,
  ) {}

  /** Quotations need sales.quote; invoices and credit notes need sales.invoice. */
  private async need(a: ErpActor, kindOrId: string) {
    const kind = ['QUOTATION', 'INVOICE', 'CREDIT_NOTE'].includes(kindOrId)
      ? kindOrId
      : (
          await this.db.erpSalesDoc.findUnique({
            where: { id: kindOrId },
            select: { kind: true },
          })
        )?.kind;
    if (!kind) throw new NotFoundException('Document not found');
    const perm: ErpPerm =
      kind === 'QUOTATION' ? 'sales.quote' : 'sales.invoice';
    if (!a.perms.includes(perm))
      throw new ForbiddenException(`Missing ERP permission: ${perm}`);
  }

  @Get()
  @ErpPermission('finance.view')
  list(@Query() q: Record<string, string>) {
    return this.sales.list(q);
  }

  @Get(':id')
  @ErpPermission('finance.view')
  get(@Param('id') id: string) {
    return this.sales.get(id);
  }

  @Get(':id/pdf')
  @ErpPermission('finance.view')
  async pdf(@Param('id') id: string, @Res() res: Response) {
    const [doc, co] = await Promise.all([
      this.db.erpSalesDoc.findUnique({
        where: { id },
        include: { lines: true, sourceDoc: { select: { number: true } } },
      }),
      this.db.erpSettings.findUnique({ where: { id: 1 } }),
    ]);
    if (!doc) throw new NotFoundException('Document not found');
    const buf = await buildSalesPdf(doc, co);
    const name = (doc.number ?? `draft-${doc.id.slice(0, 8)}`).replace(
      /[^A-Za-z0-9-]+/g,
      '-',
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${name}.pdf"`);
    return res.send(buf);
  }

  @Post()
  async create(@Body() dto: SalesDocDto, @Actor() a: ErpActor) {
    await this.need(a, dto.kind);
    return this.sales.create(dto, a);
  }

  @Put(':id')
  async update(
    @Param('id') id: string,
    @Body() dto: SalesDocDto,
    @Actor() a: ErpActor,
  ) {
    await this.need(a, id);
    return this.sales.update(id, dto, a);
  }

  @Delete(':id')
  async discard(@Param('id') id: string, @Actor() a: ErpActor) {
    await this.need(a, id);
    return this.sales.discard(id, a);
  }

  @Post(':id/issue')
  async issue(@Param('id') id: string, @Actor() a: ErpActor) {
    await this.need(a, id);
    return this.sales.issue(id, a);
  }

  @Post(':id/quote-status')
  @ErpPermission('sales.quote')
  quoteStatus(
    @Param('id') id: string,
    @Body() dto: QuoteStatusDto,
    @Actor() a: ErpActor,
  ) {
    return this.sales.setQuoteStatus(id, dto.status, a);
  }

  @Post(':id/convert')
  @ErpPermission('sales.invoice')
  convert(@Param('id') id: string, @Actor() a: ErpActor) {
    return this.sales.convert(id, a);
  }

  @Post(':id/cancel')
  @ErpPermission('sales.cancel')
  cancel(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @Actor() a: ErpActor,
  ) {
    return this.sales.cancel(id, dto.reason, a);
  }

  @Post(':id/credit-note')
  @ErpPermission('sales.invoice')
  creditNote(
    @Param('id') id: string,
    @Body() dto: CreditNoteDto,
    @Actor() a: ErpActor,
  ) {
    return this.sales.creditNote(id, dto, a);
  }
}

@ErpController('payments')
export class ErpPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  @ErpPermission('finance.view')
  list(@Query() q: { erpSchoolId?: string; page?: string }) {
    return this.payments.list(q);
  }

  @Post()
  @ErpPermission('payments.record')
  record(@Body() dto: PaymentDto, @Actor() a: ErpActor) {
    return this.payments.record(dto, a);
  }

  @Post(':id/allocate')
  @ErpPermission('payments.record')
  allocate(
    @Param('id') id: string,
    @Body() dto: AllocationsDto,
    @Actor() a: ErpActor,
  ) {
    return this.payments.allocate(id, dto, a);
  }

  @Post(':id/reverse')
  @ErpPermission('payments.reverse')
  reverse(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @Actor() a: ErpActor,
  ) {
    return this.payments.reverse(id, dto.reason, a);
  }
}

@ErpController('finance')
export class ErpFinanceController {
  constructor(private readonly finance: FinanceService) {}

  @Get('outstanding')
  @ErpPermission('finance.view')
  outstanding() {
    return this.finance.outstanding();
  }

  @Get('statement/:schoolId')
  @ErpPermission('finance.view')
  statement(
    @Param('schoolId') id: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    if ((from && !ISO.test(from)) || (to && !ISO.test(to)))
      throw new BadRequestException('Dates are YYYY-MM-DD');
    return this.finance.statement(id, from, to);
  }

  @Get('gst')
  @ErpPermission('finance.view')
  gst(@Query('from') from: string, @Query('to') to: string) {
    if (!ISO.test(from ?? '') || !ISO.test(to ?? ''))
      throw new BadRequestException('from and to are YYYY-MM-DD');
    return this.finance.gst(from, to);
  }
}
