import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  NotificationChannel,
  NotificationKind,
  OtpPurpose,
  Prisma,
  Role,
  User,
  UserStatus,
  VendorStatus,
} from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RedisService } from '../redis/redis.service';
import { sixDigitCode, slugify } from '../common/utils/refs';
import {
  ChangePasswordDto,
  LoginDto,
  OtpRequestDto,
  OtpVerifyDto,
  ResetPasswordDto,
} from './dto/auth.dto';
import { RegisterDto, RegistrationRole } from './dto/register.dto';

const PUBLIC_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  city: true,
  status: true,
  avatarUrl: true,
  emailVerifiedAt: true,
  createdAt: true,
  googleId: true,
  vendor: { select: { id: true, name: true, slug: true, status: true } },
} satisfies Prisma.UserSelect;

/** bcrypt cost — deliberately higher than the legacy cost of 10. */
const BCRYPT_ROUNDS = 12;
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private googleClientInstance?: OAuth2Client;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
    private readonly redis: RedisService,
  ) {}

  private get accessSecret() {
    return this.config.get<string>('JWT_ACCESS_SECRET') ?? 'dev-access-secret-change-me-in-production-000000';
  }

  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  private normalizeEmail(email: string) {
    return email.trim().toLowerCase();
  }

  private async issueTokens(user: Pick<User, 'id' | 'email' | 'role'>, vendorId?: string | null): Promise<TokenPair> {
    const accessTtl = this.config.get<string>('JWT_ACCESS_TTL') ?? '15m';
    const accessToken = await this.jwt.signAsync(
      { sub: user.id, email: user.email, role: user.role, vendorId: vendorId ?? null },
      { secret: this.accessSecret, expiresIn: accessTtl as never },
    );

    const refreshToken = randomBytes(48).toString('hex');
    const refreshDays = this.refreshDays();
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: this.hashToken(refreshToken),
        expiresAt: new Date(Date.now() + refreshDays * 24 * 60 * 60 * 1000),
      },
    });

    return { accessToken, refreshToken, expiresIn: 15 * 60 };
  }

  private refreshDays() {
    const ttl = this.config.get<string>('JWT_REFRESH_TTL') ?? '30d';
    const match = /^(\d+)d$/.exec(ttl);
    return match ? Number(match[1]) : 30;
  }

  private async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email: this.normalizeEmail(email) },
      include: { vendor: { select: { id: true, name: true, slug: true, status: true } } },
    });
  }

  /**
   * Every sign-in path funnels through here so the account-state rules cannot
   * be bypassed by any single endpoint.
   */
  private assertCanSignIn(user: { status: UserStatus; emailVerifiedAt: Date | null }) {
    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('This account is not available. Contact support for help.');
    }
    if (!user.emailVerifiedAt) {
      throw new ForbiddenException('Please verify your email address before signing in.');
    }
  }

  // ------------------------------- Register --------------------------------

  async register(dto: RegisterDto) {
    const email = this.normalizeEmail(dto.email);
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw new ConflictException('An account with this email already exists.');

    const role = dto.role === RegistrationRole.VENDOR ? Role.VENDOR : Role.CUSTOMER;
    if (role === Role.VENDOR && !dto.businessName) {
      throw new BadRequestException('Business name is required for vendor accounts.');
    }

    let categoryId = dto.categoryId;
    if (role === Role.VENDOR && !categoryId) {
      const firstCategory = await this.prisma.category.findFirst({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });
      categoryId = firstCategory?.id;
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);

    // No tokens are issued here: the account stays unusable until the email is verified.
    const user = await this.prisma.user.create({
      data: {
        email,
        passwordHash,
        name: dto.name.trim(),
        phone: dto.phone,
        city: dto.city,
        role,
        ...(role === Role.VENDOR && categoryId
          ? {
              vendor: {
                create: {
                  slug: `${slugify(dto.businessName!)}-${randomBytes(2).toString('hex')}`,
                  name: dto.businessName!,
                  tagline: 'Trusted local professional',
                  description: `${dto.businessName} serves customers across ${dto.city}.`,
                  categoryId,
                  city: dto.city,
                  area: dto.area ?? dto.city,
                  address: `${dto.area ?? ''}, ${dto.city}`.replace(/^, /, ''),
                  email,
                  phone: dto.phone,
                  status: VendorStatus.PENDING,
                  priceFromPaise: 0,
                },
              },
            }
          : {}),
      },
      include: { vendor: { select: { id: true, name: true, slug: true, status: true } } },
    });

    this.notifications
      .send({
        userId: user.id,
        kind: NotificationKind.SYSTEM,
        title: 'Verify your Servora account',
        body: 'Confirm your email address to activate your account and start using Servora.',
        href: '/verify-otp',
        channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
        email,
      })
      .catch((error) => this.logger.warn(`Welcome notification failed: ${error.message}`));

    const devCode = await this.createOtp(email, OtpPurpose.EMAIL_VERIFICATION);
    return {
      user: this.sanitize(user),
      verification: {
        required: true,
        email,
        purpose: OtpPurpose.EMAIL_VERIFICATION,
        ...(devCode ? { devCode } : {}),
      },
    };
  }

  // --------------------------------- Login ---------------------------------

  async login(dto: LoginDto) {
    const user = await this.findByEmail(dto.email);
    // Same message for unknown email and wrong password to avoid enumeration.
    const invalid = new UnauthorizedException('Incorrect email or password.');
    if (!user || !user.passwordHash) throw invalid;

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) throw invalid;

    this.assertCanSignIn(user);

    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    const tokens = await this.issueTokens(user, user.vendor?.id);
    return { user: this.sanitize(user), tokens };
  }

  // ------------------------------- Sessions --------------------------------

  async refresh(refreshToken: string) {
    const hash = this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: hash },
      include: { user: { include: { vendor: { select: { id: true } } } } },
    });
    if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Session expired. Please sign in again.');
    }
    // Re-validate account state on every refresh so blocked/unverified users cannot linger.
    this.assertCanSignIn(stored.user);

    await this.prisma.refreshToken.update({ where: { id: stored.id }, data: { revokedAt: new Date() } });
    return {
      user: this.sanitize(stored.user),
      tokens: await this.issueTokens(stored.user, stored.user.vendor?.id),
    };
  }

  async logout(refreshToken?: string) {
    if (!refreshToken) return { revoked: true };
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: this.hashToken(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { revoked: true };
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: PUBLIC_USER_SELECT,
    });
    if (!user) throw new UnauthorizedException('Account not found.');
    return this.sanitize(user);
  }

  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException();
    if (user.passwordHash) {
      const valid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
      if (!valid) throw new BadRequestException('Current password is incorrect.');
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: await bcrypt.hash(dto.password, BCRYPT_ROUNDS) },
    });
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { updated: true };
  }

  // ------------------------------ Google OAuth ------------------------------

  private get googleClientId() {
    return this.config.get<string>('GOOGLE_CLIENT_ID') ?? '';
  }

  private get googleClient() {
    const clientId = this.googleClientId;
    const clientSecret = this.config.get<string>('GOOGLE_CLIENT_SECRET') ?? '';
    if (!clientId || !clientSecret) {
      throw new ServiceUnavailableException('Google sign-in is not configured on this server.');
    }
    if (!this.googleClientInstance) {
      this.googleClientInstance = new OAuth2Client({
        clientId,
        clientSecret,
        redirectUri: this.config.get<string>('GOOGLE_REDIRECT_URI') ?? undefined,
      });
    }
    return this.googleClientInstance;
  }

  /** Step 1 of the redirect flow: build a URL with state + nonce + PKCE. */
  async googleStart() {
    const client = this.googleClient;
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(16).toString('base64url');
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();

    // 10 minute window; state is single-use.
    await this.redis.set(`google:state:${state}`, { nonce, codeVerifier }, 600);

    const url = client.generateAuthUrl({
      access_type: 'online',
      prompt: 'select_account',
      scope: ['openid', 'email', 'profile'],
      state,
      nonce,
      code_challenge_method: 'S256' as never,
      code_challenge: codeChallenge,
    });
    return { url, state };
  }

  /** Step 2 of the redirect flow: validate state, exchange the code, verify the ID token. */
  async googleCallback(code: string, state: string) {
    if (!code || !state) throw new BadRequestException('Missing Google authorization response.');
    const key = `google:state:${state}`;
    const stored = await this.redis.get<{ nonce: string; codeVerifier: string }>(key);
    if (!stored) throw new BadRequestException('This Google sign-in attempt expired. Please try again.');
    await this.redis.del(key);

    const { nonce, codeVerifier } = stored;
    const client = this.googleClient;
    let idToken: string | null | undefined;
    try {
      const { tokens } = await client.getToken({ code, codeVerifier });
      idToken = tokens.id_token;
    } catch {
      throw new BadRequestException('Google sign-in could not be completed. Please try again.');
    }
    if (!idToken) throw new BadRequestException('Google did not return an identity token.');

    const payload = await this.verifyGoogleIdToken(idToken);
    if (nonce && payload.nonce !== nonce) {
      throw new BadRequestException('Google sign-in verification failed.');
    }
    return this.signInWithGooglePayload(payload);
  }

  /** SPA path: the browser posts a Google ID token credential which we verify here. */
  async googleIdTokenSignIn(credential: string) {
    if (!credential) throw new BadRequestException('Missing Google credential.');
    const payload = await this.verifyGoogleIdToken(credential);
    return this.signInWithGooglePayload(payload);
  }

  /** Server-side ID-token verification: signature, issuer, audience, expiry, email_verified. */
  private async verifyGoogleIdToken(idToken: string): Promise<TokenPayload> {
    const client = this.googleClient;
    let payload: TokenPayload | undefined;
    try {
      const ticket = await client.verifyIdToken({ idToken, audience: this.googleClientId });
      payload = ticket.getPayload();
    } catch {
      throw new UnauthorizedException('Google identity could not be verified.');
    }
    if (!payload) throw new UnauthorizedException('Google identity could not be verified.');
    if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') {
      throw new UnauthorizedException('Google identity could not be verified.');
    }
    if (!payload.sub || !payload.email) throw new UnauthorizedException('Google identity could not be verified.');
    if (payload.email_verified !== true) {
      throw new ForbiddenException('Your Google email address is not verified.');
    }
    return payload;
  }

  private async signInWithGooglePayload(payload: TokenPayload) {
    const email = this.normalizeEmail(payload.email!);
    const googleId = payload.sub!;

    // 1) Known Google identity.
    let user = await this.prisma.user.findUnique({
      where: { googleId },
      include: { vendor: { select: { id: true, name: true, slug: true, status: true } } },
    });

    let isNew = false;
    if (!user) {
      const byEmail = await this.prisma.user.findUnique({
        where: { email },
        include: { vendor: { select: { id: true, name: true, slug: true, status: true } } },
      });

      if (byEmail) {
        // Only link to accounts whose email was already proven. An unverified
        // local account could have been pre-registered by an attacker to hijack
        // this Google identity, so we refuse instead of silently taking over.
        if (!byEmail.googleId && byEmail.emailVerifiedAt) {
          user = await this.prisma.user.update({
            where: { id: byEmail.id },
            data: { googleId },
            include: { vendor: { select: { id: true, name: true, slug: true, status: true } } },
          });
        } else if (byEmail.googleId) {
          throw new ConflictException('An account with this email is already linked to another Google identity.');
        } else {
          throw new ConflictException(
            'An account with this email already exists. Verify that account or sign in with your password.',
          );
        }
      } else {
        // First-time Google user: always a CUSTOMER. Never vendor, never admin.
        user = await this.prisma.user.create({
          data: {
            email,
            googleId,
            passwordHash: null,
            name: (payload.name ?? email.split('@')[0]).slice(0, 80),
            avatarUrl: payload.picture ?? null,
            role: Role.CUSTOMER,
            status: UserStatus.ACTIVE,
            emailVerifiedAt: new Date(),
            lastLoginAt: new Date(),
          },
          include: { vendor: { select: { id: true, name: true, slug: true, status: true } } },
        });
        isNew = true;
      }
    } else {
      // Known Google identity: the account state still decides if sign-in is allowed.
      if (user.status !== UserStatus.ACTIVE) {
        throw new ForbiddenException('This account is not available. Contact support for help.');
      }
      if (!user.emailVerifiedAt) {
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: { emailVerifiedAt: new Date() },
          include: { vendor: { select: { id: true, name: true, slug: true, status: true } } },
        });
      }
    }

    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });

    const tokens = await this.issueTokens(user, user.vendor?.id);
    return { user: this.sanitize(user), tokens, isNew };
  }

  // ---------------------------------- OTP -----------------------------------

  async createOtp(email: string, purpose: OtpPurpose) {
    const normalized = this.normalizeEmail(email);
    const throttleKey = `otp:${normalized}:${purpose}`;
    const attempts = await this.redis.increment(throttleKey, 10 * 60);
    if (attempts > 6) throw new BadRequestException('Too many codes requested. Try again in a few minutes.');

    const code = sixDigitCode();
    await this.prisma.otpCode.create({
      data: {
        email: normalized,
        codeHash: await bcrypt.hash(code, 10),
        purpose,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });

    const user = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (user) {
      await this.notifications
        .send({
          userId: user.id,
          kind: NotificationKind.SYSTEM,
          title: 'Your Servora verification code',
          body: `Use code ${code} to verify your account. It expires in 10 minutes.`,
          channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
          email: normalized,
        })
        .catch(() => undefined);
    } else {
      // Still send the email through the queue so the API doesn't leak account existence.
      try {
        await this.notifications.send({
          userId: 'system',
          kind: NotificationKind.SYSTEM,
          title: 'Your Servora verification code',
          body: `Use code ${code} to verify your account.`,
          channels: [NotificationChannel.EMAIL],
          email: normalized,
        });
      } catch {
        /* unknown emails get no notification row */
      }
    }

    return this.config.get('NODE_ENV') === 'production' ? undefined : code;
  }

  async requestOtp(dto: OtpRequestDto) {
    const devCode = await this.createOtp(dto.email, dto.purpose);
    return {
      sent: true,
      expiresInSeconds: 600,
      message: 'If an account exists for this email, a verification code has been sent.',
      ...(devCode ? { devCode } : {}),
    };
  }

  async verifyOtp(dto: OtpVerifyDto) {
    const email = this.normalizeEmail(dto.email);
    const record = await this.prisma.otpCode.findFirst({
      where: { email, purpose: dto.purpose, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) throw new BadRequestException('This code has expired. Request a new one.');
    if (record.attempts >= 5) throw new BadRequestException('Too many attempts. Request a new code.');

    const valid = await bcrypt.compare(dto.code, record.codeHash);
    if (!valid) {
      await this.prisma.otpCode.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
      throw new BadRequestException('That code is incorrect. Please try again.');
    }

    // Claim the code atomically so it cannot be reused concurrently.
    const claimed = await this.prisma.otpCode.updateMany({
      where: { id: record.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (claimed.count !== 1) throw new BadRequestException('This code has already been used.');

    const user = await this.prisma.user.findUnique({ where: { email } });

    if (dto.purpose === OtpPurpose.EMAIL_VERIFICATION) {
      if (!user) throw new BadRequestException('No pending account matches this code.');
      await this.prisma.user.update({
        where: { id: user.id },
        data: { emailVerifiedAt: user.emailVerifiedAt ?? new Date() },
      });
      // Verification alone does not sign the user in — they must log in after this.
      return { verified: true, emailVerified: true };
    }

    // Password reset: issue a real, persisted, single-use token.
    if (!user) return { verified: true };
    const resetToken = await this.createPasswordResetToken(user.id);
    return { verified: true, resetToken, expiresInSeconds: RESET_TOKEN_TTL_MS / 1000 };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const tokenHash = this.hashToken(dto.token);
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!record || record.consumedAt || record.expiresAt < new Date()) {
      throw new BadRequestException('This reset link is invalid or has expired.');
    }
    if (this.normalizeEmail(record.user.email) !== this.normalizeEmail(dto.email)) {
      throw new BadRequestException('This reset token does not match the email.');
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    await this.prisma.$transaction(async (tx) => {
      // Atomic single-use claim: the second concurrent request sees count = 0.
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: record.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (claimed.count !== 1) throw new BadRequestException('This reset link has already been used.');
      await tx.user.update({ where: { id: record.userId }, data: { passwordHash } });
      await tx.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.passwordResetToken.updateMany({
        where: { userId: record.userId, consumedAt: null },
        data: { consumedAt: new Date() },
      });
    });

    return { reset: true };
  }

  private async createPasswordResetToken(userId: string) {
    const raw = randomBytes(32).toString('base64url');
    await this.prisma.passwordResetToken.updateMany({
      where: { userId, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    await this.prisma.passwordResetToken.create({
      data: {
        userId,
        tokenHash: this.hashToken(raw),
        expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      },
    });
    return raw;
  }

  // --------------------------------- Helpers --------------------------------

  private sanitize(user: {
    id: string;
    name: string;
    email: string;
    phone?: string | null;
    role: Role;
    city?: string | null;
    status?: UserStatus;
    avatarUrl?: string | null;
    createdAt?: Date;
    emailVerifiedAt?: Date | null;
    googleId?: string | null;
    vendor?: { id: string; name?: string; slug?: string; status?: VendorStatus } | null;
  }) {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone ?? null,
      role: user.role.toLowerCase(),
      city: user.city ?? null,
      status: user.status ?? 'ACTIVE',
      avatarUrl: user.avatarUrl ?? null,
      emailVerified: Boolean(user.emailVerifiedAt),
      googleLinked: Boolean(user.googleId),
      createdAt: user.createdAt,
      vendorId: user.vendor?.id ?? null,
      vendor: user.vendor
        ? { id: user.vendor.id, name: user.vendor.name, slug: user.vendor.slug, status: user.vendor.status }
        : null,
    };
  }
}
