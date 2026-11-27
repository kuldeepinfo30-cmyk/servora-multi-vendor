import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, IsString, Length, MaxLength, MinLength } from 'class-validator';

/** Purposes a public, unauthenticated caller is allowed to request. */
export const PUBLIC_OTP_PURPOSES = ['EMAIL_VERIFICATION', 'PASSWORD_RESET'] as const;
export type PublicOtpPurpose = (typeof PUBLIC_OTP_PURPOSES)[number];

export class LoginDto {
  @ApiProperty({ example: 'you@example.com' })
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty({ example: 'Your password' })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password: string;

  @ApiPropertyOptional({ description: 'Keep the refresh cookie for 30 days', default: true })
  @IsOptional()
  remember?: boolean;
}

export class RefreshDto {
  @ApiPropertyOptional({ description: 'Refresh token if not using the httpOnly cookie' })
  @IsString()
  @IsOptional()
  refreshToken?: string;
}

export class OtpRequestDto {
  @ApiProperty({ example: 'you@example.com' })
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty({ enum: PUBLIC_OTP_PURPOSES, default: 'PASSWORD_RESET' })
  @IsIn(PUBLIC_OTP_PURPOSES as unknown as string[])
  purpose: PublicOtpPurpose = 'PASSWORD_RESET';
}

export class OtpVerifyDto {
  @ApiProperty({ example: 'you@example.com' })
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty({ example: '123456' })
  @IsString()
  @Length(6, 6)
  code: string;

  @ApiProperty({ enum: PUBLIC_OTP_PURPOSES, default: 'PASSWORD_RESET' })
  @IsIn(PUBLIC_OTP_PURPOSES as unknown as string[])
  purpose: PublicOtpPurpose = 'PASSWORD_RESET';
}

export class ResetPasswordDto {
  @ApiProperty()
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty({ description: 'Short-lived, single-use token returned by OTP verification' })
  @IsString()
  token: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(72)
  password: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  currentPassword: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(72)
  password: string;
}

export class GoogleCredentialDto {
  @ApiProperty({ description: 'Google Identity Services ID token (credential)' })
  @IsString()
  credential: string;
}
