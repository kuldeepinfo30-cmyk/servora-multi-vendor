import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { CookieOptions, Request, Response } from 'express';
import { Public } from '../common/decorators';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthService, type TokenPair } from './auth.service';
import {
  ChangePasswordDto,
  GoogleCredentialDto,
  LoginDto,
  OtpRequestDto,
  OtpVerifyDto,
  RefreshDto,
  ResetPasswordDto,
} from './dto/auth.dto';
import { RegisterDto } from './dto/register.dto';

export const REFRESH_COOKIE = 'servora_rt';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService,
  ) {}

  private allowedOrigins() {
    return (this.config.get<string>('CORS_ORIGINS') ?? 'http://localhost:5175')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
  }

  /**
   * Defence-in-depth against cross-site requests that ride on the refresh cookie.
   * SameSite=lax already blocks cross-site POSTs; this rejects mismatched origins too.
   */
  private assertTrustedOrigin(req: Request) {
    const origin = req.get('origin');
    if (!origin) return; // non-browser clients have no cookie session to abuse
    const allowed = this.allowedOrigins();
    if (!allowed.includes(origin) && !allowed.includes('*')) {
      throw new ForbiddenException('Request origin is not allowed.');
    }
  }

  /**
   * `lax` works when the SPA and API share a site (local dev, same domain).
   * A Vercel front end calling a Render API is cross-site, so it needs `none`
   * (which browsers only accept together with `Secure`).
   */
  private cookieOptions(): CookieOptions {
    const sameSite = (this.config.get<string>('COOKIE_SAME_SITE') ?? 'lax') as CookieOptions['sameSite'];
    return {
      httpOnly: true,
      secure: this.config.get('COOKIE_SECURE') === 'true',
      sameSite,
      domain: this.config.get('COOKIE_DOMAIN') || undefined,
      path: '/api/auth',
    };
  }

  private setRefreshCookie(res: Response, token: string, remember = true) {
    res.cookie(REFRESH_COOKIE, token, {
      ...this.cookieOptions(),
      maxAge: remember ? 30 * 24 * 60 * 60 * 1000 : undefined,
    });
  }

  private clearRefreshCookie(res: Response) {
    res.clearCookie(REFRESH_COOKIE, this.cookieOptions());
  }

  /**
   * The refresh token is delivered only as an HttpOnly cookie, never in the
   * JSON body, so page scripts cannot read or persist it.
   */
  private withoutRefreshToken<T extends { tokens: TokenPair }>(result: T) {
    const { refreshToken: _refreshToken, ...tokens } = result.tokens;
    return { ...result, tokens };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(201)
  @Post('register')
  @ApiOperation({ summary: 'Create a customer or vendor account (email verification required)' })
  async register(@Body() dto: RegisterDto) {
    // Deliberately no session: the account is unusable until the email is verified.
    return this.auth.register(dto);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('login')
  @ApiOperation({ summary: 'Sign in with a verified email and password' })
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.assertTrustedOrigin(req);
    const result = await this.auth.login(dto);
    this.setRefreshCookie(res, result.tokens.refreshToken, dto.remember !== false);
    return this.withoutRefreshToken(result);
  }

  // ------------------------------ Google OAuth ------------------------------

  @Public()
  @Get('google/start')
  @ApiOperation({ summary: 'Begin the Google redirect flow (state + nonce + PKCE)' })
  googleStart() {
    return this.auth.googleStart();
  }

  @Public()
  @Get('google/callback')
  @ApiOperation({ summary: 'Google redirect callback — verifies the ID token server-side' })
  async googleCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ) {
    const appUrl = (this.config.get<string>('APP_URL') ?? 'http://localhost:5175').replace(/\/$/, '');
    if (error || !code || !state) {
      return res.redirect(`${appUrl}/login?google=cancelled`);
    }
    try {
      const result = await this.auth.googleCallback(code, state);
      this.setRefreshCookie(res, result.tokens.refreshToken, true);
      return res.redirect(`${appUrl}/auth/callback?status=ok`);
    } catch {
      this.clearRefreshCookie(res);
      return res.redirect(`${appUrl}/login?google=failed`);
    }
  }

  @Public()
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  @HttpCode(200)
  @Post('google')
  @ApiOperation({ summary: 'Exchange a verified Google ID token for a Servora session' })
  async googleCredential(
    @Body() dto: GoogleCredentialDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.assertTrustedOrigin(req);
    const result = await this.auth.googleIdTokenSignIn(dto.credential);
    this.setRefreshCookie(res, result.tokens.refreshToken);
    return this.withoutRefreshToken(result);
  }

  // -------------------------------- Sessions --------------------------------

  @Public()
  @HttpCode(200)
  @Post('refresh')
  @ApiOperation({ summary: 'Rotate the refresh token and issue a new access token' })
  async refresh(
    @Body() dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.assertTrustedOrigin(req);
    const token = dto.refreshToken ?? (req.cookies?.[REFRESH_COOKIE] as string | undefined);
    if (!token) throw new UnauthorizedException('No refresh token provided.');
    const result = await this.auth.refresh(token);
    this.setRefreshCookie(res, result.tokens.refreshToken);
    return this.withoutRefreshToken(result);
  }

  // Public so an expired access token can still terminate the session; the
  // refresh token is read from the httpOnly cookie and the origin is verified.
  @Public()
  @HttpCode(200)
  @Post('logout')
  @ApiOperation({ summary: 'Revoke the current refresh token' })
  async logout(
    @Body() dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.assertTrustedOrigin(req);
    await this.auth.logout(dto?.refreshToken ?? (req.cookies?.[REFRESH_COOKIE] as string | undefined));
    this.clearRefreshCookie(res);
    return { loggedOut: true };
  }

  @ApiBearerAuth('access-token')
  @Get('me')
  @ApiOperation({ summary: 'Profile for the signed-in session' })
  me(@CurrentUser('id') userId: string) {
    return this.auth.me(userId);
  }

  @ApiBearerAuth('access-token')
  @Post('change-password')
  @ApiOperation({ summary: 'Change password and revoke other sessions' })
  changePassword(@CurrentUser('id') userId: string, @Body() dto: ChangePasswordDto) {
    return this.auth.changePassword(userId, dto);
  }

  @Public()
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @HttpCode(200)
  @Post('otp/request')
  @ApiOperation({ summary: 'Request a 6-digit email code for verification or password reset' })
  requestOtp(@Body() dto: OtpRequestDto) {
    return this.auth.requestOtp(dto);
  }

  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('otp/verify')
  @ApiOperation({ summary: 'Verify an email code' })
  verifyOtp(@Body() dto: OtpVerifyDto) {
    return this.auth.verifyOtp(dto);
  }

  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('reset-password')
  @ApiOperation({ summary: 'Set a new password using a single-use reset token' })
  resetPassword(@Body() dto: ResetPasswordDto, @Req() req: Request) {
    this.assertTrustedOrigin(req);
    return this.auth.resetPassword(dto);
  }
}
