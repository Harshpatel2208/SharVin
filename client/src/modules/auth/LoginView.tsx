import { useI18n } from '../../i18n/I18nContext';
import { LanguageSwitcher } from '../../components/ui/LanguageSwitcher';
import React, { useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Building2, Eye, EyeOff, LockKeyhole, Store } from 'lucide-react';
import { useRole } from '../../context/RoleContext';
const DevQuickLogin = import.meta.env.DEV ? React.lazy(() =>
  import('./DevQuickLogin').then(({ DevQuickLogin }) => ({ default: DevQuickLogin }))
) : null;

export const LoginView: React.FC = () => {
  const { t } = useI18n();
  const { isAuthenticated, login, role, hasPermission, user } = useRole();
  const location = useLocation();
  const navigate = useNavigate();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const from = (location.state as { from?: unknown } | null)?.from;
  const allowed = (from === '/pos' && role === 'retailer' && hasPermission('pos.sell')) ||
    (from === '/wholesaler/orders' && role === 'wholesaler' && hasPermission('orders.read')) ||
    ((typeof from === 'string' && /^\/admin(?:\/(?:users|payments|offers|website|reports|feedback|announcements|audit|support))?$/.test(from)) && user?.principalKind === 'owner');
  if (isAuthenticated) return <Navigate to={allowed && typeof from === 'string' ? from : '/'} replace state={null} />;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const result = await login(identifier.trim(), password);
      if (result.status === 'PENDING_VERIFICATION') {
        navigate('/verify-email', { replace: true, state: { deliveryFailed: result.deliveryFailed } });
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to sign in. Check your credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  const fillCredentials = (nextIdentifier: string, nextPassword?: string) => {
    setIdentifier(nextIdentifier);
    if (nextPassword) setPassword(nextPassword);
    setError('');
  };

  return (
    <main className="min-h-screen bg-slate-50 flex flex-col items-center justify-center px-4 py-10 pb-24">
      <section className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-8 shadow-xl">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <Link to="/" replace className="inline-flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm font-semibold text-blue-700 hover:bg-blue-50 focus-visible:outline-2 focus-visible:outline-blue-600">
            <ArrowLeft aria-hidden="true" className="h-4 w-4" /> {t('Back to Home')}
          </Link>
          <LanguageSwitcher />
        </div>
        <div className="mx-auto mb-6 grid h-14 w-14 place-items-center rounded-2xl bg-blue-600 text-white shadow-lg shadow-blue-600/20">
          <Building2 className="h-7 w-7" />
        </div>
        <div className="text-center">
          <h1 className="text-2xl font-extrabold tracking-tight text-slate-900">{t('Sign in to SharVin')}</h1>
          <p className="mt-2 text-sm text-slate-500">{t('Use your business or staff account credentials.')}</p>
        </div>
        <form className="mt-8 space-y-5" onSubmit={submit}>
          <label className="block text-sm font-semibold text-slate-700">
            {t('Phone number or email')}
            <input
              autoComplete="username"
              required
              value={identifier}
              onChange={(event) => setIdentifier(event.target.value)}
              className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal outline-none transition focus:border-blue-500 focus:ring-4 focus:ring-blue-100"
              placeholder="you@business.com"
            />
          </label>
          <div className="text-sm font-semibold text-slate-700">
            <label htmlFor="login-password" className="block">{t('Password')}</label>
            <div className="relative mt-2">
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="w-full rounded-xl border border-slate-300 py-3 pl-4 pr-12 font-normal outline-none transition focus:border-blue-500 focus:ring-4 focus:ring-blue-100"
                placeholder={t('Enter your password')}
              />
              <button
                type="button"
                onClick={() => setShowPassword((visible) => !visible)}
                aria-label={showPassword ? t('Hide password') : t('Show password')}
                className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-r-xl text-slate-500 hover:text-slate-800 focus-visible:outline-2 focus-visible:outline-blue-500"
              >
                {showPassword ? <EyeOff aria-hidden="true" className="h-5 w-5" /> : <Eye aria-hidden="true" className="h-5 w-5" />}
              </button>
            </div>
          </div>
          {error && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</p>}
          <button disabled={submitting} className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 font-bold text-white transition hover:bg-blue-700 disabled:cursor-wait disabled:opacity-60">
            <LockKeyhole className="h-4 w-4" />
            {submitting ? t('Signing in…') : t('Sign in')}
          </button>
        </form>
        <div className="mt-7 flex items-center justify-center gap-5 border-t border-slate-100 pt-5 text-xs text-slate-500">
          <span className="inline-flex items-center gap-1"><Store className="h-3.5 w-3.5" />{t('Retailers')}</span>
          <span className="inline-flex items-center gap-1"><Building2 className="h-3.5 w-3.5" />{t('Wholesalers & staff')}</span>
        </div>
        <p className="mt-5 text-center text-sm text-slate-500">
          {t('New to SharVin?')} <Link to="/signup" className="font-bold text-blue-700 hover:text-blue-800">{t('Create an account')}</Link>
        </p>
      </section>
      {import.meta.env.DEV && DevQuickLogin && <React.Suspense fallback={null}><DevQuickLogin onFillCredentials={fillCredentials} /></React.Suspense>}
    </main>
  );
};
