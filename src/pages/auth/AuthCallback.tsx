import { useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { RouteFallback } from '@/components/layout/RouteFallback';
import { homePathForRole, useAuth } from '@/store/auth';

/**
 * Landing page for the server-side Google redirect flow. The server has
 * already verified the Google ID token and set the HttpOnly refresh cookie,
 * so all that is left is to restore the session and route by role.
 */
export default function AuthCallback() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const hydrated = useAuth((s) => s.hydrated);
  const user = useAuth((s) => s.user);
  const hydrate = useAuth((s) => s.hydrate);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (!hydrated) return;
    if (params.get('status') !== 'ok' || !user) {
      navigate('/login?google=failed', { replace: true });
      return;
    }
    navigate(homePathForRole(user.role), { replace: true });
  }, [hydrated, user, params, navigate]);

  return <RouteFallback label="Finishing Google sign-in" />;
}
