import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsEmail, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Length, Max, Min, ValidateNested,
} from 'class-validator';

export class PhaseDto {
  @IsIn(['presale', 'general', 'box_office'])
  kind: 'presale' | 'general' | 'box_office';

  @IsInt()
  @Min(0)
  @Max(100_000_000)
  priceCents: number;

  @IsISO8601()
  startsAt: string;

  @IsISO8601()
  endsAt: string;
}

export class ZoneDto {
  @IsString()
  @Length(1, 80)
  name: string;

  @IsInt()
  @Min(0)
  @Max(1_000_000)
  capacity: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => PhaseDto)
  phases?: PhaseDto[];
}

export class GateDto {
  @IsString()
  @Length(1, 80)
  name: string;

  /** Nombres de zonas que admite (al crear el evento). Vacío = todas. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  zoneNames?: string[];

  /** Ids de zonas que admite (al agregar a un evento existente). */
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  zoneIds?: string[];
}

export class CreateEventDto {
  @IsString()
  @Length(2, 160)
  name: string;

  @IsOptional()
  @IsString()
  @Length(0, 4000)
  description?: string;

  @IsOptional()
  @IsString()
  @Length(0, 200)
  venue?: string;

  @IsISO8601()
  startsAt: string;

  @IsISO8601()
  endsAt: string;

  @IsISO8601()
  refundDeadline: string;

  @IsInt()
  @Min(1)
  @Max(50)
  maxTicketsPerUser: number;

  @IsOptional()
  @IsIn(['draft', 'published'])
  status?: 'draft' | 'published';

  /** Solo admin: crear a nombre de otro organizador. */
  @IsOptional()
  @IsUUID()
  organizerId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ZoneDto)
  zones?: ZoneDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => GateDto)
  gates?: GateDto[];
}

export class UpdateEventDto {
  @IsOptional() @IsString() @Length(2, 160) name?: string;
  @IsOptional() @IsString() @Length(0, 4000) description?: string;
  @IsOptional() @IsString() @Length(0, 200) venue?: string;
  @IsOptional() @IsISO8601() startsAt?: string;
  @IsOptional() @IsISO8601() endsAt?: string;
  @IsOptional() @IsISO8601() refundDeadline?: string;
  @IsOptional() @IsInt() @Min(1) @Max(50) maxTicketsPerUser?: number;
  @IsOptional() @IsIn(['draft', 'published', 'cancelled']) status?: 'draft' | 'published' | 'cancelled';
}

export class UpdateZoneDto {
  @IsOptional() @IsString() @Length(1, 80) name?: string;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) capacity?: number;
}

export class AssignStaffDto {
  @IsEmail()
  email: string;
}

export class ReasonDto {
  @IsString()
  @Length(3, 300)
  reason: string;
}

export class ResolveIncidentDto {
  @IsOptional()
  @IsString()
  @Length(0, 300)
  note?: string;
}
