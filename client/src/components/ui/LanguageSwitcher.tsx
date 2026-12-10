import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Globe2, Plus, Trash2 } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { indianLanguageCodes, indianLanguages, type IndianLanguage } from '../../i18n/indianLanguages';
import type { TranslationKey } from '../../i18n/types';

export function LanguageSwitcher() {
  const { language, setLanguage, enabledLanguages, hydrated, installPack, removePack, t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const changing = useRef(false);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<IndianLanguage>();
  const [notice, setNotice] = useState<TranslationKey>();
  const available = indianLanguageCodes.filter((code) => !enabledLanguages.includes(code));
  const term = query.trim().normalize('NFC').toLowerCase();
  const matches = available.filter((code) => {
    const { name, nativeName } = indianLanguages[code];
    return [code, name, nativeName].some((text) => text.normalize('NFC').toLowerCase().includes(term));
  });

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  useEffect(() => { if (open && adding) search.current?.focus(); }, [open, adding]);

  const changePack = async (code: IndianLanguage, install: boolean) => {
    if (changing.current) return;
    setNotice(undefined);
    if (install && !indianLanguages[code].builtIn && !navigator.onLine) {
      setNotice('Connect to the internet once to download this language pack for offline use.');
      return;
    }
    changing.current = true;
    setBusy(code);
    try {
      await (install ? installPack(code) : removePack(code));
      setAdding(false);
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      setNotice(install && (!navigator.onLine || reason === 'offline') ? 'Connect to the internet once to download this language pack for offline use.'
        : install && reason === 'unavailable' ? 'This language pack is temporarily unavailable.'
        : install ? 'Could not download this language.' : 'Could not remove this language.');
    } finally {
      changing.current = false;
      setBusy(undefined);
    }
  };

  return <div ref={root} className="relative">
    <button ref={trigger} type="button" aria-expanded={open} aria-label={t('Language')} disabled={!hydrated}
      onClick={() => { setOpen(!open); setAdding(false); setNotice(undefined); }}
      className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-900 hover:bg-slate-50">
      <Globe2 aria-hidden="true" className="h-4 w-4" />
      <bdi lang={language}>{indianLanguages[language].nativeName}</bdi>
      <ChevronDown aria-hidden="true" className="h-4 w-4" />
    </button>
    {open && <section aria-label={t('Language')}
      className="absolute start-0 z-10 mt-1 max-h-[65dvh] w-72 max-w-[85vw] overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-xl md:start-auto md:end-0">
      {adding ? <>
        <button type="button" onClick={() => { setAdding(false); setNotice(undefined); }} className="min-h-10 w-full px-2 text-start font-semibold text-blue-800">{t('Back')}</button>
        <input ref={search} type="search" value={query} onChange={(event) => setQuery(event.target.value)}
          placeholder={t('Search Indian language (Marathi, Tamil, Punjabi...)')}
          aria-label={t('Search Indian language (Marathi, Tamil, Punjabi...)')}
          className="my-1 min-h-11 w-full rounded-lg border border-slate-300 px-2 text-sm text-slate-900" />
        <ul className="max-h-80 overflow-y-auto">
          {matches.map((code) => {
            const { name, nativeName, dir, builtIn } = indianLanguages[code];
            return <li key={code}><button type="button" disabled={!!busy} onClick={() => void changePack(code, true)}
              className="flex min-h-12 w-full items-center justify-between gap-2 rounded-lg px-2 text-start text-slate-900 hover:bg-slate-100 disabled:opacity-60">
              <span><bdi lang={code} dir={dir} className="block font-semibold">{nativeName}</bdi><span lang="en" className="text-sm text-slate-600">{name}</span></span>
              <span className="rounded-full bg-blue-50 px-2 py-1 text-xs font-semibold text-blue-800">{t(busy === code ? 'Downloading…' : builtIn ? 'Instant' : 'Download')}</span>
            </button></li>;
          })}
        </ul>
        {!matches.length && <p className="p-2 text-sm text-slate-700">{t(available.length ? 'No matching languages.' : 'All Indian languages are already added.')}</p>}
      </> : <>
        {enabledLanguages.map((code) => {
          const { nativeName, dir } = indianLanguages[code];
          return <div key={code} className="flex items-center gap-1">
            <button type="button" disabled={!!busy} aria-pressed={language === code}
              onClick={() => { setLanguage(code); setOpen(false); trigger.current?.focus(); }}
              className="flex min-h-12 flex-1 items-center justify-between rounded-lg px-2 text-start font-semibold text-slate-900 hover:bg-slate-100">
              <bdi lang={code} dir={dir}>{nativeName}</bdi>
              {language === code && <Check aria-hidden="true" className="h-5 w-5 text-emerald-700" />}
            </button>
            {code !== 'en' && <button type="button" disabled={!!busy} onClick={() => void changePack(code, false)}
              aria-label={t('Remove {language}', { language: nativeName })} className="grid h-11 w-11 place-items-center rounded-lg text-rose-700 hover:bg-rose-50">
              <Trash2 aria-hidden="true" className="h-5 w-5" />
            </button>}
          </div>;
        })}
        <button type="button" disabled={!!busy} onClick={() => { setAdding(true); setQuery(''); setNotice(undefined); }}
          className="flex min-h-12 w-full items-center gap-2 border-t border-slate-200 px-2 font-semibold text-blue-800">
          <Plus aria-hidden="true" className="h-5 w-5" />{t('Add Language')}
        </button>
      </>}
      {busy && adding && <p role="status" className="p-2 text-sm text-blue-800">{t('Downloading {{language}} for offline use…', { language: indianLanguages[busy].name })}</p>}
      {notice && <p role="status" className="p-2 text-sm font-medium text-rose-800">{t(notice)}</p>}
    </section>}
  </div>;
}
