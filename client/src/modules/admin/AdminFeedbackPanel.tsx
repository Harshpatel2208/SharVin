import { useEffect, useState } from 'react';
import { adminButton, adminPrimary, adminRequest, localDate } from './adminService';

type Feedback = { id: string; kind: string; title: string; body: string; status: string; createdAt: string;
  user: { businessName: string | null; fullName: string }; _count: { votes: number } };
export function AdminFeedbackPanel() {
  const [rows, setRows] = useState<Feedback[]>([]);
  const [kind, setKind] = useState('');
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void adminRequest<{ feedback: Feedback[]; hasMore: boolean }>('/feedback?' + new URLSearchParams({ page: String(page), ...(kind && { kind }) }), 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) { setRows(data.feedback); setMore(data.hasMore); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load feedback.'); });
    return () => controller.abort();
  }, [kind, page, revision]);
  const update = async (id: string, status: string) => {
    setBusy(true); setError('');
    try { await adminRequest('/feedback/' + encodeURIComponent(id), 'PATCH', { status }); setRevision((n) => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not update feedback.'); }
    finally { setBusy(false); }
  };
  return <section className="space-y-4"><h2 className="text-2xl font-bold">Feedback and churn reasons</h2>
    <select className={adminButton} value={kind} onChange={(e) => { setKind(e.target.value); setPage(1); }}>
      <option value="">All feedback</option><option value="FEATURE">Feature requests</option><option value="FEEDBACK">Feedback</option><option value="CHURN">Churn reasons</option></select>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    {rows.map((r) => <article key={r.id} className="space-y-2 rounded-2xl border bg-white p-5">
      <h3 className="text-lg font-bold">{r.title}</h3><p className="text-sm text-slate-600">{r.kind} · {r.user.businessName || r.user.fullName} · {localDate(r.createdAt)} · {r._count.votes} votes</p>
      <p className="whitespace-pre-wrap break-words">{r.body}</p><div className="flex flex-wrap gap-2">
        {['OPEN', 'IN_PROGRESS', 'RESOLVED'].map((status) => <button key={status} className={status === r.status ? adminPrimary : adminButton}
          disabled={busy || status === r.status} onClick={() => void update(r.id, status)}>{status.replace('_', ' ')}</button>)}</div>
    </article>)}
    <div className="flex gap-2"><button className={adminButton} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
      <button className={adminButton} disabled={!more} onClick={() => setPage(page + 1)}>Next</button></div>
  </section>;
}
