import { Component, ErrorInfo, ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  isChunkLoadError: boolean;
}

const errorCopy = {
  en: {
    heading: 'Something went wrong',
    chunkHeading: 'This screen could not load',
    description: 'SharVin encountered an unexpected issue. Please reload to continue your business operations safely.',
    chunkDescription: 'Check your internet connection, then reload SharVin to open this screen.',
    reload: 'Reload SharVin',
    goHome: 'Go to Home',
  },
  gu: {
    heading: 'કંઈક ખોટું થયું છે',
    chunkHeading: 'આ પેજ ખૂલી શક્યું નહીં',
    description: 'શારવિનમાં અણધારી સમસ્યા આવી. તમારા વેપારના કામકાજ સુરક્ષિત રીતે ચાલુ રાખવા કૃપા કરીને રીલોડ કરો.',
    chunkDescription: 'ઇન્ટરનેટ ચેક કરો અને આ પેજ ખોલવા SharVin ફરી લોડ કરો.',
    reload: 'શારવિન રીલોડ કરો',
    goHome: 'હોમ પેજ પર જાઓ',
  },
  hi: {
    heading: 'कुछ गलत हो गया',
    chunkHeading: 'यह पेज खुल नहीं पाया',
    description: 'शारविन में एक अप्रत्याशित समस्या आई। अपने व्यापार का कार्य सुरक्षित रूप से जारी रखने के लिए कृपया रीलोड करें।',
    chunkDescription: 'इंटरनेट कनेक्शन देखें और यह पेज खोलने के लिए SharVin फिर से लोड करें।',
    reload: 'शारविन रीलोड करें',
    goHome: 'होम पेज पर जाएं',
  },
};

function getLanguage(): 'en' | 'gu' | 'hi' {
  if (typeof window === 'undefined') return 'en';
  try {
    const saved = localStorage.getItem('sharvin_lang');
    if (saved === 'gu' || saved === 'hi') return saved;
  } catch {
    // fallback
  }
  return 'en';
}

export class AppErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, isChunkLoadError: false };
  }

  static getDerivedStateFromError(error: unknown): State {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    const isChunkLoadError =
      message.includes('loading chunk') ||
      message.includes('unable to preload css') ||
      message.includes('module script failed') ||
      message.includes('importing a module script failed') ||
      message.includes('failed to fetch dynamically imported module') ||
      message.includes('dynamically imported module') ||
      message.includes('error loading dynamically imported module');

    return { hasError: true, isChunkLoadError };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('[AppErrorBoundary] Caught uncaught UI error:', error, errorInfo);
  }

  handleReload = () => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render() {
    if (this.state.hasError) {
      const lang = getLanguage();
      const t = errorCopy[lang] || errorCopy.en;

      return (
        <main
          role="alert"
          aria-live="assertive"
          lang={lang}
          className="min-h-screen flex items-center justify-center bg-[#FAFAFA] p-4 text-[#0F172A]"
        >
          <div className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 sm:p-8 text-center shadow-lg">
            {/* Warning / Update Icon */}
            <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-100 text-amber-700">
              <svg
                className="h-8 w-8"
                fill="none"
                viewBox="0 0 24 24"
                strokeWidth={2}
                stroke="currentColor"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"
                />
              </svg>
            </div>

            <h1 className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">
              {this.state.isChunkLoadError ? t.chunkHeading : t.heading}
            </h1>

            <p className="mt-3 text-base font-medium leading-relaxed text-slate-600">
              {this.state.isChunkLoadError ? t.chunkDescription : t.description}
            </p>

            <div className="mt-8 space-y-3">
              <button
                type="button"
                onClick={this.handleReload}
                className="flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-blue-600 px-6 text-base font-bold text-white shadow-md shadow-blue-600/20 transition active:scale-[0.99] hover:bg-blue-700"
              >
                {t.reload}
              </button>

              <a
                href="/"
                className="flex min-h-[48px] w-full items-center justify-center rounded-2xl border border-slate-200 bg-slate-50 px-6 text-base font-semibold text-slate-700 transition active:scale-[0.99] hover:bg-slate-100"
              >
                {t.goHome}
              </a>
            </div>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}
