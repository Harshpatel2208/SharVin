import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useRole } from '../context/RoleContext';
import { sharvinDb } from '../offline/sharvinDb';
import { en } from './en';
import { gu } from './gu';
import { hi } from './hi';
import { indianLanguages, isIndianLanguage, type IndianLanguage } from './indianLanguages';
import { cacheVisitedShell, downloadPack, isDictionary, isExtraLanguage, type LanguagePack } from './languagePacks';
import { isLanguage, languages, type Translate } from './types';

const dictionaries = { en, gu, hi };
const preferenceKey = 'sharvin_lang';
const enabledKey = 'sharvin_enabled_languages';
const pendingKey = 'sharvin_lang_pending';
type Pending = { language: IndianLanguage; tenantId: string | null };
const I18nContext = createContext<{
  language: IndianLanguage;
  enabledLanguages: IndianLanguage[];
  hydrated: boolean;
  setLanguage: (value: IndianLanguage) => void;
  installPack: (code: IndianLanguage) => Promise<void>;
  removePack: (code: IndianLanguage) => Promise<void>;
  t: Translate;
} | null>(null);

function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* Keep current-session state if browser storage is unavailable. */ }
}

function readEnabled(): IndianLanguage[] | null {
  try {
    const value: unknown = JSON.parse(read(enabledKey) ?? 'null');
    return Array.isArray(value) ? [...new Set<IndianLanguage>(['en', ...value.filter(isIndianLanguage)])] : null;
  } catch { return null; }
}

