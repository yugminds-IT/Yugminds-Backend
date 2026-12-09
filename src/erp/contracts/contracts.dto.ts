import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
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

export class InstalmentDto {
  @IsString() @MinLength(1) @MaxLength(80) label!: string;
  @IsISO8601({ strict: true }) dueDate!: string;
  /** Before GST. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1_000_000_000)
  amount!: number;
}

export class ContractDto {
  @IsUUID() erpSchoolId!: string;
  @Matches(/^\d{4}-\d{2}$/, { message: 'Academic year looks like 2026-27' })
  academicYear!: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10_000_000)
  ratePerStudent!: number;
  @IsInt() @Min(1) @Max(100_000) agreedStudents!: number;
  @IsOptional() @IsIn([0, 0.25, 3, 5, 12, 18, 28]) gstRate?: number;
  @IsOptional()
  @Matches(/^[0-9]{4,8}$/, { message: 'HSN/SAC is 4-8 digits' })
  hsnSac?: string;
  @IsOptional() @IsISO8601({ strict: true }) startDate?: string;
  @IsOptional() @IsISO8601({ strict: true }) endDate?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsArray()
  @ArrayMaxSize(36)
  @ValidateNested({ each: true })
  @Type(() => InstalmentDto)
  instalments!: InstalmentDto[];
}

export class ReviseDto {
  /** + adds students (billed as a new instalment), − removes (taken off unbilled instalments). */
  @IsInt() @Min(-100_000) @Max(100_000) deltaStudents!: number;
  /** Defaults to the contract rate. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  ratePerStudent?: number;
  /** Due date of the extra instalment (only for added students). */
  @IsOptional() @IsISO8601({ strict: true }) dueDate?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}
