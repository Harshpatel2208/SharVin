import { useState } from 'react';
import { useRole } from '../../context/RoleContext';
import { useI18n } from '../../i18n/I18nContext';

export function SessionExpiryWarning() {
  const { sessionExpiringSoon, renewSession } = useRole();
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  if (!sessionExpiringSoon) return null;

  const staySignedIn = async () => {
    setPending(true);
    setFailed(false);
    try {
      await renewSession();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };

  return (
    <aside className="fixed inset-x-3 top-3 z-50 mx-auto max-w-lg rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-950 shadow-lg" aria-label={t('Session expiring soon')}>
      <p role="status" className="font-semibold">{t('Your session expires within 15 minutes because you have been inactive.')}</p>
      {failed && <p role="alert" className="mt-2 text-sm">{t('Could not extend your session. Check your connection and try again.')}</p>}
      <button type="button" disabled={pending} onClick={() => void staySignedIn()}
        className="mt-3 min-h-11 rounded-lg bg-blue-700 px-4 font-semibold text-white hover:bg-blue-800 disabled:opacity-60">
        {pending ? t('Saving…') : t('Stay signed in')}
      </button>
    </aside>
  );
}
