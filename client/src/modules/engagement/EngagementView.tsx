import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { SupportSatisfactionForm, type Satisfaction } from '../support/SupportSatisfactionForm';

type Step = { key: string; complete: boolean; path: string };
type Feature = { id: string; title: string; body: string; status: string; voted: boolean; _count: { votes: number } };
type Announcement = { id: string; title: string; body: string; createdAt: string };
type Ticket = { id: string; subject: string; message: string; status: string; createdAt: string;
  satisfaction: Satisfaction | null;
  replies: { id: string; body: string; direction: string }[] };
const btn = 'inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-4 font-semibold text-slate-800';
const primary = 'inline-flex min-h-11 items-center justify-center rounded-xl bg-blue-700 px-4 font-semibold text-white disabled:opacity-50';
const input = 'w-full rounded-xl border border-slate-300 bg-white p-3 text-slate-900';
const card = 'space-y-3 rounded-2xl border border-slate-200 bg-white p-5';
async function request<T>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/v1' + path, { method, signal, credentials: 'include',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(result?.error?.message || 'Request failed. Please try again.');
  return result.data as T;
}
const stepLabels: Record<string, string> = { profile: 'Complete business profile', email: 'Link business email', catalog: 'Add catalog or inventory',
  connections: 'Connect a trading partner', orders: 'Place or receive an order' };

