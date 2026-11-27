/**
 * Small API client shared by the storefront and the auth store.
 *
 * Auth uses a short-lived access token (sent as a Bearer header) plus an
 * HttpOnly refresh cookie handled entirely by the server. The token lives in
 * memory only — it is never written to localStorage.
 */

const configuredUrl = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '');

/** Empty string means "same origin", which is what you want behind a proxy. */
export const API_URL = configuredUrl || (import.meta.env.DEV ? 'http://localhost:4000' : '');

/** The server could not be reached at all (offline or wrong VITE_API_URL). */
export class ApiUnavailable extends Error {
  constructor(message = 'The service is unreachable right now. Please try again.') {
    super(message);
    this.name = 'ApiUnavailable';
  }
}

/** The server answered with a 4xx/5xx and a structured error. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let accessToken: string | null = null;
let refreshHandler: (() => Promise<boolean>) | null = null;

/** Set (or clear) the in-memory access token used for authenticated calls. */
export function setAccessToken(token: string | null) {
  accessToken = token;
}

export function getAccessToken() {
  return accessToken;
}

/** Registered by the auth store so expired tokens can be refreshed once. */
export function setRefreshHandler(handler: (() => Promise<boolean>) | null) {
  refreshHandler = handler;
}

interface Envelope<T> {
  success?: boolean;
  data?: T;
  error?: { code?: string; message?: string | string[] };
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Endpoints under this path handle their own auth and must never be retried. */
const AUTH_PATH = '/api/auth/';

async function send<T>(
  path: string,
  options: RequestOptions,
  retryOnUnauthorized: boolean,
): Promise<T> {
  const { method = 'GET', body, timeoutMs = 12_000 } = options;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${API_URL}${path}`, {
      method,
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    const payload = (await response.json().catch(() => null)) as Envelope<T> | T | null;

    if (!response.ok) {
      const error = (payload as Envelope<T> | null)?.error;
      const rawMessage = error?.message;
      const message = Array.isArray(rawMessage)
        ? rawMessage.join(' ')
        : rawMessage || `Request failed (${response.status}).`;

      if (
        response.status === 401 &&
        retryOnUnauthorized &&
        refreshHandler &&
        !path.startsWith(AUTH_PATH)
      ) {
        const refreshed = await refreshHandler();
        if (refreshed) {
          return send<T>(path, options, false);
        }
      }

      throw new ApiError(message, response.status, error?.code);
    }

    if (payload && typeof payload === 'object' && 'success' in payload) {
      return (payload as Envelope<T>).data as T;
    }
    return payload as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiUnavailable('The server took too long to respond. Please try again.');
    }
    throw new ApiUnavailable(
      error instanceof Error && error.message
        ? `Could not reach the server: ${error.message}`
        : undefined,
    );
  } finally {
    window.clearTimeout(timer);
  }
}

export function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return send<T>(path, options, true);
}
