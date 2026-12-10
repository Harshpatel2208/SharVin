import { createPortal } from 'react-dom';
import type { TranslationKey } from '../i18n/types';
import { useI18n } from '../i18n/I18nContext';
import { useState } from 'react';
import { X } from 'lucide-react';
import { ModalBackdrop } from '../components/ui/DismissOnOutsideClick';
import type { EventType } from './sharvinDb';
import { dismissConflict, flushOutbox, retryConflict, useOfflineSync } from './syncEngine';

const labels: Record<EventType, TranslationKey> = {
  pos_sale: 'POS bill', cart_add_item: 'Add to restock cart', cart_update_qty: 'Update cart quantity', stock_adjust: 'Stock adjustment',
};
const button = 'inline-flex min-h-12 items-center justify-center rounded-xl px-4 font-semibold disabled:opacity-50';
const neutral = button + ' border border-slate-300 bg-white text-slate-900';
const primary = button + ' bg-blue-700 text-white hover:bg-blue-800';

export function SyncStatus({ tenantId }: { tenantId?: string }) {
  const { t, language } = useI18n();
  const state = useOfflineSync(tenantId);
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState<number>();
  const [failure, setFailure] = useState('');
  if (!tenantId) return null;
  const { conflictCount, pendingCount } = state;
  const label = conflictCount ? t(conflictCount === 1 ? "{count} sync issue" : "{count} sync issues", { count: conflictCount }) :
    !state.isOnline ? `${t('Offline')}${pendingCount ? ` (${pendingCount})` : ''}` :
    pendingCount ? t(state.isSyncing ? "Syncing ({count})" : "{count} pending", { count: pendingCount }) : t('Online');
  const color = conflictCount ? 'bg-rose-100 text-rose-900' : !state.isOnline ? 'bg-amber-100 text-amber-950' :
    pendingCount ? 'bg-blue-100 text-blue-900' : 'bg-emerald-50 text-emerald-900';
  const run = async (id: number, action: () => Promise<void>) => {
    setWorking(id); setFailure('');
    try { await action(); }
    catch { setFailure(t('Could not update the saved action. Try again.')); }
    finally { setWorking(undefined); }
  };
  const timestamp = (value: string) => new Date(value).toLocaleString(`${language}-IN`);
  return <>
    <button type="button" aria-label={`${t('Open sync status')}. ${label}`} onClick={() => setOpen(true)}
      className={`mr-2 inline-flex min-h-12 max-w-[9rem] shrink-0 items-center gap-1.5 rounded-xl px-2 text-sm font-bold sm:px-3 ${color}`}>
      {state.isOnline && !pendingCount && !conflictCount && <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-emerald-600" />}
      <span className="truncate">{label}</span>
    </button>
    {open && createPortal(<ModalBackdrop onClose={() => setOpen(false)} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4">
      <section data-modal-regions data-modal-card role="dialog" aria-modal="true" aria-labelledby="sync-title" className="max-h-[90dvh] w-full max-w-lg space-y-4 overflow-auto rounded-2xl bg-white p-5 text-base text-slate-900">
        <header data-modal-header className="flex items-center justify-between">
          <h2 id="sync-title" className="text-xl font-bold">{t('Offline Sync')}</h2>
          <button type="button" aria-label={t('Close sync status')} onClick={() => setOpen(false)} className="grid h-12 w-12 place-items-center rounded-xl hover:bg-slate-100"><X /></button>
        </header>
<div data-modal-body>
        <dl className="space-y-2 rounded-xl bg-slate-50 p-4">
          <div className="flex justify-between gap-2"><dt>{t('Connection')}</dt><dd className="font-semibold">{state.isOnline ? t('Online') : t('Offline')}</dd></div>
          <div className="flex justify-between gap-2"><dt>{t('Last synced')}</dt><dd>{state.lastSyncedAt ? timestamp(state.lastSyncedAt) : t('No saved actions synced yet')}</dd></div>
          <div className="flex justify-between gap-2"><dt>{t('Pending actions')}</dt><dd className="font-semibold">{pendingCount}</dd></div>
        </dl>
        {state.pendingEvents.length > 0 && <ul className="space-y-1">
          {state.pendingEvents.map((event) => <li key={event.clientEventId} className="flex flex-wrap justify-between gap-2">
            <span>{t(labels[event.eventType])}{event.receipt?.billNumber ? ` · ${event.receipt.billNumber}` : ''}</span>
            <time dateTime={event.clientTimestamp}>{timestamp(event.clientTimestamp)}</time>
          </li>)}
        </ul>}
        {state.recentConflicts.map((event) => <article key={event.clientEventId} className="space-y-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-950">
          <h3 className="font-bold">{t(labels[event.eventType])}{event.receipt?.billNumber ? ` · ${event.receipt.billNumber}` : ''}</h3>
          <p>{event.errorMessage ?? t('This action could not sync.')}</p>
          <div className="flex gap-2">
            <button type="button" className={primary} disabled={working !== undefined || !state.isOnline}
              onClick={() => void run(event.localId!, () => retryConflict(event.localId!, tenantId))}>{t('Retry')}</button>
            <button type="button" className={neutral} disabled={working !== undefined}
              onClick={() => void run(event.localId!, () => dismissConflict(event.localId!, tenantId))}>{t('Dismiss')}</button>
          </div>
        </article>)}
        {(failure || state.lastError) && <p role="alert" className="font-semibold text-rose-800">{failure || state.lastError}</p>}
        </div>
<button data-modal-footer type="button" className={button + ' w-full border border-blue-700 bg-blue-700 text-white disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-600 disabled:opacity-100'} disabled={!state.isOnline || state.isSyncing || !pendingCount}
          onClick={() => void flushOutbox(tenantId)}>{state.isSyncing ? t('Syncing…') : t('Sync Now')}</button>
      </section>
    </ModalBackdrop>, document.body)}
  </>;
}
