import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, CheckCircle2, Eye, EyeOff, LockKeyhole, ShieldCheck } from 'lucide-react';
import {
  requestOtpCode,
  resetPasswordWithToken,
  verifyOtpCode,
  type OtpPurpose,
} from '@/store/auth';
import { ApiError } from '@/lib/api';
import { toast } from '@/store/toast';
import { cn } from '@/lib/utils';
import { Button, Input } from '@/components/ui/primitives';
import { AuthLayout } from './AuthLayout';

const RESEND_SECONDS = 60;

const errorMessage = (err: unknown, fallback: string) =>
  err instanceof ApiError || err instanceof Error ? err.message : fallback;

export default function VerifyOtpPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  const email = (params.get('email') ?? '').trim();
  const purpose: OtpPurpose = params.get('purpose') === 'PASSWORD_RESET' ? 'PASSWORD_RESET' : 'EMAIL_VERIFICATION';
  const isReset = purpose === 'PASSWORD_RESET';
  const initialState = (location.state ?? null) as { devCode?: string } | null;

  const [digits, setDigits] = useState<string[]>(['', '', '', '', '', '']);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [step, setStep] = useState<'code' | 'password' | 'done'>('code');
  const [seconds, setSeconds] = useState(RESEND_SECONDS);
  const [resending, setResending] = useState(false);
  const [devCode, setDevCode] = useState<string | null>(initialState?.devCode ?? null);
  const refs = useRef<Array<HTMLInputElement | null>>([]);

  // Password-reset second step.
  const [resetToken, setResetToken] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    if (step === 'code') refs.current[0]?.focus();
  }, [step]);

  useEffect(() => {
    if (seconds <= 0) return;
    const t = window.setInterval(() => setSeconds((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearInterval(t);
  }, [seconds]);

  const code = digits.join('');

  const setDigit = (index: number, value: string) => {
    const clean = value.replace(/\D/g, '');
    if (!clean) {
      setDigits((d) => d.map((v, i) => (i === index ? '' : v)));
      return;
    }
    const chars = clean.slice(0, 6 - index).split('');
    setDigits((d) => {
      const next = [...d];
      chars.forEach((c, offset) => {
        if (index + offset < 6) next[index + offset] = c;
      });
      return next;
    });
    const nextIndex = Math.min(5, index + chars.length);
    refs.current[nextIndex]?.focus();
    setError('');
  };

  const onKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !digits[index] && index > 0) {
      refs.current[index - 1]?.focus();
    }
    if (e.key === 'ArrowLeft' && index > 0) refs.current[index - 1]?.focus();
    if (e.key === 'ArrowRight' && index < 5) refs.current[index + 1]?.focus();
  };

  const verify = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!email) {
      setError('We could not find your email address. Please start again.');
      return;
    }
    if (code.length < 6) {
      setError('Enter all six digits from the email.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const result = await verifyOtpCode(email, code, purpose);
      if (isReset) {
        if (!result.resetToken) {
          setError('This reset code is no longer valid. Request a new one.');
          return;
        }
        setResetToken(result.resetToken);
        setStep('password');
        toast.success('Code confirmed', 'Choose a new password to finish resetting.');
        return;
      }
      setStep('done');
      toast.success('Email verified', 'Your account is active — you can sign in now.');
      window.setTimeout(() => navigate('/login?verified=1', { replace: true }), 1200);
    } catch (err) {
      setError(errorMessage(err, 'We could not verify that code. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  const savePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < 8) {
      setError('Use at least 8 characters for your new password.');
      return;
    }
    if (password !== confirm) {
      setError('Both passwords must match.');
      return;
    }
    setSavingPassword(true);
    setError('');
    try {
      await resetPasswordWithToken({ email, token: resetToken, password });
      setStep('done');
      toast.success('Password updated', 'Sign in with your new password.');
      window.setTimeout(() => navigate('/login?reset=1', { replace: true }), 1200);
    } catch (err) {
      setError(errorMessage(err, 'We could not reset your password. Please try again.'));
    } finally {
      setSavingPassword(false);
    }
  };

  const resend = async () => {
    if (seconds > 0 || resending || !email) return;
    setResending(true);
    setError('');
    try {
      const result = await requestOtpCode(email, purpose);
      setSeconds(RESEND_SECONDS);
      setDevCode(result.devCode ?? null);
      toast.success('Code sent', `A new code is on its way to ${email}.`);
    } catch (err) {
      setError(errorMessage(err, 'We could not resend a code right now. Please try again shortly.'));
    } finally {
      setResending(false);
    }
  };

  const title =
    step === 'done'
      ? isReset
        ? 'Password updated'
        : 'You’re verified'
      : step === 'password'
        ? 'Choose a new password'
        : isReset
          ? 'Reset your password'
          : 'Verify your email';

  const subtitle =
    step === 'done'
      ? isReset
        ? 'Your password has been changed. Taking you to sign in…'
        : 'Your email is confirmed and your account is active. Taking you to sign in…'
      : step === 'password'
        ? 'Enter a new password for your account. This will sign you out everywhere else.'
        : 'We sent a six-digit code to your inbox. Enter it below to continue.';

  return (
    <AuthLayout
      title={title}
      subtitle={subtitle}
      badge={
        <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-2.5 py-1 text-[10.5px] font-bold text-brand-700 ring-1 ring-brand-600/15">
          <ShieldCheck className="h-3.5 w-3.5" /> One-time verification
        </span>
      }
      footer={
        <p className="text-center text-[12.5px] text-ink-500">
          Wrong email?{' '}
          <Link to="/register" className="font-bold text-brand-700 hover:text-brand-800">Start over</Link>
          {' · '}
          <Link to="/login" className="font-semibold text-ink-500 hover:text-brand-700">Sign in</Link>
        </p>
      }
    >
      {step === 'done' ? (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-8 text-center">
          <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-white text-emerald-600 shadow-soft ring-1 ring-emerald-100">
            <CheckCircle2 className="h-7 w-7" />
          </span>
          <p className="mt-3 text-[14px] font-bold text-ink-900">
            {isReset ? 'Password updated successfully' : 'Email verified successfully'}
          </p>
          <p className="mt-1 text-[11.5px] text-ink-500">Redirecting to the sign-in page.</p>
          <div className="mx-auto mt-4 h-1 w-40 overflow-hidden rounded-full bg-emerald-100">
            <div className="h-full animate-[shimmer_1.2s_infinite] rounded-full bg-emerald-500" style={{ width: '70%' }} />
          </div>
        </div>
      ) : step === 'password' ? (
        <form onSubmit={savePassword} className="space-y-4" noValidate>
          <div className="rounded-xl border border-ink-200 bg-ink-50/60 px-3.5 py-2.5 text-[11.5px] text-ink-600">
            Resetting password for <span className="font-bold text-ink-900">{email}</span>
          </div>

          {error && <ErrorBox message={error} />}

          <Input
            label="New password"
            type={showPassword ? 'text' : 'password'}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setError('');
            }}
            autoComplete="new-password"
            placeholder="At least 8 characters"
            icon={<LockKeyhole className="h-4 w-4" />}
            suffix={
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="pointer-events-auto text-ink-400 transition hover:text-ink-700"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            }
            disabled={savingPassword}
          />

          <Input
            label="Confirm new password"
            type={showPassword ? 'text' : 'password'}
            value={confirm}
            onChange={(e) => {
              setConfirm(e.target.value);
              setError('');
            }}
            autoComplete="new-password"
            placeholder="Re-enter your password"
            icon={<LockKeyhole className="h-4 w-4" />}
            disabled={savingPassword}
          />

          <Button type="submit" size="lg" className="w-full" loading={savingPassword}>
            {savingPassword ? 'Updating…' : 'Update password'}
          </Button>
        </form>
      ) : (
        <form onSubmit={verify} className="space-y-4" noValidate>
          <div className="rounded-xl border border-ink-200 bg-ink-50/60 px-3.5 py-2.5 text-[11.5px] text-ink-600">
            {email ? (
              <>
                Code sent to <span className="font-bold text-ink-900">{email}</span>
              </>
            ) : (
              'We could not find your email address.'
            )}
          </div>

          {error && <ErrorBox message={error} />}

          <div>
            <label className="field-label">6-digit code</label>
            <div className="grid grid-cols-6 gap-2">
              {digits.map((d, i) => (
                <input
                  key={i}
                  ref={(el) => {
                    refs.current[i] = el;
                  }}
                  value={d}
                  onChange={(e) => setDigit(i, e.target.value)}
                  onKeyDown={(e) => onKeyDown(i, e)}
                  inputMode="numeric"
                  autoComplete={i === 0 ? 'one-time-code' : 'off'}
                  maxLength={6}
                  aria-label={`Digit ${i + 1}`}
                  disabled={loading || !email}
                  className={cn(
                    'h-12 w-full rounded-xl border bg-white text-center font-display text-lg font-extrabold text-ink-900 transition focus:outline-none focus:ring-4 disabled:bg-ink-50',
                    error
                      ? 'border-rose-300 focus:border-rose-400 focus:ring-rose-500/10'
                      : 'border-ink-200 focus:border-brand-400 focus:ring-brand-500/10',
                  )}
                />
              ))}
            </div>
          </div>

          <Button
            type="submit"
            size="lg"
            className="w-full"
            loading={loading}
            disabled={!email}
            iconLeft={!loading ? <LockKeyhole className="h-4 w-4" /> : undefined}
          >
            {loading ? 'Verifying…' : isReset ? 'Verify code' : 'Verify & activate account'}
          </Button>

          <div className="flex items-center justify-between text-[11px]">
            <span className="text-ink-400">
              {seconds > 0 ? `Resend available in 0:${String(seconds).padStart(2, '0')}` : 'Didn’t get the code?'}
            </span>
            <button
              type="button"
              disabled={seconds > 0 || resending || !email}
              onClick={resend}
              className="font-bold text-brand-700 transition hover:text-brand-800 disabled:cursor-not-allowed disabled:text-ink-300"
            >
              {resending ? 'Sending…' : 'Resend code'}
            </button>
          </div>

          {devCode && (
            <div className="rounded-xl border border-ink-200 bg-ink-50/60 p-3">
              <p className="text-[10.5px] leading-5 text-ink-500">
                <strong className="font-bold text-ink-700">Development code:</strong>{' '}
                <span className="font-mono text-[12px] font-bold tracking-[0.2em] text-ink-900">{devCode}</span>
              </p>
            </div>
          )}

          <p className="rounded-xl border border-brand-100 bg-brand-50/60 p-3 text-[10.5px] leading-5 text-brand-900">
            The code expires after 10 minutes and can be used once. If it expires, request a new one.
          </p>

          <Link
            to="/login"
            className="inline-flex w-full items-center justify-center gap-1.5 text-[11.5px] font-semibold text-ink-500 hover:text-brand-700"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to sign in
          </Link>
        </form>
      )}
    </AuthLayout>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
      <p className="text-[11.5px] leading-5 text-rose-700">{message}</p>
    </div>
  );
}