function readPending(): Pending | null {
  try {
    const value = JSON.parse(read(pendingKey) ?? 'null');
    return value && isIndianLanguage(value.language) && (value.tenantId === null || typeof value.tenantId === 'string') ? value : null;
  } catch { return null; }
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const { ready, user, isOfflineSession } = useRole();
  const tenantId = user?.id ?? null;
  const preferred = user?.preferredLanguage;
  const [enabledLanguages, setEnabled] = useState<IndianLanguage[]>(() => readEnabled() ?? [...languages]);
  const [language, setValue] = useState<IndianLanguage>(() => {
    const saved = read(preferenceKey);
    return isIndianLanguage(saved) ? saved : 'en';
  });
  const [packs, setPacks] = useState<LanguagePack[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const pending = useRef<Pending | null>(readPending());
  const hydratedTenant = useRef<string | null>(null);
  const inFlight = useRef(false);
  const activeTenant = useRef(tenantId);
  const [revision, setRevision] = useState(0);
  activeTenant.current = tenantId;

  const apply = useCallback((value: IndianLanguage) => {
    setValue(value);
    write(preferenceKey, value);
  }, []);

  const keepPending = useCallback((value: Pending | null) => {
    pending.current = value;
    write(pendingKey, value ? JSON.stringify(value) : null);
  }, []);

  const choose = useCallback((value: IndianLanguage, owner: string | null) => {
    apply(value);
    if (owner) write(preferenceKey + ':' + owner, value);
    keepPending({ language: value, tenantId: owner });
    setRevision((current) => current + 1);
  }, [apply, keepPending]);

  const changeEnabled = useCallback((values: IndianLanguage[]) => {
    setEnabled(values);
    write(enabledKey, JSON.stringify(values));
  }, []);

  useEffect(() => {
    let active = true;
    const restore = (rows: LanguagePack[]) => {
      if (!active) return;
      const installed = rows.filter((row) => isExtraLanguage(row.code) && isDictionary(row.dictionary));
      const savedEnabled = readEnabled() ?? [...languages, ...installed.map(({ code }) => code)];
      const enabled = savedEnabled.filter((code) => isLanguage(code) || installed.some((row) => row.code === code));
      setPacks(installed);
      changeEnabled(enabled);
      const wanted = read(preferenceKey);
      if (isIndianLanguage(wanted) && enabled.includes(wanted)) apply(wanted);
      else apply('en');
      setHydrated(true);
    };
    void sharvinDb.languagePacks.toArray().then(restore, () => restore([]));
    return () => { active = false; };
  }, [apply, changeEnabled]);

  const setLanguage = useCallback((value: IndianLanguage) => {
    if (hydrated && enabledLanguages.includes(value)) choose(value, tenantId);
  }, [choose, enabledLanguages, hydrated, tenantId]);

  const installPack = useCallback(async (code: IndianLanguage) => {
    if (enabledLanguages.includes(code)) {
      choose(code, tenantId);
      return;
    }
    if (isExtraLanguage(code)) {
      const pack = packs.find((row) => row.code === code) ?? await downloadPack(code);
      await sharvinDb.languagePacks.put(pack);
      await cacheVisitedShell();
      setPacks((current) => [...current.filter((row) => row.code !== code), pack]);
    }
    changeEnabled([...enabledLanguages, code]);
    if (tenantId === activeTenant.current) choose(code, tenantId);
  }, [changeEnabled, choose, enabledLanguages, packs, tenantId]);

  const removePack = useCallback(async (code: IndianLanguage) => {
    if (code === 'en') return;
    if (isExtraLanguage(code)) {
      await sharvinDb.languagePacks.delete(code);
      setPacks((current) => current.filter((row) => row.code !== code));
    }
    changeEnabled(enabledLanguages.filter((value) => value !== code));
    if (language === code) choose('en', activeTenant.current);
  }, [changeEnabled, choose, enabledLanguages, language]);

  useEffect(() => {
    if (!ready || !hydrated || hydratedTenant.current === tenantId) return;
    hydratedTenant.current = tenantId;
    if (!tenantId) return;
    const choice = pending.current;
    if (choice && (choice.tenantId === null || choice.tenantId === tenantId) && enabledLanguages.includes(choice.language)) {
      keepPending({ ...choice, tenantId });
      apply(choice.language);
      write(preferenceKey + ':' + tenantId, choice.language);
      return;
    }
    const saved = read(preferenceKey + ':' + tenantId);
    const candidate = isOfflineSession && saved ? saved : preferred;
    // The saved local pack remains usable offline, even if the profile has an older preference.
    const selected = isExtraLanguage(language) && enabledLanguages.includes(language)
      ? language
      : isIndianLanguage(candidate) && enabledLanguages.includes(candidate) ? candidate : language;
    apply(selected);
    write(preferenceKey + ':' + tenantId, selected);
  }, [ready, hydrated, tenantId, preferred, isOfflineSession, enabledLanguages, language, apply, keepPending]);

  const syncPreference = useCallback(async () => {
    const target = pending.current;
    if (!navigator.onLine || inFlight.current || !target?.tenantId || activeTenant.current !== target.tenantId) return;
    inFlight.current = true;
    try {
      const response = await fetch('/api/v1/auth/language', {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Sharvin-Sync-Tenant': target.tenantId },
        body: JSON.stringify({ language: target.language }),
      });
      if (response.ok && pending.current === target) keepPending(null);
    } catch {
      // Retry when the device reconnects.
    } finally {
      inFlight.current = false;
      if (pending.current && pending.current !== target) setRevision((current) => current + 1);
    }
  }, [keepPending]);

  useEffect(() => {
    if (ready && hydrated) void syncPreference();
  }, [ready, hydrated, tenantId, revision, syncPreference]);

  useEffect(() => {
    window.addEventListener('online', syncPreference);
    return () => window.removeEventListener('online', syncPreference);
  }, [syncPreference]);

  useLayoutEffect(() => {
    document.documentElement.lang = language;
    document.documentElement.dir = indianLanguages[language].dir;
  }, [language]);

  const dictionary = isLanguage(language) ? dictionaries[language] : packs.find((pack) => pack.code === language)?.dictionary ?? en;
  const t = useCallback<Translate>((key, values) =>
    dictionary[key].replace(/\{\{([a-zA-Z]\w*)\}\}|\{([a-zA-Z]\w*)\}/g, (match, double: string | undefined, single: string | undefined) =>
      String(values?.[double ?? single ?? ''] ?? match)),
  [dictionary]);

  if (!hydrated && isExtraLanguage(language)) return null;
  return <I18nContext.Provider value={{ language, enabledLanguages, hydrated, setLanguage, installPack, removePack, t }}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const context = useContext(I18nContext);
  if (!context) throw new Error('useI18n requires I18nProvider');
  return context;
}
