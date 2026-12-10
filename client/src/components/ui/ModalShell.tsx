import { useId, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { ModalBackdrop } from './DismissOnOutsideClick';

export function ModalShell({ title, children, footer, onClose, busy = false }: {
  title: ReactNode; children: ReactNode; footer: ReactNode; onClose: () => void; busy?: boolean;
}) {
  const titleId = useId();
  const { t } = useI18n();
  return <ModalBackdrop onClose={() => { if (!busy) onClose(); }}>
    <section data-modal-shell role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy}
      className="relative flex max-h-[calc(100dvh-1.5rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl sm:max-h-[90dvh]">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
        <h2 id={titleId} className="min-w-0 break-words text-lg font-bold text-slate-900">{title}</h2>
        <button type="button" disabled={busy} aria-label={t('Close')} onClick={onClose} className="grid size-10 shrink-0 place-items-center rounded-lg hover:bg-slate-100 disabled:opacity-50"><X className="size-5" /></button>
      </header>
      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
      <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-slate-200 bg-slate-50/80 px-5 py-3.5">{footer}</footer>
    </section>
  </ModalBackdrop>;
}
