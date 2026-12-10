import { en } from './en';
import { indianLanguageCodes, indianLanguages, isIndianLanguage, type IndianLanguage } from './indianLanguages';
import type { Dictionary, Language } from './types';

export type ExtraLanguage = Exclude<IndianLanguage, Language>;
export type LanguagePack = {
  code: ExtraLanguage;
  name: string;
  nativeName: string;
  dir?: 'rtl' | 'ltr';
  downloadedAt: number;
  version: string | number;
  dictionary: Dictionary;
};

export function isExtraLanguage(code: unknown): code is ExtraLanguage {
  return isIndianLanguage(code) && !indianLanguages[code].builtIn;
}

export const extraCodes = indianLanguageCodes.filter(isExtraLanguage);

function interpolationKeys(value: string) {
  return (value.match(/\{\{[^{}]+\}\}|\{[^{}]+\}/g) ?? []).sort().join('\0');
}

export function isDictionary(value: unknown): value is Dictionary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = value as Record<string, unknown>;
  return Object.keys(entries).length === Object.keys(en).length && Object.entries(en).every(([key, source]) => {
    const translation = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null;
    return typeof translation === 'string' && translation.trim().length > 0
      && interpolationKeys(translation) === interpolationKeys(source);
  });
}

export async function downloadPack(code: ExtraLanguage): Promise<LanguagePack> {
  if (!navigator.onLine) throw new Error('offline');
  const response = await fetch('/api/v1/i18n/packs/' + code, { signal: AbortSignal.timeout(120_000), credentials: 'omit' });
  if (!response.ok) throw new Error(response.status === 503 ? 'unavailable' : 'download');
  const data = await response.json();
  if (data?.code !== code || typeof data.packVersion !== 'string' || !/^[a-f0-9]{16}$/.test(data.packVersion)
    || data.dir !== indianLanguages[code].dir || !isDictionary(data.dictionary)) throw new Error('dictionary');
  const { name, nativeName, dir } = indianLanguages[code];
  return { code, name, nativeName, dir, version: data.packVersion, dictionary: data.dictionary, downloadedAt: Date.now() };
}

export async function cacheVisitedShell() {
  if (!('serviceWorker' in navigator) || typeof MessageChannel === 'undefined') return;
  let timer: number | undefined;
  let channel: MessageChannel | undefined;
  try {
    await Promise.race([
      (async () => {
        const registration = await navigator.serviceWorker.ready;
        if (timer === undefined || !registration.active) return;
        const paths = performance.getEntriesByType('resource').map(({ name }) => new URL(name))
          .filter((url) => url.origin === location.origin && url.pathname.startsWith('/assets/'))
          .map((url) => url.pathname);
        const port = new MessageChannel();
        channel = port;
        await new Promise<void>((resolve) => {
          port.port1.onmessage = () => resolve();
          registration.active?.postMessage({ type: 'CACHE_VISITED_SHELL', paths }, [port.port2]);
        });
      })(),
      new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 2000); }),
    ]);
  } catch { /* The dictionary is already durable in IndexedDB. */ }
  finally {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    channel?.port1.close();
  }
}
