import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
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
import { ErpPaymentMode } from '@prisma/client';

export class SalesLineDto {
  @IsOptional() @IsUUID() productId?: string;
  /** Required when there is no product; defaults to the product name. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(500) description?: string;
  @IsOptional()
  @Matches(/^[0-9]{4,8}$/, { message: 'HSN/SAC is 4-8 digits' })
  hsnSac?: string;
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(10_000_000) qty!: number;
  /** Defaults to the product's sale price. Before GST. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  unitPrice?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  discountPct?: number;
  @IsOptional() @IsIn([0, 0.25, 3, 5, 12, 18, 28]) gstRate?: number;
}

export class SalesDocDto {
  @IsIn(['QUOTATION', 'INVOICE']) kind!: 'QUOTATION' | 'INVOICE';
  @IsUUID() erpSchoolId!: string;
  @IsOptional() @IsISO8601({ strict: true }) issueDate?: string;
  @IsOptional() @IsISO8601({ strict: true }) dueDate?: string;
  /** Invoice: warehouse to issue stocked lines from when the invoice is issued. */
  @IsOptional() @IsUUID() stockLocationId?: string | null;
  /** Revenue from an ERP event (workshop, camp…) — counted in that event's profit. */
  @IsOptional() @IsUUID() eventRef?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsString() @MaxLength(4000) terms?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SalesLineDto)
  lines!: SalesLineDto[];
}

export class ReasonDto {
  @IsString() @MinLength(3) @MaxLength(500) reason!: string;
}

export class QuoteStatusDto {
  @IsIn(['ACCEPTED', 'DECLINED']) status!: 'ACCEPTED' | 'DECLINED';
}

class CreditLineDto {
  @IsUUID() sourceLineId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) qty!: number;
}

export class CreditNoteDto {
  @IsString() @MinLength(3) @MaxLength(500) reason!: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CreditLineDto)
  lines!: CreditLineDto[];
  /** Put stocked items back into this warehouse (from the school). */
  @IsOptional() @IsUUID() restockLocationId?: string;
}

class AllocationDto {
  @IsUUID() invoiceId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) amount!: number;
}

export class AllocationsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => AllocationDto)
  allocations?: AllocationDto[];
  /** Settle the school's oldest open invoices first with whatever is unallocated. */
  @IsOptional() @IsBoolean() autoAllocate?: boolean;
}

export class PaymentDto extends AllocationsDto {
  @IsUUID() erpSchoolId!: string;
  @IsISO8601({ strict: true }) receivedOn!: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1_000_000_000)
  amount!: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) tds?: number;
  @IsEnum(ErpPaymentMode) mode!: ErpPaymentMode;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}
