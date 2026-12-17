import { useEffect, useState } from 'react';
import { adminButton, adminInput, adminPrimary, adminRequest, localDate, type AdminUser } from './adminService';
import { AdminAnnouncementReadStatus } from './AdminAnnouncementReadStatus';

type Announcement = { id: string; title: string; body: string; recipientCount: number; createdAt: string };
type Draft = { requestId: string; title: string; body: string; recipientIds: string[] };
const name = (user: AdminUser) => user.businessName || user.fullName;
const identifier = (user: AdminUser) => user.email || user.phoneNumber || user.id;

export function AdminAnnouncementsPanel() {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<AdminUser[]>([]);
  const [searchPage, setSearchPage] = useState(1);
  const [searchMore, setSearchMore] = useState(false);
  const [selected, setSelected] = useState<AdminUser[]>([]);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [pending, setPending] = useState<Draft | null>(null);
  const [history, setHistory] = useState<Announcement[]>([]);
  const [readStatusId, setReadStatusId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setMatches([]); setSearchMore(false);
    if (!query) return;
    const params = new URLSearchParams({ search: query, status: 'APPROVED', page: String(searchPage) });
    void adminRequest<{ users: AdminUser[]; hasMore: boolean }>('/users?' + params, 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) { setMatches(data.users.filter((u) => u.isActive)); setSearchMore(data.hasMore); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Search failed.'); });
    return () => controller.abort();
  }, [query, searchPage]);
  useEffect(() => {
    const controller = new AbortController();
    void adminRequest<{ announcements: Announcement[]; hasMore: boolean }>('/announcements?page=' + page, 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) { setHistory(data.announcements); setMore(data.hasMore); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load announcements.'); });
    return () => controller.abort();
  }, [page, revision]);

  const publish = async (draft: Draft) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice(''); setPending(draft);
    try {
      await adminRequest('/announcements', 'POST', draft);
      setPending(null); setTitle(''); setBody(''); setSelected([]); setPage(1); setRevision((n) => n + 1);
      setNotice('Announcement sent to the selected accounts.');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not confirm delivery. Retry the same request safely.'); }
    finally { setBusy(false); }
  };
  const confirm = () => {
    if (!title.trim() || !body.trim() || !selected.length) return;
    if (window.confirm(`Send this in-app announcement to ${selected.length} selected account(s)?`)) {
      void publish({ requestId: crypto.randomUUID(), title, body, recipientIds: selected.map((u) => u.id) });
    }
  };
  return <section className="space-y-5"><h2 className="text-2xl font-bold">Targeted announcements</h2>
    <p className="text-slate-600">Send an in-app update to selected active accounts. No email is sent.</p>
    {error && <p role="alert" className="text-rose-700">{error}</p>}{notice && <p role="status" className="text-emerald-700">{notice}</p>}
    {pending ? <div className="space-y-3 rounded-xl border bg-white p-4"><h3 className="font-bold">Confirm delivery status</h3>
      <p>The previous request may have been delivered. Retrying this request will not send duplicates.</p>
      <button className={adminPrimary} disabled={busy} onClick={() => void publish(pending)}>Retry safely</button>
      <button className={adminButton} disabled={busy} onClick={() => { if (window.confirm('Check announcement history before starting a new request. Discard this retry?')) { setPending(null); setRevision((n) => n + 1); } }}>Discard retry</button>
    </div> : <div className="space-y-3 rounded-xl border bg-white p-4">
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setQuery(search.trim()); setSearchPage(1); setError(''); }}>
        <input className={adminInput + ' flex-1'} placeholder="Search account name, email or phone" value={search} maxLength={120} onChange={(e) => setSearch(e.target.value)} />
        <button className={adminButton} disabled={!search.trim()}>Search</button>
      </form>
      {matches.map((u) => <div key={u.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2"><span>{name(u)} <small className="text-slate-600">{identifier(u)}</small></span>
        <button className={adminButton} disabled={selected.length >= 100 || selected.some((s) => s.id === u.id)}
          onClick={() => setSelected((list) => [...list, u])}>Add recipient</button></div>)}
      {query && <div className="flex items-center gap-2"><button className={adminButton} disabled={searchPage === 1} onClick={() => setSearchPage(searchPage - 1)}>Previous</button>
        <span>{searchPage}</span><button className={adminButton} disabled={!searchMore} onClick={() => setSearchPage(searchPage + 1)}>Next</button></div>}
      <h3 className="font-bold">Selected accounts · {selected.length}/100</h3>
      <div className="flex flex-wrap gap-2">{selected.map((u) => <button key={u.id} className={adminButton} onClick={() => setSelected((list) => list.filter((s) => s.id !== u.id))}>{name(u)} · {identifier(u)} ×</button>)}</div>
      <label className="block">Title<input className={adminInput} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className="block">Message<textarea className={adminInput} maxLength={3000} rows={5} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      <button className={adminPrimary} disabled={!title.trim() || !body.trim() || !selected.length} onClick={confirm}>Review and send</button>
    </div>}
    <div className="space-y-2"><h3 className="text-xl font-bold">Announcement history</h3>
      {history.map((item) => <article key={item.id} className="rounded-xl border bg-white p-4"><strong>{item.title}</strong>
        <p className="text-sm text-slate-600">{localDate(item.createdAt)} · {item.recipientCount} accounts</p>
        <p className="whitespace-pre-wrap break-words">{item.body}</p>
        <button className={adminButton} aria-expanded={readStatusId === item.id} onClick={() => setReadStatusId(readStatusId === item.id ? null : item.id)}>
          {readStatusId === item.id ? 'Hide read status' : 'View read status'}</button>
        {readStatusId === item.id && <AdminAnnouncementReadStatus key={item.id} id={item.id} />}</article>)}
      {!history.length && <p>No announcements on this page.</p>}
      <div className="flex items-center gap-2"><button className={adminButton} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <span>{page}</span><button className={adminButton} disabled={!more} onClick={() => setPage(page + 1)}>Next</button></div>
    </div>
  </section>;
}
