import { useEffect, useState } from 'react';
import { adminInput, adminPrimary, adminRequest } from './adminService';

export type SiteContent = { enabled: boolean; title: string; body: string };
export type SiteContents = { banner: SiteContent; releaseNotes: SiteContent };
const empty = (): SiteContent => ({ enabled: false, title: '', body: '' });

export function AdminWebsitePanel() {
  const [content, setContent] = useState<SiteContents>({ banner: empty(), releaseNotes: empty() });
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void adminRequest<SiteContents>('/website', 'GET', undefined, controller.signal).then((data) => {
      if (!controller.signal.aborted) { setContent(data); setLoaded(true); }
    }).catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load website settings.'); });
    return () => controller.abort();
  }, []);
  const change = (key: keyof SiteContents, value: Partial<SiteContent>) => setContent((old) => ({ ...old, [key]: { ...old[key], ...value } }));
  const save = async (key: keyof SiteContents) => {
    setBusy(key); setError(''); setMessage('');
    try {
      const value = await adminRequest<SiteContent>('/website/' + key, 'PUT', content[key]);
      setContent((old) => ({ ...old, [key]: value })); setMessage('Website content saved.');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save content.'); }
    finally { setBusy(''); }
  };
  return <section className="space-y-4"><h2 className="text-2xl font-bold">Website content</h2>
    <p className="text-slate-600">Publish a banner and release notes to the website. Changes appear when visitors next load the page.</p>
    {error && <p role="alert" className="text-rose-700">{error}</p>}{message && <p role="status" className="text-emerald-700">{message}</p>}
    {(['banner', 'releaseNotes'] as const).map((key) => <form key={key} className="space-y-3 rounded-2xl border bg-white p-5"
      onSubmit={(e) => { e.preventDefault(); void save(key); }}>
      <h3 className="text-xl font-bold">{key === 'banner' ? 'Website banner' : 'Release notes'}</h3>
      <label className="flex items-center gap-2"><input type="checkbox" checked={content[key].enabled} onChange={(e) => change(key, { enabled: e.target.checked })} /> Published</label>
      <label className="block">Title<input className={adminInput} maxLength={120} required={content[key].enabled} value={content[key].title} onChange={(e) => change(key, { title: e.target.value })} /></label>
      <label className="block">Text<textarea className={adminInput} rows={5} maxLength={3000} required={content[key].enabled} value={content[key].body} onChange={(e) => change(key, { body: e.target.value })} /></label>
      <button className={adminPrimary} disabled={!loaded || !!busy}>{busy === key ? 'Saving…' : 'Save ' + (key === 'banner' ? 'banner' : 'release notes')}</button>
    </form>)}
  </section>;
}
