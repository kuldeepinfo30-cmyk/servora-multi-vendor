import { create } from 'zustand';
import { ApiError, apiRequest, setAccessToken, setRefreshHandler } from '@/lib/api';
import type { Role, Tone, User, UserVendor } from '@/lib/types';

/*
 * Auth state is backed entirely by the API. The access token lives in memory
 * only; the refresh token is an HttpOnly cookie that page scripts cannot read.
 * Nothing about the session is persisted to localStorage.
 */

type ApiRole = 'customer' | 'vendor' | 'admin';
export type OtpPurpose = 'EMAIL_VERIFICATION' | 'PASSWORD_RESET';

interface ApiUser {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: ApiRole;
  city: string | null;
  status: string;
  avatarUrl: string | null;
  emailVerified: boolean;
  googleLinked: boolean;
  createdAt?: string;
  vendorId: string | null;
  vendor: UserVendor | null;
}

interface SessionResponse {
  user: ApiUser;
  tokens: { accessToken: string; expiresIn: number };
}

interface RegisterApiResponse {
  user: ApiUser;
  verification: { required: boolean; email: string; purpose: OtpPurpose; devCode?: string };
}

export interface RegisterResult {
  user: User;
  verification: { required: boolean; email: string; purpose: OtpPurpose; devCode?: string };
}

export interface RegisterInput {
  name: string;
  email: string;
  phone: string;
  city: string;
  password: string;
  role: 'customer' | 'vendor';
  businessName?: string;
  categoryId?: string;
  area?: string;
}

export interface ProfilePatch {
  name?: string;
  phone?: string;
  city?: string;
  avatarUrl?: string | null;
}

const ROLE_TONE: Record<ApiRole, Tone> = {
  customer: 'brand',
  vendor: 'teal',
  admin: 'violet',
};

function toUser(raw: ApiUser): User {
  return {
    id: raw.id,
    name: raw.name,
    email: raw.email,
    phone: raw.phone ?? '',
    city: raw.city ?? '',
    role: raw.role,
    tone: ROLE_TONE[raw.role] ?? 'brand',
    status: (raw.status?.toLowerCase() as User['status']) ?? 'active',
    avatarUrl: raw.avatarUrl ?? null,
    emailVerified: raw.emailVerified,
    googleLinked: raw.googleLinked,
    createdAt: raw.createdAt,
    vendorId: raw.vendorId ?? undefined,
    vendor: raw.vendor ?? null,
  };
}

interface AuthState {
  user: User | null;
  /** False until the initial session restore has finished. */
  hydrated: boolean;
  /** True while a sign-in request is in flight. */
  pending: boolean;
  login: (email: string, password: string, remember?: boolean) => Promise<User>;
  googleSignIn: (credential: string) => Promise<{ user: User; isNew: boolean }>;
  hydrate: () => Promise<void>;
  refreshSession: () => Promise<boolean>;
  logout: () => Promise<void>;
  updateProfile: (patch: ProfilePatch) => Promise<User>;
}

let hydratePromise: Promise<void> | null = null;
let refreshPromise: Promise<boolean> | null = null;

