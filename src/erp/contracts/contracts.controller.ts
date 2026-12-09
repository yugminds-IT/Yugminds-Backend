import { Body, Get, Param, Post, Put, Query } from '@nestjs/common';
import type { ErpContractStatus } from '@prisma/client';
import { Actor, ErpController, ErpPermission } from '../access/erp.guard';
import type { ErpActor } from '../access/erp.guard';
import { ReasonDto } from '../sales/sales.dto';
import { ContractDto, InstalmentDto, ReviseDto } from './contracts.dto';
import { ContractsService } from './contracts.service';

@ErpController('contracts')
export class ErpContractsController {
  constructor(private readonly svc: ContractsService) {}

  @Get()
  @ErpPermission('finance.view')
  list(
    @Query()
    q: {
      erpSchoolId?: string;
      academicYear?: string;
      status?: ErpContractStatus;
    },
  ) {
    return this.svc.list(q);
  }

  @Get(':id')
  @ErpPermission('finance.view')
  get(@Param('id') id: string) {
    return this.svc.get(id);
  }

  @Post()
  @ErpPermission('contracts.manage')
  create(@Body() dto: ContractDto, @Actor() a: ErpActor) {
    return this.svc.create(dto, a);
  }

  @Put(':id')
  @ErpPermission('contracts.manage')
  update(
    @Param('id') id: string,
    @Body() dto: ContractDto,
    @Actor() a: ErpActor,
  ) {
    return this.svc.update(id, dto, a);
  }

  @Post(':id/activate')
  @ErpPermission('contracts.manage')
  activate(@Param('id') id: string, @Actor() a: ErpActor) {
    return this.svc.activate(id, a);
  }

  @Post(':id/instalments')
  @ErpPermission('contracts.manage')
  addInstalment(
    @Param('id') id: string,
    @Body() dto: InstalmentDto,
    @Actor() a: ErpActor,
  ) {
    return this.svc.addInstalment(id, dto, a);
  }

  @Post(':id/revise')
  @ErpPermission('contracts.manage')
  revise(
    @Param('id') id: string,
    @Body() dto: ReviseDto,
    @Actor() a: ErpActor,
  ) {
    return this.svc.revise(id, dto, a);
  }

  @Post(':id/cancel')
  @ErpPermission('contracts.manage')
  cancel(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @Actor() a: ErpActor,
  ) {
    return this.svc.cancel(id, dto.reason, a);
  }

  /** Draft invoice for one instalment (also needs to issue it: sales.invoice). */
  @Post('instalments/:iid/invoice')
  @ErpPermission('contracts.manage')
  invoice(@Param('iid') iid: string, @Actor() a: ErpActor) {
    return this.svc.generateInvoice(iid, a);
  }
}
