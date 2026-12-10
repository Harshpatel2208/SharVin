import type { en } from './en';

export const languages = ['en', 'gu', 'hi'] as const;
export type Language = typeof languages[number];
export type TranslationKey = keyof typeof en;
export type Dictionary = Record<TranslationKey, string>;
export type Translate = (key: TranslationKey, values?: Record<string, string | number>) => string;

export function isLanguage(value: unknown): value is Language {
  return languages.some((language) => language === value);
}
