import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { RouteFallback } from '@/components/layout/RouteFallback';
import type { Role } from '@/lib/types';
import { useAuth } from '@/store/auth';

export function ProtectedRoute({ role }: { role: Role }) {
  const user = useAuth((s) => s.user);
  const hydrated = useAuth((s) => s.hydrated);
  const location = useLocation();

  // Wait for the session restore to finish, otherwise a page refresh would
  // bounce a signed-in user to the login screen before the cookie is checked.
  if (!hydrated) {
    return <RouteFallback label="Checking your session" />;
  }

  if (!user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }

  if (user.role !== role) {
    return <Navigate to="/403" replace state={{ from: location.pathname, attempted: role }} />;
  }

  return <Outlet />;
}
