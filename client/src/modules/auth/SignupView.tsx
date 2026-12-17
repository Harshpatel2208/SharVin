import type { TranslationKey } from '../../i18n/types';
import { useI18n } from '../../i18n/I18nContext';
import { LanguageSwitcher } from '../../components/ui/LanguageSwitcher';
import React, { useEffect, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { ArrowRight, Building2, Check, Eye, EyeOff, Store, X } from 'lucide-react';
import { BusinessTier, SignUpInput, useRole } from '../../context/RoleContext';

type SignupForm = SignUpInput & { businessTier: BusinessTier; email: string; gstNumber: string };
const initialForm: SignupForm = {
  fullName: '',
  businessName: '',
  businessTier: 'retailer',
  email: '',
  gstNumber: '',
  password: '',
  phoneNumber: '',
};

const tierOptions: { value: BusinessTier; label: TranslationKey }[] = [
  { value: 'retailer', label: 'Retailer / Shop' },
  { value: 'wholesaler', label: 'Wholesaler' },
  { value: 'distributor', label: 'Distributor' },
  { value: 'factory', label: 'Factory / Brand' },
];

export const SignupView: React.FC<{ verificationOnly?: boolean }> = ({ verificationOnly = false }) => {
  const { t } = useI18n();
  const location = useLocation();
  const deliveryFailed = verificationOnly && Boolean((location.state as { deliveryFailed?: boolean } | null)?.deliveryFailed);
  const { isAuthenticated, user, signup, verifyEmail, resendVerificationOtp } = useRole();
  const [form, setForm] = useState(initialForm);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [showPasswordGuidance, setShowPasswordGuidance] = useState(false);
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [error, setError] = useState(() => deliveryFailed ? 'We could not send the verification email. Please try again shortly.' : '');
  const [submitting, setSubmitting] = useState(false);
  const [verificationEmail, setVerificationEmail] = useState(() => sessionStorage.getItem('sharvin_pending_verification_email') || '');
  const [otp, setOtp] = useState('');
  const [cooldown, setCooldown] = useState(() => verificationOnly && !deliveryFailed ? 60 : 0);
  const [approvalPending, setApprovalPending] = useState(false);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((remaining) => Math.max(0, remaining - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  if (isAuthenticated) return <Navigate to={user?.userType === 'wholesaler' ? '/wholesaler/orders' : '/pos'} replace />;
  if (verificationOnly && !verificationEmail) return <Navigate to="/login" replace />;

  const update = <K extends keyof SignupForm>(key: K, value: SignupForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');

    if (!/^\d{10}$/.test(form.phoneNumber)) {
      setError('Phone number must contain exactly 10 digits.');
      return;
    }

    if (form.password.length < 8 || !/[A-Za-z]/.test(form.password) || !/\d/.test(form.password)) {
      setError('Use at least 8 characters, including a letter and a number.');
      return;
    }
    if (new TextEncoder().encode(form.password).length > 72) {
      setError('Password is too long. Use no more than 72 bytes.');
      return;
    }

    if (form.password !== confirmPassword) {
      setError('Password and confirm password do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await signup({ ...form, email: form.email.trim().toLowerCase() || undefined });
      if (result.status === 'PENDING_VERIFICATION') {
        setVerificationEmail(result.email);
        setCooldown(60);
      }
      if (result.status === 'PENDING_APPROVAL') setApprovalPending(true);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'Unable to create your account. Please retry.';
      setError(message);
      if (message.includes('could not send the verification email')) {
        const email = form.email.trim().toLowerCase();
        setVerificationEmail(email);
        sessionStorage.setItem('sharvin_pending_verification_email', email);
        setCooldown(0);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const verify = async (event: React.FormEvent) => {
    event.preventDefault();
    if (otp.length !== 6) return;
    setError('');
    setSubmitting(true);
    try {
      if (await verifyEmail(verificationEmail, otp) === 'PENDING_APPROVAL') setApprovalPending(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Invalid or expired code. Please try again.');
      setOtp('');
    } finally {
      setSubmitting(false);
    }
  };

  const resend = async () => {
    setError('');
    setSubmitting(true);
    try {
      await resendVerificationOtp(verificationEmail);
      setCooldown(60);
      setOtp('');
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'Unable to resend the code right now.';
      setError(message);
      if (!verificationOnly && message.includes('could not deliver to this email address')) {
        setVerificationEmail('');
        sessionStorage.removeItem('sharvin_pending_verification_email');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const inputClass = 'mt-1.5 w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm outline-none transition focus:border-blue-500 focus:ring-4 focus:ring-blue-100';
  const passwordChecks = [
    { label: t('At least 8 characters'), met: form.password.length >= 8 },
    { label: t('One letter'), met: /[A-Za-z]/.test(form.password) },
    { label: t('One number'), met: /\d/.test(form.password) },
  ];
  const unmetPasswordChecks = passwordChecks.filter((check) => !check.met);
  const passwordCharactersRemaining = Math.max(0, 8 - form.password.length);

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-10 pb-24 flex items-center justify-center">
      <section className="w-full max-w-xl rounded-3xl border border-slate-200 bg-white p-7 shadow-xl sm:p-9">
        <div className="mb-3 flex justify-end"><LanguageSwitcher /></div>
        <div className="mx-auto mb-5 grid h-14 w-14 place-items-center rounded-2xl bg-blue-600 text-white shadow-lg shadow-blue-600/20">
          <Building2 className="h-7 w-7" />
        </div>
        <header className="text-center">
          <h1 className="text-2xl font-extrabold tracking-tight text-slate-900">{verificationEmail ? t('Verify your email') : t('Create your SharVin account')}</h1>
          <p className="mt-2 text-sm text-slate-500">{verificationEmail ? t("Enter the 6-digit code sent to {email}.", { email: verificationEmail }) : t('Set up your business workspace to get started.')}</p>
        </header>

        {approvalPending ? <div role="status" className="mt-6 rounded-xl bg-blue-50 p-5 text-center text-blue-950">
          <h2 className="text-xl font-bold">Account approval pending</h2>
          <p className="mt-2">Your signup is complete. You can sign in after SharVin approves your account.</p>
          <a href="/login" className="mt-4 inline-flex min-h-12 items-center rounded-xl bg-blue-700 px-5 font-bold text-white">Go to sign in</a>
        </div> : !verificationEmail ? <form className="mt-7 grid gap-4 sm:grid-cols-2" onSubmit={submit}>
          <label className="text-sm font-semibold text-slate-700">
            {t('Owner Full Name')}
            <input required minLength={2} maxLength={120} autoComplete="name" value={form.fullName} onChange={(event) => update('fullName', event.target.value)} className={inputClass} />
          </label>
          <label className="text-sm font-semibold text-slate-700">
            {t('Shop / Business Name')}
            <input required minLength={2} maxLength={160} autoComplete="organization" value={form.businessName} onChange={(event) => update('businessName', event.target.value)} className={inputClass} />
          </label>
          <fieldset className="sm:col-span-2">
            <legend className="mb-2 text-base font-semibold text-slate-900">{t('Business Tier')}</legend>
            <div className="grid grid-cols-2 gap-2">
              {tierOptions.map(({ value, label }) => (
                <label key={value} className="relative cursor-pointer">
                  <input type="radio" name="businessTier" value={value} checked={form.businessTier === value} onChange={() => update('businessTier', value)} className="peer sr-only" />
                  <span className="flex min-h-[56px] items-center justify-center rounded-xl border border-slate-300 px-2 text-center text-base font-semibold text-slate-700 peer-checked:border-blue-600 peer-checked:bg-blue-50 peer-checked:text-blue-800 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-600">{t(label)}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <label className="text-sm font-semibold text-slate-700">
            {t('10-Digit Mobile Number')}
            <input required type="tel" inputMode="numeric" autoComplete="tel" pattern="[0-9]{10}" minLength={10} maxLength={10} title={t('Enter exactly 10 digits')} value={form.phoneNumber} onChange={(event) => update('phoneNumber', event.target.value.replace(/\D/g, '').slice(0, 10))} className={inputClass} placeholder="9876543210" />
          </label>
          <label className="text-sm font-semibold text-slate-700 sm:col-span-2">
            {t('Email')}
            <span className="block text-xs font-normal text-slate-500">{t('Optional — you can add later in Settings')}</span>
            <input type="email" maxLength={254} autoComplete="email" value={form.email} onChange={(event) => update('email', event.target.value)} className={inputClass} placeholder="you@business.com" />
          </label>
          <label className="text-sm font-semibold text-slate-700 sm:col-span-2">
            {t('GSTIN')}
            <span className="block text-xs font-normal text-slate-500">{t('Optional — you can add later in Settings')}</span>
            <input maxLength={15} pattern="[A-Z0-9]{15}" value={form.gstNumber} onChange={(event) => update('gstNumber', event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} className={inputClass} />
          </label>
          <label
            className="text-sm font-semibold text-slate-700 sm:col-span-2"
            onFocusCapture={() => setShowPasswordGuidance(true)}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                setPasswordTouched(true);
                setShowPasswordGuidance(false);
              }
            }}
          >
            {t('Password')}
            <span className="relative mt-1.5 block">
              <input required type={showPassword ? 'text' : 'password'} minLength={8} maxLength={72} autoComplete="new-password" value={form.password} onChange={(event) => update('password', event.target.value)} className={`${inputClass} mt-0 pr-12`} />
              <button type="button" onClick={() => setShowPassword((visible) => !visible)} className="absolute inset-y-0 right-0 grid w-11 place-items-center text-slate-500 hover:text-slate-800" aria-label={showPassword ? t('Hide password') : t('Show password')}>
                {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
              </button>
            </span>
            {(showPasswordGuidance || (passwordTouched && unmetPasswordChecks.length > 0)) && unmetPasswordChecks.length > 0 && <span className={`mt-2 block rounded-xl p-3 ${showPasswordGuidance ? 'bg-slate-50' : 'border border-rose-200 bg-rose-50'}`} aria-live="polite">
              {showPasswordGuidance && <span className="mb-2 block text-xs font-semibold text-slate-600">
                {t("{count} characters", { count: form.password.length })} · {passwordCharactersRemaining === 0 ? t('Minimum length complete') : t("{count} more needed", { count: passwordCharactersRemaining })}
              </span>}
              <span className="grid gap-1.5 sm:grid-cols-2">
                {unmetPasswordChecks.map((check) => (
                  <span key={check.label} className={`flex items-center gap-1.5 text-xs font-medium ${showPasswordGuidance ? 'text-slate-500' : 'text-rose-700'}`}>
                    <X className="h-3.5 w-3.5" />
                    {check.label}
                  </span>
                ))}
              </span>
            </span>}
          </label>
          <label className="text-sm font-semibold text-slate-700 sm:col-span-2">
            {t('Confirm password')}
            <span className="relative mt-1.5 block">
              <input required type={showConfirmPassword ? 'text' : 'password'} minLength={8} maxLength={72} autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} className={`${inputClass} mt-0 pr-12`} />
              <button type="button" onClick={() => setShowConfirmPassword((visible) => !visible)} className="absolute inset-y-0 right-0 grid w-11 place-items-center text-slate-500 hover:text-slate-800" aria-label={showConfirmPassword ? t('Hide confirm password') : t('Show confirm password')}>
                {showConfirmPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
              </button>
            </span>
            {confirmPassword && (
              <span className={`mt-1.5 flex items-center gap-1.5 text-xs font-medium ${form.password === confirmPassword ? 'text-emerald-700' : 'text-rose-700'}`}>
                {form.password === confirmPassword ? <Check className="h-3.5 w-3.5" /> : <X className="h-3.5 w-3.5" />}
                {form.password === confirmPassword ? t('Passwords match') : t('Passwords do not match')}
              </span>
            )}
          </label>
          {error && <p role="alert" className="sm:col-span-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</p>}
          <button disabled={submitting} className="sm:col-span-2 mt-1 flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 font-bold text-white transition hover:bg-blue-700 disabled:cursor-wait disabled:opacity-60">
            {form.businessTier === 'retailer' ? <Store className="h-4 w-4" /> : <Building2 className="h-4 w-4" />}
            {submitting ? t('Creating account…') : t('Create business account')}
            {!submitting && <ArrowRight className="h-4 w-4" />}
          </button>
        </form> : <form className="mt-7 space-y-4" onSubmit={verify}>
          <label className="block text-sm font-semibold text-slate-700">
            {t('Verification code')}
            <input required autoFocus autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={otp} onChange={(event) => setOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} className={`${inputClass} text-center font-mono text-2xl font-extrabold tracking-[0.55em]`} placeholder="••••••" />
          </label>
          <p className="text-center text-xs text-slate-500">{t('The code expires 10 minutes after it was sent.')}</p>
          {error && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</p>}
          <button disabled={submitting || otp.length !== 6} className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 font-bold text-white transition hover:bg-blue-700 disabled:cursor-wait disabled:opacity-60">
            {submitting ? t('Verifying…') : t('Verify email and continue')}
          </button>
          <div className="text-center text-sm text-slate-500">
            {cooldown > 0 ? <span>{t("Resend code in {seconds}s", { seconds: cooldown })}</span> : <button type="button" onClick={() => void resend()} disabled={submitting} className="font-bold text-blue-700 hover:text-blue-800 disabled:opacity-50">{t('Resend code')}</button>}
          </div>
          {verificationOnly ? <Link to="/login" replace onClick={() => sessionStorage.removeItem('sharvin_pending_verification_email')} className="block text-center text-xs font-semibold text-slate-500 hover:text-slate-700">{t('Sign in')}</Link> : <button type="button" onClick={() => { setVerificationEmail(''); setOtp(''); setError(''); sessionStorage.removeItem('sharvin_pending_verification_email'); }} className="block w-full text-center text-xs font-semibold text-slate-500 hover:text-slate-700">{t('Use a different email')}</button>}
        </form>}
        {!verificationEmail && <p className="mt-6 text-center text-sm text-slate-500">{t('Already have an account?')} <Link to="/login" className="font-bold text-blue-700 hover:text-blue-800">{t('Sign in')}</Link></p>}
      </section>
    </main>
  );
};
