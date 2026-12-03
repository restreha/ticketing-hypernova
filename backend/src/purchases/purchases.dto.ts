import { IsInt, IsOptional, IsString, IsUUID, Matches, Max, Min } from 'class-validator';

/** El cliente NO envía precio: cualquier campo extra (p. ej. amountCents) se descarta en el borde. */
export class ReserveDto {
  @IsUUID()
  zoneId: string;

  @IsInt()
  @Min(1)
  @Max(10)
  quantity: number;
}

export class WaitlistJoinDto {
  @IsInt()
  @Min(1)
  @Max(10)
  quantity: number;
}

export class PayDto {
  @IsOptional()
  @IsString()
  @Matches(/^tok_[a-z_]{2,40}$/)
  paymentToken?: string;
}
