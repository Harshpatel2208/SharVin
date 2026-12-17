import { useEffect, useRef, useState } from 'react';
import { supportService, type SupportInternalNote } from './supportService';

const button = 'min-h-11 rounded-xl border border-slate-300 px-4 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';

export function SupportInternalNotes({ ticketId }: { ticketId: string }) {
  const [notes, setNotes] = useState<SupportInternalNote[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const request = useRef<{ id: string; body: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void supportService.internalNotes(ticketId, page, controller.signal).then((data) => {
      if (!controller.signal.aborted) { setNotes(data.notes); setMore(data.hasMore); }
    }).catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load notes.'); });
    return () => controller.abort();
  }, [ticketId, page, revision]);

  const save = async () => {
    const text = body.trim();
    if (!text || busy) return;
    const attempt = request.current?.body === text ? request.current : { id: crypto.randomUUID(), body: text };
    request.current = attempt;
    setBusy(true); setError(''); setNotice('');
    try {
      await supportService.addInternalNote(ticketId, attempt.id, text);
      request.current = null; setBody(''); setPage(1); setRevision((n) => n + 1); setNotice('Private note saved.');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save note. Retry to check.'); }
    finally { setBusy(false); }
  };
  return <section className="mt-5 space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
    <h3 className="font-bold">Private support notes</h3>
    <p className="text-sm text-slate-700">Visible to support administrators only. Notes are never emailed to the user.</p>
    <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label className="block font-semibold">Internal note<textarea className="mt-1 w-full rounded-xl border border-slate-300 bg-white p-3 font-normal" rows={3}
        required maxLength={2000} disabled={busy} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      <button className={button} disabled={busy || !body.trim()}>Save private note</button>
    </form>
    {error && <p role="alert" className="text-rose-700">{error}</p>}{notice && <p role="status" className="text-emerald-800">{notice}</p>}
    {notes.map((note) => <article key={note.id} className="rounded-lg bg-white p-3"><p className="text-sm text-slate-600">
      {note.author?.fullName || 'Former administrator'} · {new Date(note.createdAt).toLocaleString()}</p>
      <p className="whitespace-pre-wrap break-words">{note.body}</p></article>)}
    {!notes.length && <p className="text-sm text-slate-600">No private notes on this page.</p>}
    <div className="flex items-center gap-2"><button className={button} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
      <span>{page}</span><button className={button} disabled={!more} onClick={() => setPage(page + 1)}>Next</button>
      <button className={button} onClick={() => setRevision((n) => n + 1)}>Refresh</button></div>
  </section>;
}
