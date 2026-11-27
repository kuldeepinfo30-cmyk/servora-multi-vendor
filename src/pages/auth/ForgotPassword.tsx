import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Mail, ShieldCheck } from 'lucide-react';
import { requestOtpCode } from '@/store/auth';
import { ApiError } from '@/lib/api';
import { toast } from '@/store/toast';
import { Button, Input } from '@/components/ui/primitives';
import { AuthLayout } from './AuthLayout';

export default function ForgotPasswordPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setError('Enter the email address linked to your account.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      // The API responds the same way whether or not the account exists, so this
      // page never reveals which emails are registered.
      const result = await requestOtpCode(value, 'PASSWORD_RESET');
      toast.success('Check your inbox', `If an account exists for ${value}, a reset code is on its way.`);
      navigate(`/verify-otp?email=${encodeURIComponent(value)}&purpose=PASSWORD_RESET`, {
        replace: true,
        state: { devCode: result.devCode },
      });
    } catch (err) {
      setError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'We could not send a reset code right now. Please try again shortly.',
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthLayout
      title="Reset your password"
      subtitle="Enter the email linked to your Servora account and we’ll send a one-time code to reset it."
      badge={
        <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-2.5 py-1 text-[10.5px] font-bold text-brand-700 ring-1 ring-brand-600/15">
          <ShieldCheck className="h-3.5 w-3.5" /> Account recovery
        </span>
      }
      footer={
        <p className="text-center text-[12.5px] text-ink-500">
          Remembered it?{' '}
          <Link to="/login" className="font-bold text-brand-700 hover:text-brand-800">Back to sign in</Link>
        </p>
      }
    >
      <form onSubmit={submit} className="space-y-4" noValidate>
        <Input
          label="Email address"
          name="email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setError('');
          }}
          error={error}
          icon={<Mail className="h-4 w-4" />}
          disabled={loading}
          hint="We’ll send a six-digit code that expires after 10 minutes."
        />
        <Button
          type="submit"
          size="lg"
          className="w-full"
          loading={loading}
          iconRight={!loading ? <ArrowRight className="h-4 w-4" /> : undefined}
        >
          {loading ? 'Sending code…' : 'Send reset code'}
        </Button>
        <div className="flex items-start gap-2.5 rounded-xl border border-ink-200 bg-ink-50/60 p-3.5">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />
          <p className="text-[10.5px] leading-5 text-ink-500">
            For your security, we never confirm whether an email is registered. Reset codes are single-use and expire
            quickly.
          </p>
        </div>
        <Link
          to="/login"
          className="inline-flex w-full items-center justify-center gap-1.5 text-[11.5px] font-semibold text-ink-500 hover:text-brand-700"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to sign in
        </Link>
      </form>
    </AuthLayout>
  );
}
