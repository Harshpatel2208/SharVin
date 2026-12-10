import { Bell, CreditCard, Package, ShoppingBag, Users, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { SmartNotification } from './notificationService';

const icons = { ORDER: ShoppingBag, STOCK: Package, PAYMENT: CreditCard, CONNECTION: Users, GENERAL: Bell };

export function NotificationToast({ item, open, dismiss }: { item: SmartNotification; open: () => void; dismiss: () => void }) {
  const { t } = useI18n();
  const Icon = icons[item.category] ?? Bell;
  return <aside className="fixed inset-x-3 top-16 z-[60] mx-auto flex max-w-sm rounded-xl border border-slate-200 bg-white shadow-lg lg:inset-x-auto lg:bottom-6 lg:right-6 lg:top-auto lg:w-80" aria-live="polite">
    <button type="button" onClick={open} className="flex min-w-0 flex-1 items-center gap-2 p-3 text-left text-slate-900">
      <Icon className="size-5 shrink-0 text-blue-700" />
      <span className="min-w-0 flex-1"><strong className="block truncate text-sm">{item.title}</strong><span className="block truncate text-xs text-slate-600">{item.message}</span></span>
      <span className="shrink-0 text-xs font-semibold text-blue-700">{t('Open')} →</span>
    </button>
    <button type="button" className="px-3 text-slate-600" onClick={dismiss} aria-label={t('Close')}><X className="size-4" /></button>
  </aside>;
}
