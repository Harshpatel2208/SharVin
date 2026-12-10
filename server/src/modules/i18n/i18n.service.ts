import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { indianLanguageCodes, indianLanguages, type IndianLanguage } from './indian-languages';
import { createTranslator, TranslationUnavailable, type Translator } from './translation-providers';

type Dictionary = Record<string, string>;
type Dictionaries = Record<'en' | 'gu' | 'hi', Dictionary>;
const protectedTokens = /\{\{[^{}]+\}\}|\{[^{}]+\}|\b(?:SharVin|GSTIN|GST|UPI|OTP|POS|PDF|WhatsApp|CA|FEFO)\b/g;
const templateTokens = /\{\{[^{}]+\}\}|\{[^{}]+\}/g;
const fingerprint = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).sort().join('\0');

function validDictionary(value: unknown, source: Dictionary): value is Dictionary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = value as Record<string, unknown>;
  return Object.keys(entries).length === Object.keys(source).length && Object.entries(source).every(([key, text]) => {
    const label = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : undefined;
    return typeof label === 'string' && label.trim() !== '' && fingerprint(label, templateTokens) === fingerprint(text, templateTokens);
  });
}

async function parseDictionary(directory: string, code: keyof Dictionaries): Promise<Dictionary> {
  const source = await readFile(resolve(directory, code + '.ts'), 'utf8');
  const suffix = code === 'en' ? 'as const' : 'satisfies Dictionary';
  const match = source.match(new RegExp('^export const ' + code + ' = \\{([\\s\\S]+)\\} ' + suffix + ';\\s*$', 'm'));
  if (!match) throw new Error('Canonical language dictionary has an unsupported format: ' + code);
  const value: unknown = JSON.parse('{' + match[1].replace(/,\s*$/, '') + '}');
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.values(value).length
    || Object.values(value).some((label) => typeof label !== 'string' || !label.trim())) {
    throw new Error('Canonical language dictionary contains invalid labels: ' + code);
  }
  return value as Dictionary;
}

function protect(label: string) {
  const tokens: string[] = [];
  const text = label.replace(protectedTokens, (token) => '__SVP' + (tokens.push(token) - 1) + '__');
  return {
    text,
    restore(translated: string) {
      const consumed = new Set<number>();
      const result = translated.replace(/_\s*_\s*S\s*V\s*P\s*(\d+)\s*_\s*_/gi, (_, index: string) => {
        const position = Number(index);
        if (tokens[position] === undefined || consumed.has(position)) throw new Error('Provider corrupted a protected token.');
        consumed.add(position);
        return tokens[position];
      });
      if (consumed.size !== tokens.length || !result.trim()
        || fingerprint(result, protectedTokens) !== fingerprint(label, protectedTokens)) {
        throw new Error('Provider corrupted a protected label.');
      }
      return result;
    },
  };
}

export class I18nPackService {
  private readonly inFlight = new Map<IndianLanguage, Promise<Dictionary>>();
  private dictionaryJob?: Promise<{ dictionaries: Dictionaries; packVersion: string }>;

  constructor(
    private readonly translator: Translator = createTranslator(),
    private readonly cacheRoot = resolve(__dirname, '../../../cache/i18n'),
    private readonly dictionaryRoot = process.env.I18N_SOURCE_DIR || resolve(__dirname, '../../../../client/src/i18n'),
  ) {}

  private dictionaries() {
    this.dictionaryJob ??= (async () => {
      const [en, gu, hi] = await Promise.all((['en', 'gu', 'hi'] as const).map((code) => parseDictionary(this.dictionaryRoot, code)));
      if (!validDictionary(gu, en) || !validDictionary(hi, en)) throw new Error('Canonical built-in language keys or placeholders are out of sync.');
      const ordered = Object.entries(en).sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0);
      const packVersion = createHash('sha256').update(JSON.stringify(ordered)).digest('hex').slice(0, 16);
      return { dictionaries: { en, gu, hi }, packVersion };
    })();
    return this.dictionaryJob;
  }

  private path(version: string, code: IndianLanguage) { return resolve(this.cacheRoot, version, code + '.json'); }

  private async readCache(path: string, english: Dictionary) {
    try {
      const data: unknown = JSON.parse(await readFile(path, 'utf8'));
      return validDictionary(data, english) && Object.entries(english).every(([key, label]) =>
        fingerprint(data[key], protectedTokens) === fingerprint(label, protectedTokens)) ? data : undefined;
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async list() {
    const { dictionaries, packVersion } = await this.dictionaries();
    return {
      packVersion,
      languages: await Promise.all(indianLanguageCodes.map(async (code) => ({
        code, ...indianLanguages[code],
        cachedOnServer: indianLanguages[code].builtIn || Boolean(await this.readCache(this.path(packVersion, code), dictionaries.en)),
      }))),
    };
  }

  async get(code: IndianLanguage) {
    const { dictionaries, packVersion } = await this.dictionaries();
    const meta = { code, ...indianLanguages[code], packVersion };
    if (code === 'en' || code === 'gu' || code === 'hi') return { ...meta, source: 'builtin' as const, dictionary: dictionaries[code] };
    const path = this.path(packVersion, code);
    const cached = await this.readCache(path, dictionaries.en);
    if (cached) return { ...meta, source: 'cache' as const, dictionary: cached };
    let job = this.inFlight.get(code);
    if (!job) {
      if (this.inFlight.size >= 2) throw new TranslationUnavailable();
      job = this.generate(code, dictionaries.en, path, packVersion).finally(() => this.inFlight.delete(code));
      this.inFlight.set(code, job);
    }
    return { ...meta, source: 'translated' as const, dictionary: await job };
  }

  private async generate(code: IndianLanguage, english: Dictionary, path: string, version: string) {
    const translated = new Map<string, string>();
    const labels = [...new Set(Object.values(english))];
    const batches: string[][] = [];
    const batchSize = this.translator.batchSize;
    for (let start = 0; start < labels.length; start += batchSize) batches.push(labels.slice(start, start + batchSize));
    let next = 0;
    let failed = false;
    const workers = Array.from({ length: this.translator.parallelism }, async () => {
      try {
        while (!failed && next < batches.length) {
          const batch = batches[next++];
          const masked = batch.map(protect);
          const output = await this.translator.translate(code, masked.map(({ text }) => text));
          if (output.length !== masked.length) throw new Error('Translation batch length mismatch.');
          batch.forEach((label, index) => translated.set(label, masked[index].restore(output[index])));
        }
      } catch {
        failed = true;
      }
    });
    await Promise.all(workers);
    if (failed || translated.size !== labels.length) throw new TranslationUnavailable();
    const dictionary = Object.fromEntries(Object.entries(english).map(([key, label]) => [key, translated.get(label)!]));
    const tempFile = path + '.' + randomUUID() + '.tmp';
    await mkdir(resolve(this.cacheRoot, version), { recursive: true });
    try {
      await writeFile(tempFile, JSON.stringify(dictionary), { encoding: 'utf8', flag: 'wx' });
      await rename(tempFile, path);
    } finally {
      await rm(tempFile, { force: true });
    }
    return dictionary;
  }
}
