import React, { useEffect, useRef } from 'react';
import { Navigate, Outlet, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';

const loginRedirectKey = 'sharvin_protected_login_redirect';

export const RequireAuth: React.FC = () => {
  const { ready, isAuthenticated } = useRole();
  const { key, pathname } = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  const redirectedEntry = useRef<string | null>(null);

  useEffect(() => {
    if (!ready) return;
    if (isAuthenticated) {
      redirectedEntry.current = null;
      sessionStorage.removeItem(loginRedirectKey);
      return;
    }
    if (redirectedEntry.current === key) return;
    redirectedEntry.current = key;
    if (navigationType === 'POP' && sessionStorage.getItem(loginRedirectKey) === 'true') {
      navigate('/', { replace: true });
      return;
    }
    sessionStorage.setItem(loginRedirectKey, 'true');
    navigate('/login', { replace: true, state: { from: pathname } });
  }, [isAuthenticated, key, navigate, navigationType, pathname, ready]);

  if (!ready || !isAuthenticated) return <div className="min-h-screen grid place-items-center text-slate-600">Checking your session…</div>;
  return <Outlet />;
};

interface ProtectedViewGuardProps {
  children?: React.ReactNode;
  permission?: string;
  allowedRoles?: Array<'retailer' | 'wholesaler' | 'driver'>;
}

export const ProtectedViewGuard: React.FC<ProtectedViewGuardProps> = ({ children, permission, allowedRoles }) => {
  const { hasPermission, role } = useRole();
  if (allowedRoles && !allowedRoles.includes(role)) return <Navigate to="/forbidden" replace />;
  if (permission && !hasPermission(permission)) return <Navigate to="/forbidden" replace />;
  return children ? <>{children}</> : <Outlet />;
};
