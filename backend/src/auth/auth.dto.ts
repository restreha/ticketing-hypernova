import { IsEmail, IsIn, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';

export class RegisterDto {
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsString()
  @Length(10, 128, { message: 'La contraseña debe tener entre 10 y 128 caracteres' })
  password: string;

  @IsString()
  @Length(2, 120)
  fullName: string;
}

export class LoginDto {
  @IsEmail()
  email: string;

  @IsString()
  @MaxLength(128)
  password: string;
}

export class RefreshDto {
  @IsString()
  @Length(20, 200)
  refreshToken: string;
}

export class CreateUserDto extends RegisterDto {
  @IsIn(['staff', 'organizer', 'admin', 'attendee'])
  role: 'staff' | 'organizer' | 'admin' | 'attendee';

  @IsOptional()
  @IsString()
  note?: string;

  /** Solo admin, solo para staff: organizador al que pertenece. */
  @IsOptional()
  @IsUUID()
  organizerId?: string;
}
