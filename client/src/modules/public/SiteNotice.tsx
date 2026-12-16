import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { SiteContents } from '../admin/AdminWebsitePanel';

function useSiteContent() {
  const [content, setContent] = useState<SiteContents | null>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/v1/site/content', { signal: controller.signal }).then((r) => r.ok ? r.json() : null)
      .then((result: { success?: boolean; data?: SiteContents } | null) => {
        if (!controller.signal.aborted && result?.success && result.data) setContent(result.data);
      }).catch(() => {});
    return () => controller.abort();
  }, [pathname]);
  return content;
}

export function SiteNotice() {
  const content = useSiteContent();
  if (!content || (!content.banner.enabled && !content.releaseNotes.enabled)) return null;
  return <aside className="border-b border-blue-200 bg-blue-50 px-4 py-3 text-slate-900" aria-label="SharVin announcements">
    <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3">
      {content.banner.enabled && <p className="min-w-0 flex-1 break-words"><strong>{content.banner.title}</strong> · {content.banner.body}</p>}
      {content.releaseNotes.enabled && <Link className="font-semibold text-blue-800 underline" to="/updates">What’s new</Link>}
    </div>
  </aside>;
}

export function ReleaseNotesView() {
  const content = useSiteContent();
  return <main className="min-h-screen bg-slate-50 p-6 text-slate-900"><section className="mx-auto max-w-2xl space-y-4 rounded-2xl border bg-white p-6">
    <Link to="/" className="font-semibold text-blue-700">← Home</Link><h1 className="text-3xl font-bold">What’s new</h1>
    {!content ? <p>Loading release notes…</p> : content.releaseNotes.enabled
      ? <article><h2 className="text-xl font-bold">{content.releaseNotes.title}</h2><p className="mt-2 whitespace-pre-wrap break-words">{content.releaseNotes.body}</p></article>
      : <p>No release notes have been published yet.</p>}
  </section></main>;
}
