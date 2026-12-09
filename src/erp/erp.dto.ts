import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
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
  ErpCategory,
  ErpMovementType,
  ErpProductType,
  ErpRole,
} from '@prisma/client';
import { ERP_PERMS } from './access/permissions';

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const STATE_CODE = /^(0[1-9]|[1-3][0-9])$/;

// ---------- members / settings ----------
export class CreateMemberDto {
  @IsEmail() email!: string;
  @IsEnum(ErpRole) role!: ErpRole;
  @IsOptional()
  @IsArray()
  @IsIn(ERP_PERMS as unknown as string[], { each: true })
  extraPerms?: string[];
}

export class UpdateMemberDto {
  @IsOptional() @IsEnum(ErpRole) role?: ErpRole;
  @IsOptional()
  @IsArray()
  @IsIn(ERP_PERMS as unknown as string[], { each: true })
  extraPerms?: string[];
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class SettingsDto {
  @IsOptional() @IsString() @MaxLength(200) legalName?: string;
  @IsOptional() @Matches(GSTIN, { message: 'Invalid GSTIN' }) gstin?: string;
  @IsOptional()
  @Matches(STATE_CODE, { message: 'State code is 2 digits (01-38)' })
  stateCode?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(1000) bankDetails?: string;
  @IsOptional() @IsString() @MaxLength(2000) invoiceTerms?: string;
  /** PNG/JPEG data URL; empty string removes the logo. */
  @IsOptional()
  @Matches(/^(data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+)?$/, {
    message: 'Logo must be a PNG or JPEG image',
  })
  @MaxLength(300000)
  logo?: string;
}

// ---------- schools ----------
export class UpdateErpSchoolDto {
  @IsOptional() @Matches(GSTIN, { message: 'Invalid GSTIN' }) gstin?:
    | string
    | null;
  @IsOptional() @IsString() @MaxLength(200) billingName?: string;
  @IsOptional() @IsString() @MaxLength(500) billingAddress?: string;
  @IsOptional() @IsEmail() billingEmail?: string;
  @IsOptional() @IsString() @MaxLength(20) billingPhone?: string;
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @Matches(/^[A-Z]{5}[0-9]{4}[A-Z]$/, { message: 'Invalid PAN' })
  pan?: string;
  @IsOptional()
  @Matches(STATE_CODE, { message: 'State code is 2 digits (01-38)' })
  stateCode?: string;
  @IsOptional() @IsInt() @Min(0) @Max(365) paymentTermsDays?: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

// ---------- products ----------
export class ProductDto {
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  @Matches(/^[A-Za-z0-9._-]+$/, { message: 'SKU: letters, digits, . _ - only' })
  sku!: string;
  @IsString() @MinLength(1) @MaxLength(200) name!: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsEnum(ErpProductType) type?: ErpProductType;
  @IsOptional() @IsEnum(ErpCategory) category?: ErpCategory;
  @IsOptional()
  @Matches(/^[0-9]{4,8}$/, { message: 'HSN/SAC is 4-8 digits' })
  hsnSac?: string;
  @IsOptional() @IsIn([0, 0.25, 3, 5, 12, 18, 28]) gstRate?: number;
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) costPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) salePrice?: number;
  @IsOptional() @IsInt() @Min(0) reorderLevel?: number;
}

export class UpdateProductDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) name?: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsEnum(ErpCategory) category?: ErpCategory;
  @IsOptional()
  @Matches(/^[0-9]{4,8}$/, { message: 'HSN/SAC is 4-8 digits' })
  hsnSac?: string;
  @IsOptional() @IsIn([0, 0.25, 3, 5, 12, 18, 28]) gstRate?: number;
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) costPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) salePrice?: number;
  @IsOptional() @IsInt() @Min(0) reorderLevel?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class ComponentDto {
  @IsUUID() componentId!: string;
  @IsInt() @Min(1) qty!: number;
}

export class ComponentsDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ComponentDto)
  components!: ComponentDto[];
}

// ---------- stock ----------
export class LocationDto {
  @IsString() @MinLength(1) @MaxLength(120) name!: string;
}

export class MovementDto {
  @IsIn(
    Object.values(ErpMovementType).filter(
      (t) => t !== 'REVERSAL' && !t.startsWith('ASSEMBLE'),
    ),
  )
  type!: ErpMovementType;
  @IsUUID() productId!: string;
  @IsOptional() @IsUUID() fromLocationId?: string;
  @IsOptional() @IsUUID() toLocationId?: string;
  /** Shortcut for school-side moves: resolves (or creates) the school's location. */
  @IsOptional() @IsUUID() erpSchoolId?: string;
  @IsInt() @Min(1) @Max(1_000_000) qty!: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) unitCost?: number;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class ReverseDto {
  @IsString() @MinLength(3) @MaxLength(500) reason!: string;
}

export class AssembleDto {
  @IsUUID() locationId!: string;
  @IsInt() @Min(1) @Max(100_000) qty!: number;
}
