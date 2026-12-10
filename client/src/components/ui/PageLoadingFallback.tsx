import React from 'react';
import { useI18n } from '../../i18n/I18nContext';

export const PageLoadingFallback: React.FC = () => {
  const { t } = useI18n();

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-h-[50dvh] flex-col items-center justify-center gap-4 p-8"
    >
      <div aria-hidden="true" className="flex h-12 w-12 items-center justify-center">
        <div className="h-10 w-10 rounded-full border-4 border-slate-200 border-t-blue-700 motion-safe:animate-spin" />
      </div>
      <p className="text-base font-bold text-slate-700">
        {t('Loading…')}
      </p>
    </div>
  );
};
