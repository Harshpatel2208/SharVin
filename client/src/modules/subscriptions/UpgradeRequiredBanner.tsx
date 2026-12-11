import { CreditCard } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { isSharVinAndroidApp } from '../public/androidApp';
import { canViewBilling, UpgradeDetails } from './types';

export const EARLY_ACCESS_UNLOCK_ALL = import.meta.env.VITE_ENFORCE_PAYWALL !== 'true';

export function UpgradeRequiredBanner({ message, details }: { message: string; details?: UpgradeDetails }) {
  const { user } = useRole();
  if (EARLY_ACCESS_UNLOCK_ALL || isSharVinAndroidApp) return null;
  return <section role="alert" className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-base text-amber-950">
    <h2 className="flex items-center gap-2 font-bold"><CreditCard aria-hidden="true" className="h-5 w-5" /> Plan upgrade required</h2>
    <p>{message}</p>
    {details?.feature === 'pos_sale' && details.monthlyPosBillLimit != null && <p className="font-semibold">
      {details.currentMonthPosBills ?? 0} / {details.monthlyPosBillLimit} monthly POS bills
    </p>}
    {canViewBilling(user?.roleName) ? <Link to="/billing" className="inline-flex min-h-12 items-center rounded-xl bg-blue-700 px-4 font-semibold text-white hover:bg-blue-800">
      Open Plan &amp; Billing
    </Link> : <p className="font-semibold">Ask your business owner to update the plan.</p>}
  </section>;
}