export function EngagementView() {
  const { hasPermission, user } = useRole();
  const location = useLocation();
  const [steps, setSteps] = useState<Step[]>([]);
  const [features, setFeatures] = useState<Feature[]>([]);
  const [highlighted, setHighlighted] = useState<Feature | null>(null);
  const [featureError, setFeatureError] = useState('');
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);
  const [announcementError, setAnnouncementError] = useState('');
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [announcementPage, setAnnouncementPage] = useState(1);
  const [announcementsMore, setAnnouncementsMore] = useState(false);
  const [announcementsError, setAnnouncementsError] = useState('');
  const params = new URLSearchParams(location.search);
  const feedbackId = params.get('feedbackId');
  const announcementId = params.get('announcementId');
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [kind, setKind] = useState<'FEATURE' | 'FEEDBACK' | 'CHURN'>('FEEDBACK');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [replyId, setReplyId] = useState('');
  const [reply, setReply] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setAnnouncementsError('');
    void request<{ announcements: Announcement[]; hasMore: boolean }>('/engagement/announcements?page=' + announcementPage, 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) { setAnnouncements(data.announcements); setAnnouncementsMore(data.hasMore); } })
      .catch(() => { if (!controller.signal.aborted) setAnnouncementsError('Could not load announcements.'); });
    return () => controller.abort();
  }, [announcementPage, user?.id]);
  useEffect(() => {
    setAnnouncement(null); setAnnouncementError('');
    if (!announcementId) return;
    const controller = new AbortController();
    void request<Announcement>('/engagement/announcements/' + encodeURIComponent(announcementId), 'GET', undefined, controller.signal)
      .then((item) => { if (!controller.signal.aborted) setAnnouncement(item); })
      .catch(() => { if (!controller.signal.aborted) setAnnouncementError('This announcement could not be loaded.'); });
    return () => controller.abort();
  }, [announcementId]);
  useEffect(() => {
    setHighlighted(null); setFeatureError('');
    if (!feedbackId) return;
    const controller = new AbortController();
    void request<Feature>('/engagement/features/' + encodeURIComponent(feedbackId), 'GET', undefined, controller.signal)
      .then((feature) => { if (!controller.signal.aborted) setHighlighted(feature); })
      .catch(() => { if (!controller.signal.aborted) setFeatureError('This feature request could not be found.'); });
    return () => controller.abort();
  }, [feedbackId]);
  useEffect(() => {
    const controller = new AbortController();
    const fail = (e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load help.'); };
    void request<{ steps: Step[] }>('/engagement/onboarding', 'GET', undefined, controller.signal)
      .then((d) => { if (!controller.signal.aborted) setSteps(d.steps); }).catch(fail);
    void request<{ features: Feature[]; hasMore: boolean }>('/engagement/features?page=' + page, 'GET', undefined, controller.signal)
      .then((d) => { if (!controller.signal.aborted) { setFeatures(d.features); setMore(d.hasMore); } }).catch(fail);
    void request<Ticket[]>('/support/my-tickets', 'GET', undefined, controller.signal)
      .then((d) => { if (!controller.signal.aborted) setTickets(d); }).catch(fail);
    return () => controller.abort();
  }, [page, revision, user?.id]);
  const act = async (operation: () => Promise<unknown>, message: string) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await operation(); setNotice(message); setRevision((n) => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not complete request.'); }
    finally { setBusy(false); }
  };
  const permitted = (path: string) => user?.roleName === 'owner' || (path === '/inventory' ? hasPermission('inventory.read')
    : path.includes('catalog') ? hasPermission('catalog.read') : path.includes('orders') || path === '/network' || path === '/connections'
      ? hasPermission('orders.read') : false);
  return <main className="mx-auto max-w-4xl space-y-5 p-4 text-slate-900 sm:p-6">
    <h1 className="text-3xl font-bold">Help and feedback</h1>
    {announcementError && <p role="alert" className="text-rose-700">{announcementError}</p>}
    {announcement && <section className={card}><h2 className="text-xl font-bold">{announcement.title}</h2>
      <p className="whitespace-pre-wrap break-words">{announcement.body}</p><Link to="/help" className={btn}>Close announcement</Link></section>}
    <section className={card}><h2 className="text-xl font-bold">SharVin announcements</h2>
      {announcementsError && <p role="alert" className="text-rose-700">{announcementsError}</p>}
      {announcements.map((item) => <article key={item.id} className="rounded-xl border p-3"><strong>{item.title}</strong>
        <p className="whitespace-pre-wrap break-words">{item.body}</p></article>)}
      {!announcements.length && !announcementsError && <p>No announcements on this page.</p>}
      <div className="flex items-center gap-2"><button className={btn} disabled={announcementPage === 1} onClick={() => setAnnouncementPage(announcementPage - 1)}>Previous</button>
        <span>{announcementPage}</span><button className={btn} disabled={!announcementsMore} onClick={() => setAnnouncementPage(announcementPage + 1)}>Next</button></div>
    </section>
    {featureError && <p role="alert" className="text-rose-700">{featureError}</p>}
    {highlighted && <section className={card}><h2 className="text-xl font-bold">Feature request update</h2>
      <strong>{highlighted.title}</strong><p className="whitespace-pre-wrap break-words">{highlighted.body}</p>
      <p className="font-semibold text-blue-700">{highlighted.status.replace('_', ' ')}</p>
      <Link to="/help" className={btn}>Close update</Link>
    </section>}
    {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-800">{error}</p>}
    {notice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-emerald-800">{notice}</p>}
    <section className={card}><h2 className="text-xl font-bold">Getting started</h2>
      <ul className="space-y-2">{steps.map((step) => <li key={step.key} className="flex flex-wrap items-center justify-between gap-2">
        <span>{step.complete ? '✓' : '○'} {stepLabels[step.key] || step.key}</span>
        {!step.complete && permitted(step.path) && <Link className={btn} to={step.path}>Open</Link>}
      </li>)}</ul>
    </section>
    <section className={card}><h2 className="text-xl font-bold">Contact SharVin</h2>
      <Link className={primary} to="/contact" state={{ from: (location.state as { from?: string } | null)?.from || location.pathname }}>Send a support message</Link>
      {tickets.map((ticket) => <article key={ticket.id} className="space-y-2 rounded-xl border p-3">
        <strong>{ticket.subject}</strong><p className="text-sm text-slate-600">{ticket.status} · {new Date(ticket.createdAt).toLocaleDateString()}</p>
        <p className="whitespace-pre-wrap break-words">{ticket.message}</p>
        {ticket.replies.map((r) => <p key={r.id} className="whitespace-pre-wrap rounded-lg bg-slate-50 p-2"><strong>{r.direction === 'USER' ? 'You' : 'SharVin'} </strong>{r.body}</p>)}
        {ticket.status === 'CLOSED' && <SupportSatisfactionForm value={ticket.satisfaction} onRate={async (rating, comment) => {
          const satisfaction = await request<Satisfaction>('/support/my-tickets/' + ticket.id + '/satisfaction', 'PUT', { rating, comment });
          setTickets((rows) => rows.map((row) => row.id === ticket.id ? { ...row, satisfaction } : row));
        }} />}
        {ticket.status !== 'CLOSED' && (replyId === ticket.id ? <form className="space-y-2" onSubmit={(e) => {
          e.preventDefault(); void act(async () => { await request('/support/my-tickets/' + ticket.id + '/reply', 'POST', { requestId: crypto.randomUUID(), body: reply }); setReply(''); setReplyId(''); }, 'Reply sent.');
        }}><textarea required maxLength={5000} className={input} value={reply} onChange={(e) => setReply(e.target.value)} />
          <button className={primary} disabled={busy}>Send reply</button><button type="button" className={btn} onClick={() => setReplyId('')}>Cancel</button></form>
          : <button className={btn} onClick={() => { setReplyId(ticket.id); setReply(''); }}>Reply</button>)}
      </article>)}
    </section>
    <section className={card}><h2 className="text-xl font-bold">Send feedback</h2>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void act(async () => {
        await request('/engagement/feedback', 'POST', { kind, title, body }); setTitle(''); setBody('');
      }, 'Thank you. Your message was saved.'); }}>
        <label className="block">Message type<select className={input} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="FEEDBACK">Private feedback</option><option value="FEATURE">Public feature request</option><option value="CHURN">Reason for leaving</option></select></label>
        {kind === 'FEATURE' && <p className="text-sm text-slate-600">Feature titles and descriptions are visible to signed-in users. Do not include personal information.</p>}
        <label className="block">Title<input required maxLength={120} className={input} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label className="block">Details<textarea required maxLength={3000} className={input} rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></label>
        <button className={primary} disabled={busy}>Send feedback</button>
      </form>
    </section>
    <section className={card}><h2 className="text-xl font-bold">Feature requests</h2>
      {features.length === 0 && <p>No requests yet.</p>}
      {features.map((f) => <article key={f.id} className="space-y-2 rounded-xl border p-3"><strong>{f.title}</strong>
        <p className="whitespace-pre-wrap break-words">{f.body}</p><p className="text-sm text-slate-600">{f.status}</p>
        <button className={f.voted ? primary : btn} disabled={busy} onClick={() => void act(() =>
          request('/engagement/features/' + f.id + '/vote', 'PUT', { voted: !f.voted }), 'Vote saved.')}>{f.voted ? 'Remove vote' : 'Vote'} · {f._count.votes}</button>
      </article>)}
      <div className="flex gap-2"><button className={btn} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <button className={btn} disabled={!more} onClick={() => setPage(page + 1)}>Next</button></div>
    </section>
  </main>;
}
