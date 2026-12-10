import React, { useEffect, useState } from 'react';
import { Building2, KeyRound, Save, Settings2 } from 'lucide-react';
import { SellerPayoutSettings } from '../ledger/DirectPaymentDetails';
import { BusinessTier, useRole } from '../../context/RoleContext';
import { SchemeToggleCard } from '../wholesaler/SchemesManagerView';
import { useI18n } from '../../i18n/I18nContext';

interface BusinessProfile {
  email: string | null;
  isEmailVerified: boolean;
  businessTier: BusinessTier | null;
  whatsappNumber: string | null;
  schemesEnabled: boolean;
  tradeName: string;
  gstin: string;
  address: { addressLine1: string; addressLine2: string; city: string; state: string; postalCode: string };
  deliveryRadiusKm: number | null;
}

const emptyProfile: BusinessProfile = {
  email: null, isEmailVerified: false,
  businessTier: null, whatsappNumber: '', schemesEnabled: false,
  tradeName: '', gstin: '',
  address: { addressLine1: '', addressLine2: '', city: '', state: '', postalCode: '' },
  deliveryRadiusKm: null,
};

async function requestSettings(path: string, method = 'GET', payload?: unknown) {
  const response = await fetch(path, {
    method,
    headers: {
      'Content-Type': 'application/json',
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    credentials: 'include',
  });
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(typeof body.error === 'string' ? body.error : body.error?.message || 'Settings could not be saved.');
  return body.data;
}

export const BusinessSettingsView: React.FC = () => {
  const { user, setSession } = useRole();
  const { t } = useI18n();
  const [profile, setProfile] = useState<BusinessProfile>(emptyProfile);
  const [alwaysShowPosCustomer, setAlwaysShowPosCustomer] = useState(
    () => localStorage.getItem('sharvin_pos_always_show_customer') === 'true',
  );
  const [newPin, setNewPin] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [isSavingPin, setIsSavingPin] = useState(false);
  const [profileMessage, setProfileMessage] = useState('');
  const [pinMessage, setPinMessage] = useState('');
  const [profileError, setProfileError] = useState('');
  const [pinError, setPinError] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [pendingEmail, setPendingEmail] = useState('');
  const [emailOtp, setEmailOtp] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailError, setEmailError] = useState('');
  const [emailVerified, setEmailVerified] = useState(false);

  const submitEmail = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (emailBusy) return;
    setEmailBusy(true);
    setEmailError('');
    setEmailVerified(false);
    try {
      if (!pendingEmail) {
        const result = await requestSettings('/api/v1/auth/email/request-change', 'POST', { email: newEmail.trim() });
        setPendingEmail(result.pendingEmail);
      } else {
        const result = await requestSettings('/api/v1/auth/email/verify-change', 'POST', { email: pendingEmail, otp: emailOtp });
        setProfile((current) => ({ ...current, email: result.email, isEmailVerified: result.isEmailVerified }));
        if (user) setSession({ ...user, email: result.email });
        setPendingEmail('');
        setNewEmail('');
        setEmailOtp('');
        setEmailVerified(true);
      }
    } catch (error) {
      setEmailError(error instanceof Error ? error.message : t('Could not update your business email.'));
    } finally { setEmailBusy(false); }
  };

  useEffect(() => {
    let mounted = true;
    requestSettings('/api/v1/auth/profile')
      .then((data: BusinessProfile) => { if (mounted) setProfile({ ...emptyProfile, ...data, address: { ...emptyProfile.address, ...data.address } }); })
      .catch((error) => { if (mounted) setProfileError(error instanceof Error ? error.message : 'Could not load business profile.'); })
      .finally(() => { if (mounted) setIsLoading(false); });
    return () => { mounted = false; };
  }, []);

  const saveProfile = async (event: React.FormEvent) => {
    event.preventDefault();
    setProfileError('');
    setProfileMessage('');
    const gstin = profile.gstin.trim().toUpperCase();
    if (gstin && !/^[A-Z0-9]{15}$/.test(gstin)) {
      setProfileError('GSTIN must be exactly 15 alphanumeric characters.');
      return;
    }
    setIsSavingProfile(true);
    try {
      const data = await requestSettings('/api/v1/auth/profile', 'PATCH', {
        tradeName: profile.tradeName, whatsappNumber: profile.whatsappNumber, gstin,
        address: profile.address, deliveryRadiusKm: profile.deliveryRadiusKm,
      });
      setProfile({ ...emptyProfile, ...data, address: { ...emptyProfile.address, ...data.address } });
      if (user) setSession({
        ...user,
        businessName: data.tradeName,
        whatsappNumber: data.whatsappNumber,
        profile: { ...user.profile, gstNumber: data.gstin || null, schemesEnabled: data.schemesEnabled },
      });
      setProfileMessage('Business profile saved.');
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : 'Could not save business profile.');
    } finally { setIsSavingProfile(false); }
  };

  const savePin = async (event: React.FormEvent) => {
    event.preventDefault();
    setPinError('');
    setPinMessage('');
    if (!/^\d{4}$/.test(newPin)) { setPinError('Enter a 4-digit numeric PIN.'); return; }
    setIsSavingPin(true);
    try {
      await requestSettings('/api/v1/auth/pin', 'PATCH', { newPin });
      setNewPin('');
      setPinMessage('Master Owner PIN updated.');
    } catch (error) {
      setPinError(error instanceof Error ? error.message : 'Could not update Master Owner PIN.');
    } finally { setIsSavingPin(false); }
  };

  const updateAddress = (field: keyof BusinessProfile['address'], value: string) => {
    setProfile((current) => ({ ...current, address: { ...current.address, [field]: value } }));
  };

  const toggleAlwaysShowPosCustomer = () => {
    setAlwaysShowPosCustomer((current) => {
      const next = !current;
      localStorage.setItem('sharvin_pos_always_show_customer', String(next));
      return next;
    });
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 bg-slate-50 pb-10">
      <header>
        <p className="text-xs font-semibold uppercase tracking-wide text-blue-700">{t("Business Settings")}</p>
        <h1 className="mt-1 text-2xl font-bold text-slate-900">{t("Settings")}</h1>
        <p className="mt-1 text-sm text-slate-500">{t("Manage your business profile and account security.")}</p>
      </header>

      {isLoading ? <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">{t("Loading business settings…")}</div> : (
        <>
          {user?.canSell && user.roleName === 'owner' && <SellerPayoutSettings />}
          <SchemeToggleCard enabled={profile.schemesEnabled} onChanged={(value) => setProfile((current) => ({ ...current, schemesEnabled: value }))} />
          <form onSubmit={submitEmail} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 text-base shadow-sm sm:p-7">
            <h2 className="text-lg font-bold text-slate-900">{t('Business Email (Optional — For Alerts & Backup)')}</h2>
            <p className="break-all text-slate-700">{profile.isEmailVerified && profile.email ? profile.email : t('Not linked yet')}</p>
            {pendingEmail ? <div className="space-y-3">
              <p role="status" className="break-words text-slate-700">{t('Code sent to {email}. It expires in 10 minutes.', { email: pendingEmail })}</p>
              <label className="block font-semibold">{t('Verification code')}
                <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required
                  value={emailOtp} onChange={(e) => setEmailOtp(e.target.value.replace(/\D/g, ''))}
                  className="mt-1 block min-h-12 w-full max-w-xs rounded-xl border border-slate-300 px-3 text-base tabular-nums" />
              </label>
            </div> : <label className="block font-semibold">{t('New business email')}
              <input type="email" autoComplete="email" required maxLength={254} value={newEmail} onChange={(e) => setNewEmail(e.target.value)}
                className="mt-1 block min-h-12 w-full rounded-xl border border-slate-300 px-3 text-base" />
            </label>}
            {emailError && <p role="alert" className="text-rose-800">{emailError}</p>}
            {emailVerified && <p role="status" className="text-emerald-800">{t('Business email verified.')}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={emailBusy} className="min-h-12 rounded-xl bg-blue-700 px-4 font-semibold text-white disabled:opacity-50">
                {t(emailBusy ? 'Loading…' : pendingEmail ? 'Verify Code' : 'Send 6-Digit Code')}
              </button>
              {pendingEmail && <button type="button" disabled={emailBusy} onClick={() => { setPendingEmail(''); setEmailOtp(''); setEmailError(''); }}
                className="min-h-12 rounded-xl border border-slate-300 px-4 font-semibold">{t('Go back')}</button>}
            </div>
          </form>
          <form onSubmit={saveProfile} className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
            <div className="flex items-center gap-3 border-b border-slate-100 pb-4">
              <Building2 className="h-5 w-5 text-blue-600" />
              <div><h2 className="font-semibold text-slate-900">{t("Business Profile")}</h2><p className="text-xs text-slate-500">{t("Details used for trade, compliance, and delivery.")}</p></div>
            </div>
            {profileError && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{profileError}</p>}
            {profileMessage && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700">{profileMessage}</p>}
            <div className="grid gap-4 sm:grid-cols-2">
              {profile.businessTier && <div className="sm:col-span-2"><span className="rounded-full bg-blue-50 px-3 py-1 text-sm font-semibold capitalize text-blue-800">{profile.businessTier}</span></div>}
              <label className="text-sm font-medium text-slate-700 sm:col-span-2">{t("Shop WhatsApp Number")}
                <input type="tel" inputMode="numeric" pattern="[0-9]{10}" maxLength={10} value={profile.whatsappNumber ?? ''} onChange={(event) => setProfile({ ...profile, whatsappNumber: event.target.value.replace(/\D/g, '') })} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-base text-slate-900" />
                <span className="mt-1 block text-sm text-slate-500">{t("Customer bills will open in your own WhatsApp number — ₹0 cost")}</span>
              </label>
              <label className="text-sm font-medium text-slate-700">{t("Trade Name")}<input required minLength={2} value={profile.tradeName} onChange={(e) => setProfile({ ...profile, tradeName: e.target.value })} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>
              <label className="text-sm font-medium text-slate-700">{t("GSTIN (optional)")}<input value={profile.gstin} maxLength={15} onChange={(e) => setProfile({ ...profile, gstin: e.target.value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase() })} pattern="[A-Z0-9]{15}" title={t("Enter exactly 15 alphanumeric characters")} placeholder={t("15-character GSTIN")} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 uppercase text-slate-900" /></label>
              <label className="text-sm font-medium text-slate-700 sm:col-span-2">{t("Address Line 1")}<input value={profile.address.addressLine1} onChange={(e) => updateAddress('addressLine1', e.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>
              <label className="text-sm font-medium text-slate-700 sm:col-span-2">{t("Address Line 2")}<input value={profile.address.addressLine2} onChange={(e) => updateAddress('addressLine2', e.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>
              <label className="text-sm font-medium text-slate-700">{t("City")}<input value={profile.address.city} onChange={(e) => updateAddress('city', e.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>
              <label className="text-sm font-medium text-slate-700">{t("State")}<input value={profile.address.state} onChange={(e) => updateAddress('state', e.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>
              <label className="text-sm font-medium text-slate-700">{t("Postal Code")}<input value={profile.address.postalCode} onChange={(e) => updateAddress('postalCode', e.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>
              {profile.deliveryRadiusKm !== null && <label className="text-sm font-medium text-slate-700">{t("Delivery Radius (km)")}<input required type="number" min="0" max="500" value={profile.deliveryRadiusKm} onChange={(e) => setProfile({ ...profile, deliveryRadiusKm: Number(e.target.value) })} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>}
            </div>
            <button type="submit" disabled={isSavingProfile} className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"><Save className="h-4 w-4" />{isSavingProfile ? 'Saving…' : 'Save Business Profile'}</button>
          </form>

          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
            <div className="flex items-center gap-3 border-b border-slate-100 pb-4">
              <Settings2 className="h-5 w-5 text-blue-600" />
              <div><h2 className="font-semibold text-slate-900">{t("POS / Billing Preferences")}</h2><p className="text-xs text-slate-500">{t("Choose how optional billing details appear at the counter.")}</p></div>
            </div>
            <div className="flex items-start justify-between gap-5">
              <div>
                <p id="always-show-customer-label" className="text-sm font-semibold text-slate-900">{t("Always show Customer Details on POS")}</p>
                <p id="always-show-customer-help" className="mt-1 max-w-2xl text-sm leading-5 text-slate-500">{t("Recommended for Electronics, Appliances & Warranty-based businesses. Keeps Customer Name & Phone visible outside Advanced Entry.")}</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={alwaysShowPosCustomer}
                aria-labelledby="always-show-customer-label"
                aria-describedby="always-show-customer-help"
                onClick={toggleAlwaysShowPosCustomer}
                className={`relative mt-0.5 h-7 w-12 shrink-0 rounded-full transition-colors ${alwaysShowPosCustomer ? 'bg-blue-600' : 'bg-slate-300'}`}
              >
                <span aria-hidden="true" className={`pointer-events-none absolute left-1 top-1 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${alwaysShowPosCustomer ? 'translate-x-5' : 'translate-x-0'}`} />
              </button>
            </div>
          </section>

          <form onSubmit={savePin} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
            <div className="flex items-center gap-3 border-b border-slate-100 pb-4">
              <KeyRound className="h-5 w-5 text-blue-600" />
              <div><h2 className="font-semibold text-slate-900">{t("Security")}</h2><p className="text-xs text-slate-500">{t("Set a new 4-digit Master Owner PIN.")}</p></div>
            </div>
            {pinError && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{pinError}</p>}
            {pinMessage && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700">{pinMessage}</p>}
            <label className="block max-w-xs text-sm font-medium text-slate-700">{t("New Master Owner PIN")}<input required type="password" inputMode="numeric" autoComplete="new-password" pattern="[0-9]{4}" maxLength={4} value={newPin} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 4))} placeholder={t("4 digits")} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900" /></label>
            <button type="submit" disabled={isSavingPin || newPin.length !== 4} className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"><KeyRound className="h-4 w-4" />{isSavingPin ? 'Updating…' : 'Update PIN'}</button>
          </form>
        </>
      )}
    </div>
  );
};
