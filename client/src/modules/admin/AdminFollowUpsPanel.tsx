import { useEffect, useRef, useState } from 'react';
import { adminButton, adminInput, adminPrimary, adminRequest } from './adminService';

type Status = 'OPEN' | 'CONTACTED' | 'DONE';
type DueFilter = 'all' | 'overdue' | 'today' | 'upcoming' | 'unscheduled';
type DueCounts = Record<Exclude<DueFilter, 'all'>, number>;
type FollowUp = { userId: string; status: Status; note: string; dueDate: string | null; version: number;
  user: { fullName: string; businessName: string | null } };

export function AdminFollowUpsPanel({ selectedId, onSelect }: { selectedId: string | null; onSelect: (id: string | null) => void }) {
  const [rows, setRows] = useState<FollowUp[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [dueFilter, setDueFilter] = useState<DueFilter>('all');
  const [counts, setCounts] = useState<DueCounts | null>(null);
  const [revision, setRevision] = useState(0);
  const [record, setRecord] = useState<FollowUp | null>(null);
  const [name, setName] = useState('');
  const [status, setStatus] = useState<Status>('OPEN');
  const [note, setNote] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const editor = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setRows([]); setMore(false); setCounts(null);
    void adminRequest<{ followUps: FollowUp[]; hasMore: boolean; counts: DueCounts }>('/follow-ups?' + new URLSearchParams({ page: String(page), due: dueFilter }), 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) { setRows(data.followUps); setMore(data.hasMore); setCounts(data.counts); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load follow-ups.'); });
    return () => controller.abort();
  }, [page, revision, dueFilter]);

  useEffect(() => {
    setLoaded(false); setError('');
    if (!selectedId) return;
    setNotice('');
    const controller = new AbortController();
    editor.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    void adminRequest<{ user: FollowUp['user']; followUp: FollowUp | null }>('/follow-ups/' + encodeURIComponent(selectedId), 'GET', undefined, controller.signal)
      .then(({ user, followUp }) => {
        if (controller.signal.aborted) return;
        setName(user.businessName || user.fullName); setRecord(followUp); setStatus(followUp?.status || 'OPEN');
        setNote(followUp?.note || ''); setDueDate(followUp?.dueDate?.slice(0, 10) || ''); setLoaded(true);
      }).catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load follow-up.'); });
    return () => controller.abort();
  }, [selectedId, revision]);

  const save = async () => {
    if (!selectedId || busy) return;
    setBusy(true); setError('');
    try {
      await adminRequest('/follow-ups/' + encodeURIComponent(selectedId), 'PUT', {
        status, note, dueDate: dueDate || null, expectedVersion: record?.version ?? null,
      });
      onSelect(null); setNotice('Follow-up saved.'); setRevision((n) => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save follow-up.'); }
    finally { setBusy(false); }
  };

  return <section className="space-y-3 rounded-xl border bg-white p-4">
    <h3 className="text-xl font-bold">User follow-ups</h3>
    <p className="text-sm text-slate-600">Private admin tracking. Saving a follow-up does not send a message.</p>
    <div className="flex flex-wrap gap-2" aria-label="Follow-up due filters">
      {([['all', 'All'], ['overdue', 'Overdue'], ['today', 'Today'], ['upcoming', 'Upcoming'], ['unscheduled', 'No date']] as const).map(([value, label]) =>
        <button key={value} type="button" aria-pressed={dueFilter === value} className={dueFilter === value ? adminPrimary : adminButton}
          onClick={() => { setDueFilter(value); setPage(1); }}>{label}{value !== 'all' && counts ? ` (${counts[value]})` : ''}</button>)}
    </div>
    <p className="text-sm text-slate-600">Due filters use UTC dates and include open or contacted follow-ups.</p>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {selectedId && <div ref={editor} className="space-y-3 rounded-xl border border-blue-200 bg-blue-50 p-4">
      <h4 className="font-bold">{loaded ? 'Follow-up for ' + name : 'Loading follow-up…'}</h4>
      {loaded && <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label className="block">Status<select className={adminInput} value={status} onChange={(e) => setStatus(e.target.value as Status)}>
          <option value="OPEN">To follow up</option><option value="CONTACTED">Contacted</option><option value="DONE">Done</option>
        </select></label>
        <label className="block">Follow-up date (optional)<input type="date" className={adminInput} value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></label>
        <label className="block">Private note<textarea className={adminInput} maxLength={2000} rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="flex flex-wrap gap-2"><button className={adminPrimary} disabled={busy}>Save follow-up</button>
          <button type="button" className={adminButton} disabled={busy} onClick={() => setRevision((n) => n + 1)}>Reload saved details</button></div>
      </form>}
      <button type="button" className={adminButton} disabled={busy} onClick={() => onSelect(null)}>Close</button>
    </div>}
    {rows.map((row) => <article key={row.userId} className="space-y-1 rounded-xl border p-3">
      <strong>{row.user.businessName || row.user.fullName}</strong><p>{row.status} · {row.dueDate ? 'Due ' + row.dueDate.slice(0, 10) : 'No date set'}</p>
      <button className={adminButton} disabled={busy} onClick={() => onSelect(row.userId)}>Edit follow-up</button>
    </article>)}
    {counts && rows.length === 0 && <p className="text-slate-600">No follow-ups in this queue.</p>}
    <div className="flex items-center gap-3"><button className={adminButton} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
      <span>{page}</span><button className={adminButton} disabled={!more} onClick={() => setPage(page + 1)}>Next</button></div>
  </section>;
}
