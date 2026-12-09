import {
  BadRequestException,
  Body,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { Actor, ErpController, ErpPermission } from './access/erp.guard';
import type { ErpActor } from './access/erp.guard';
import { ErpCoreService } from './erp-core.service';
import {
  AssembleDto,
  ComponentsDto,
  CreateMemberDto,
  LocationDto,
  MovementDto,
  ProductDto,
  ReverseDto,
  SettingsDto,
  UpdateErpSchoolDto,
  UpdateMemberDto,
  UpdateProductDto,
} from './erp.dto';
import { InventoryService } from './inventory/inventory.service';
import { permForMovement, StockService } from './inventory/stock.service';
import { ErpSchoolsService } from './lms/schools.service';

@ErpController('')
export class ErpCoreController {
  constructor(private readonly core: ErpCoreService) {}

  /** Who am I in the ERP (role + permissions) — drives the UI. */
  @Get('me')
  me(@Actor() actor: ErpActor) {
    return actor;
  }

  @Get('members')
  @ErpPermission('members.manage')
  members() {
    return this.core.listMembers();
  }

  @Post('members')
  @ErpPermission('members.manage')
  addMember(@Body() dto: CreateMemberDto, @Actor() a: ErpActor) {
    return this.core.addMember(dto, a);
  }

  @Patch('members/:id')
  @ErpPermission('members.manage')
  updateMember(
    @Param('id') id: string,
    @Body() dto: UpdateMemberDto,
    @Actor() a: ErpActor,
  ) {
    return this.core.updateMember(id, dto, a);
  }

  @Get('settings')
  settings() {
    return this.core.getSettings();
  }

  @Patch('settings')
  @ErpPermission('settings.manage')
  updateSettings(@Body() dto: SettingsDto, @Actor() a: ErpActor) {
    return this.core.updateSettings(dto, a);
  }

  @Get('audit')
  @ErpPermission('audit.view')
  audit(@Query() q: { entity?: string; entityId?: string; page?: string }) {
    return this.core.audit(q);
  }
}

@ErpController('schools')
export class ErpSchoolsController {
  constructor(
    private readonly schools: ErpSchoolsService,
    private readonly inventory: InventoryService,
  ) {}

  @Get()
  list(@Query('search') search?: string) {
    return this.schools.list(search);
  }

  @Post('sync')
  @ErpPermission('schools.sync')
  sync() {
    return this.schools.sync();
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    const [school, stock] = await Promise.all([
      this.schools.get(id),
      this.inventory.schoolStock(id),
    ]);
    return { ...school, stock };
  }

  @Patch(':id')
  @ErpPermission('schools.edit')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateErpSchoolDto,
    @Actor() a: ErpActor,
  ) {
    return this.schools.update(id, dto, a);
  }
}

@ErpController('')
export class ErpInventoryController {
  constructor(
    private readonly inventory: InventoryService,
    private readonly stock: StockService,
  ) {}

  @Get('products')
  products(@Query() q: { search?: string; type?: string; active?: string }) {
    return this.inventory.listProducts(q);
  }

  @Get('products/:id')
  product(@Param('id') id: string) {
    return this.inventory.getProduct(id);
  }

  @Post('products')
  @ErpPermission('products.manage')
  createProduct(@Body() dto: ProductDto, @Actor() a: ErpActor) {
    return this.inventory.createProduct(dto, a);
  }

  @Patch('products/:id')
  @ErpPermission('products.manage')
  updateProduct(
    @Param('id') id: string,
    @Body() dto: UpdateProductDto,
    @Actor() a: ErpActor,
  ) {
    return this.inventory.updateProduct(id, dto, a);
  }

  @Put('products/:id/components')
  @ErpPermission('products.manage')
  setComponents(
    @Param('id') id: string,
    @Body() dto: ComponentsDto,
    @Actor() a: ErpActor,
  ) {
    return this.inventory.setComponents(id, dto, a);
  }

  @Post('products/:id/assemble')
  @ErpPermission('stock.move')
  assemble(
    @Param('id') id: string,
    @Body() dto: AssembleDto,
    @Actor() a: ErpActor,
  ) {
    return this.stock.assemble(id, dto.locationId, dto.qty, a);
  }

  @Get('locations')
  locations(@Query('kind') kind?: string) {
    return this.inventory.listLocations(kind);
  }

  @Post('locations')
  @ErpPermission('products.manage')
  createLocation(@Body() dto: LocationDto, @Actor() a: ErpActor) {
    return this.inventory.createWarehouse(dto.name, a);
  }

  @Get('stock')
  levels(@Query() q: { locationId?: string; productId?: string }) {
    return this.inventory.stockLevels(q);
  }

  @Get('stock/low')
  low() {
    return this.inventory.lowStock();
  }

  @Get('movements')
  movements(@Query() q: Record<string, string>) {
    return this.inventory.movements(q);
  }

  @Post('movements')
  @ErpPermission('stock.move')
  async move(@Body() dto: MovementDto, @Actor() a: ErpActor) {
    const perm = permForMovement(dto.type);
    if (!a.perms.includes(perm))
      throw new ForbiddenException(`Missing ERP permission: ${perm}`);
    if (perm === 'stock.adjust' && !dto.reason?.trim())
      throw new BadRequestException('A reason is required for adjustments');
    const { erpSchoolId, ...m } = dto;
    return this.stock.move(m, a, erpSchoolId);
  }

  @Post('movements/:id/reverse')
  @ErpPermission('stock.adjust')
  reverse(
    @Param('id') id: string,
    @Body() dto: ReverseDto,
    @Actor() a: ErpActor,
  ) {
    return this.stock.reverse(id, dto.reason, a);
  }
}
