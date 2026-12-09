import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  ErpEventStatus,
  ErpEventType,
  ErpExpenseCategory,
  ErpPaymentMode,
} from '@prisma/client';

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const STATE_CODE = /^(0[1-9]|[1-3][0-9])$/;
const ISO = { strict: true } as const;

// ---------- vendors ----------
export class VendorDto {
  @IsString() @MinLength(1) @MaxLength(200) name!: string;
  @IsOptional() @Matches(GSTIN, { message: 'Invalid GSTIN' }) gstin?:
    | string
    | null;
  @IsOptional()
  @Matches(STATE_CODE, { message: 'State code is 2 digits (01-38)' })
  stateCode?: string | null;
  @IsOptional() @IsString() @MaxLength(200) contactName?: string;
  @IsOptional() @IsEmail() contactEmail?: string;
  @IsOptional() @IsString() @MaxLength(30) contactPhone?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
  @IsOptional() @IsInt() @Min(0) @Max(365) paymentTermsDays?: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

// ---------- purchase orders ----------
export class PoLineDto {
  @IsOptional() @IsUUID() productId?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(500) description?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(10_000_000) qty!: number;
  /** Defaults to the product's cost price. Before GST. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) unitCost?: number;
  @IsOptional() @IsIn([0, 0.25, 3, 5, 12, 18, 28]) gstRate?: number;
}

export class PoDto {
  @IsUUID() vendorId!: string;
  @IsOptional() @IsISO8601(ISO) orderDate?: string;
  @IsOptional() @IsISO8601(ISO) expectedDate?: string;
  @IsOptional() @IsUUID() deliverToLocationId?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => PoLineDto)
  lines!: PoLineDto[];
}

class ReceiveLineDto {
  @IsUUID() lineId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) qty!: number;
}

export class ReceiveDto {
  /** Warehouse; defaults to the PO's delivery location. */
  @IsOptional() @IsUUID() locationId?: string;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ReceiveLineDto)
  lines!: ReceiveLineDto[];
}

// ---------- bills & vendor payments ----------
export class BillDto {
  @IsUUID() vendorId!: string;
  @IsOptional() @IsUUID() poId?: string;
  @IsString() @MinLength(1) @MaxLength(60) billNumber!: string;
  @IsISO8601(ISO) billDate!: string;
  @IsOptional() @IsISO8601(ISO) dueDate?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) taxable!: number;
  /** Total GST on the bill; split into CGST+SGST or IGST from the vendor's state. */
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) taxAmount!: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

export class VendorPaymentDto {
  @IsUUID() vendorId!: string;
  @IsOptional() @IsUUID() billId?: string;
  @IsISO8601(ISO) paidOn!: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1_000_000_000)
  amount!: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) tds?: number;
  @IsEnum(ErpPaymentMode) mode!: ErpPaymentMode;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

// ---------- events ----------
export class EventDto {
  @IsString() @MinLength(1) @MaxLength(200) name!: string;
  @IsEnum(ErpEventType) type!: ErpEventType;
  @IsOptional() @IsEnum(ErpEventStatus) status?: ErpEventStatus;
  @IsOptional() @IsUUID() erpSchoolId?: string | null;
  @IsOptional() @IsString() @MaxLength(300) venue?: string;
  @IsISO8601(ISO) startDate!: string;
  @IsISO8601(ISO) endDate!: string;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) participants?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) budget?: number;
  @IsOptional() @IsString() @MaxLength(4000) notes?: string;
}

class EventStaffDto {
  @IsUUID() staffId!: string;
  @IsOptional() @IsString() @MaxLength(120) duty?: string;
}

export class EventStaffListDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => EventStaffDto)
  staff!: EventStaffDto[];
}

export class EventKitDto {
  /** OUT: warehouse → event; BACK: event → warehouse; CONSUME: used up at the event. */
  @IsIn(['OUT', 'BACK', 'CONSUME']) action!: 'OUT' | 'BACK' | 'CONSUME';
  @IsUUID() productId!: string;
  @IsInt() @Min(1) @Max(1_000_000) qty!: number;
  @IsOptional() @IsUUID() warehouseId?: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

// ---------- staff ----------
export class StaffDto {
  @IsString() @MinLength(1) @MaxLength(200) name!: string;
  @IsOptional() @IsEmail() contactEmail?: string;
  @IsOptional() @IsString() @MaxLength(30) contactPhone?: string;
  @IsOptional() @IsString() @MaxLength(120) designation?: string;
  @IsOptional() @IsString() @MaxLength(120) department?: string;
  @IsOptional() @IsInt() @Min(1) lmsTeacherUserId?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) monthlyCost?: number;
  @IsOptional() @IsISO8601(ISO) joinedOn?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class AllocationRowDto {
  @IsUUID() erpSchoolId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100) percent!: number;
}

export class StaffAllocationsDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => AllocationRowDto)
  allocations!: AllocationRowDto[];
}

// ---------- expenses ----------
export class ExpenseDto {
  @IsEnum(ErpExpenseCategory) category!: ErpExpenseCategory;
  @IsString() @MinLength(3) @MaxLength(500) description!: string;
  @IsISO8601(ISO) spentOn!: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100_000_000)
  amount!: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) gstAmount?: number;
  @IsOptional() @IsBoolean() paidByStaff?: boolean;
  @IsOptional() @IsUUID() staffId?: string | null;
  @IsOptional() @IsUUID() erpSchoolId?: string | null;
  @IsOptional() @IsUUID() eventId?: string | null;
  @IsOptional() @IsUUID() vendorId?: string | null;
}

export class DecideDto {
  @IsIn(['APPROVE', 'REJECT']) decision!: 'APPROVE' | 'REJECT';
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class ReimburseDto {
  @IsISO8601(ISO) reimbursedOn!: string;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
}