export const useAuth = create<AuthState>()((set, get) => {
  const applySession = (session: SessionResponse | null) => {
    if (!session) {
      setAccessToken(null);
      set({ user: null });
      return;
    }
    setAccessToken(session.tokens.accessToken);
    set({ user: toUser(session.user) });
  };

  return {
    user: null,
    hydrated: false,
    pending: false,

    async login(email, password, remember = true) {
      set({ pending: true });
      try {
        const session = await apiRequest<SessionResponse>('/api/auth/login', {
          method: 'POST',
          body: { email: email.trim(), password, remember },
        });
        applySession(session);
        return toUser(session.user);
      } finally {
        set({ pending: false });
      }
    },

    async googleSignIn(credential) {
      set({ pending: true });
      try {
        const result = await apiRequest<SessionResponse & { isNew: boolean }>('/api/auth/google', {
          method: 'POST',
          body: { credential },
        });
        applySession(result);
        return { user: toUser(result.user), isNew: Boolean(result.isNew) };
      } finally {
        set({ pending: false });
      }
    },

    async refreshSession() {
      if (refreshPromise) return refreshPromise;
      refreshPromise = (async () => {
        try {
          const session = await apiRequest<SessionResponse>('/api/auth/refresh', {
            method: 'POST',
            timeoutMs: 6_000,
          });
          applySession(session);
          return true;
        } catch {
          applySession(null);
          return false;
        } finally {
          refreshPromise = null;
        }
      })();
      return refreshPromise;
    },

    async hydrate() {
      if (get().hydrated) return;
      if (!hydratePromise) {
        hydratePromise = (async () => {
          try {
            await get().refreshSession();
          } finally {
            set({ hydrated: true });
            hydratePromise = null;
          }
        })();
      }
      return hydratePromise;
    },

    async logout() {
      try {
        await apiRequest('/api/auth/logout', { method: 'POST' });
      } catch {
        /* Even if the server call fails, drop the local session. */
      }
      applySession(null);
    },

    async updateProfile(patch) {
      const current = get().user;
      if (!current) throw new ApiError('You need to sign in again.', 401);
      const updated = await apiRequest<{
        id: string;
        name: string;
        email: string;
        phone: string | null;
        city: string | null;
        role: ApiRole;
        avatarUrl: string | null;
      }>('/api/users/me', { method: 'PATCH', body: patch });

      const user: User = {
        ...current,
        id: updated.id,
        name: updated.name,
        email: updated.email,
        phone: updated.phone ?? '',
        city: updated.city ?? '',
        role: updated.role,
        tone: ROLE_TONE[updated.role] ?? current.tone,
        avatarUrl: updated.avatarUrl ?? null,
      };
      set({ user });
      return user;
    },
  };
});

// Let the API client refresh an expired access token once per request.
setRefreshHandler(() => useAuth.getState().refreshSession());

/** Create an account. No session is issued until the email is verified. */
export async function registerAccount(input: RegisterInput): Promise<RegisterResult> {
  const { role, ...rest } = input;
  const result = await apiRequest<RegisterApiResponse>('/api/auth/register', {
    method: 'POST',
    body: { ...rest, role: role === 'vendor' ? 'VENDOR' : 'CUSTOMER' },
  });
  return { ...result, user: toUser(result.user) };
}

export async function requestOtpCode(email: string, purpose: OtpPurpose) {
  return apiRequest<{ sent: boolean; expiresInSeconds: number; message: string; devCode?: string }>(
    '/api/auth/otp/request',
    { method: 'POST', body: { email: email.trim(), purpose } },
  );
}

export async function verifyOtpCode(email: string, code: string, purpose: OtpPurpose) {
  return apiRequest<{
    verified: boolean;
    emailVerified?: boolean;
    resetToken?: string;
    expiresInSeconds?: number;
  }>('/api/auth/otp/verify', { method: 'POST', body: { email: email.trim(), code, purpose } });
}

export async function resetPasswordWithToken(input: {
  email: string;
  token: string;
  password: string;
}) {
  return apiRequest<{ reset: boolean }>('/api/auth/reset-password', {
    method: 'POST',
    body: { email: input.email.trim(), token: input.token, password: input.password },
  });
}

export async function changePassword(input: { currentPassword: string; password: string }) {
  return apiRequest<{ updated: boolean }>('/api/auth/change-password', {
    method: 'POST',
    body: input,
  });
}

/** Begin the server-side Google redirect flow (state + nonce + PKCE). */
export async function startGoogleSignIn() {
  const { url } = await apiRequest<{ url: string; state: string }>('/api/auth/google/start');
  window.location.assign(url);
}

export const homePathForRole = (role: Role) =>
  role === 'admin'
    ? '/admin/dashboard'
    : role === 'vendor'
      ? '/vendor/dashboard'
      : '/customer/dashboard';
