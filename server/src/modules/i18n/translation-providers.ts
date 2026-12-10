import { setTimeout as pause } from 'node:timers/promises';
import type { IndianLanguage } from './indian-languages';

export type Translator = {
  batchSize: number;
  parallelism: number;
  translate: (language: IndianLanguage, labels: readonly string[]) => Promise<readonly string[]>;
};

export class TranslationUnavailable extends Error {
  constructor() {
    super('This language pack requires Bhashini/Cloud Translation configuration on the server');
  }
}

const googleCodes: Partial<Record<IndianLanguage, string>> = { mni: 'mni-Mtei', sat: 'sat-Latn' };
class ProviderStatus extends Error {
  constructor(readonly status: number) { super('Translation provider returned HTTP ' + status); }
}
class MisalignedBatch extends Error {}

async function request(url: URL | string, options: RequestInit = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) { await response.body?.cancel(); throw new ProviderStatus(response.status); }
      return await response.json();
    } catch (error) {
      const retryable = !(error instanceof ProviderStatus) || error.status === 429 || error.status >= 500;
      if (attempt >= 1 || !retryable) throw error;
      await pause(400);
    }
  }
}

function jsonPost(body: object, headers: Record<string, string> = {}) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

async function official(key: string, target: string, labels: readonly string[]) {
  const url = new URL('https://translation.googleapis.com/language/translate/v2');
  url.searchParams.set('key', key);
  const result = await request(url, jsonPost({ q: labels, source: 'en', target, format: 'text' })) as {
    data?: { translations?: Array<{ translatedText?: string }> };
  };
  return result.data?.translations?.map(({ translatedText }) => translatedText ?? '') ?? [];
}

async function publicGoogle(target: string, labels: readonly string[]): Promise<string[]> {
  const url = new URL('https://translate.googleapis.com/translate_a/single');
  const joined = labels.length === 1 ? labels[0] : labels.map((label, index) => '@@@' + index + '@@@\n' + label).join('\n');
  url.search = new URLSearchParams({ client: 'gtx', sl: 'en', tl: target, dt: 't', q: joined }).toString();
  try {
    if (url.href.length > 7000 && labels.length > 1) throw new MisalignedBatch();
    const reply: unknown = await request(url);
    if (!Array.isArray(reply) || !Array.isArray(reply[0])) throw new MisalignedBatch();
    const text = reply[0].map((entry: unknown) => Array.isArray(entry) && typeof entry[0] === 'string' ? entry[0] : '').join('').trim();
    if (labels.length === 1 && text) return [text];
    const parts = text.split(/@\s*@\s*@\s*(\d+)\s*@\s*@\s*@/g);
    if (parts[0]?.trim() || parts.length !== labels.length * 2 + 1) throw new MisalignedBatch();
    const translations = labels.map((_, index) => {
      const position = index * 2 + 1;
      if (Number(parts[position]) !== index || !parts[position + 1].trim()) throw new MisalignedBatch();
      return parts[position + 1].trim();
    });
    return translations;
  } catch (error) {
    const canSplit = error instanceof MisalignedBatch || (error instanceof ProviderStatus && error.status === 414);
    if (!canSplit || labels.length < 2) throw error;
    const midpoint = Math.floor(labels.length / 2);
    const left = await publicGoogle(target, labels.slice(0, midpoint));
    const right = await publicGoogle(target, labels.slice(midpoint));
    return [...left, ...right];
  }
}

type Pipeline = { serviceId: string; endpoint: string; header: string; token: string };

function bhashini(env: NodeJS.ProcessEnv) {
  if (!env.BHASHINI_API_KEY || !env.BHASHINI_USER_ID || !env.BHASHINI_PIPELINE_ID) return undefined;
  const headers = { ulcaApiKey: env.BHASHINI_API_KEY, userID: env.BHASHINI_USER_ID };
  const pipelineId = env.BHASHINI_PIPELINE_ID;
  const pipelines = new Map<IndianLanguage, Promise<Pipeline>>();
  async function configure(language: IndianLanguage): Promise<Pipeline> {
    const result = await request('https://meity-auth.ulcacontrib.org/ulca/apis/v0/model/getModelsPipeline', jsonPost({
      pipelineTasks: [{ taskType: 'translation', config: { language: { sourceLanguage: 'en', targetLanguage: language } } }],
      pipelineRequestConfig: { pipelineId },
    }, headers)) as {
      pipelineResponseConfig?: Array<{ taskType: string; config?: Array<{ serviceId: string }> }>;
      pipelineInferenceAPIEndPoint?: { callbackUrl?: string; inferenceApiKey?: { name?: string; value?: string } };
    };
    const serviceId = result.pipelineResponseConfig?.find((item) => item.taskType === 'translation')?.config?.[0]?.serviceId;
    const inference = result.pipelineInferenceAPIEndPoint;
    const endpoint = inference?.callbackUrl;
    const token = inference?.inferenceApiKey?.value;
    const header = inference?.inferenceApiKey?.name;
    if (!serviceId || !endpoint || !token || !header) throw new TranslationUnavailable();
    const url = new URL(endpoint);
    if (url.origin !== 'https://dhruva-api.bhashini.gov.in' || url.username || url.password) throw new TranslationUnavailable();
    return { serviceId, endpoint, token, header };
  }
  return async (language: IndianLanguage, labels: readonly string[]) => {
    let job = pipelines.get(language);
    if (!job) {
      job = configure(language).catch((error) => { pipelines.delete(language); throw error; });
      pipelines.set(language, job);
    }
    const pipeline = await job;
    const result = await request(pipeline.endpoint, jsonPost({
      pipelineTasks: [{ taskType: 'translation', config: { serviceId: pipeline.serviceId, language: { sourceLanguage: 'en', targetLanguage: language } } }],
      inputData: { input: labels.map((source) => ({ source })) },
    }, { [pipeline.header]: pipeline.token })) as {
      pipelineResponse?: Array<{ taskType: string; output?: Array<{ target?: string }> }>;
    };
    return result.pipelineResponse?.find((item) => item.taskType === 'translation')?.output?.map(({ target }) => target ?? '') ?? [];
  };
}

export function createTranslator(env = process.env): Translator {
  const key = env.GOOGLE_TRANSLATE_API_KEY?.trim();
  const allowPublic = env.NODE_ENV !== 'production' || env.ALLOW_PUBLIC_TRANSLATE_FALLBACK === 'true';
  const fallback = bhashini(env);
  return {
    batchSize: key ? 60 : 20, parallelism: key ? 4 : 2,
    async translate(language, labels) {
      if (!key && !allowPublic) throw new TranslationUnavailable();
      const target = googleCodes[language] ?? language;
      try {
        return await (key ? official(key, target, labels) : publicGoogle(target, labels));
      } catch (error) {
        if (!fallback || !(error instanceof ProviderStatus) || ![400, 404, 422].includes(error.status)) throw error;
        return fallback(language, labels);
      }
    },
  };
}
