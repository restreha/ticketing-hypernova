import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Length, Min, ValidateNested } from 'class-validator';

export class RegisterDeviceDto {
  @IsString()
  @Length(1, 80)
  name: string;

  @IsOptional()
  @IsString()
  @Length(1, 40)
  platform?: string;
}

export class StartShiftDto {
  @IsUUID()
  deviceId: string;

  @IsUUID()
  eventId: string;

  @IsUUID()
  gateId: string;
}

export const LOCAL_RESULTS = ['valid', 'already_used', 'revoked', 'expired_code', 'wrong_event', 'wrong_zone', 'invalid_signature', 'malformed'] as const;
export type LocalResult = (typeof LOCAL_RESULTS)[number];

export class ScanDto {
  /** UUID generado EN EL DISPOSITIVO al escanear. Reenviar el lote no duplica. */
  @IsUUID()
  id: string;

  @IsUUID()
  shiftId: string;

  @IsOptional()
  @IsUUID()
  ticketId?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  ticketVersion?: number;

  @IsIn(LOCAL_RESULTS as unknown as string[])
  result: LocalResult;

  @IsISO8601()
  scannedAt: string;
}

export class ScanBatchDto {
  @IsUUID()
  deviceId: string;

  /** Escaneos que seguirán pendientes en el dispositivo después de este lote (para el portal). */
  @IsOptional()
  @IsInt()
  @Min(0)
  pendingCount?: number;

  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => ScanDto)
  scans: ScanDto[];
}
