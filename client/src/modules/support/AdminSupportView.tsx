import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { supportService, type SupportTicket, type SupportTicketSummary, type SupportPriority, type SupportAssignee, type SatisfactionSummary } from './supportService';
import { SupportReplyTemplates } from './SupportReplyTemplates';
import { SupportInternalNotes } from './SupportInternalNotes';

const date = (value: string) => new Date(value).toLocaleString();
const button = 'min-h-11 rounded-xl border border-slate-300 px-4 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const priorities: SupportPriority[] = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];

export function AdminSupportView() {
  const { logout } = useRole();
  const [workspaceAllowed, setWorkspaceAllowed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void supportService.adminAccess(controller.signal).then((data) => {
      if (!controller.signal.aborted) setWorkspaceAllowed(data.workspaceAllowed);
    }).catch(() => {});
    return () => controller.abort();
  }, []);
  const [tickets, setTickets] = useState<SupportTicketSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [priorityFilter, setPriorityFilter] = useState<SupportPriority | ''>('');
  const [waitingOnly, setWaitingOnly] = useState(false);
  const [waitingCount, setWaitingCount] = useState(0);
  const [assignees, setAssignees] = useState<SupportAssignee[]>([]);
  const [assigneeError, setAssigneeError] = useState('');
  const [priority, setPriority] = useState<SupportPriority>('NORMAL');
  const [assignee, setAssignee] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [ticket, setTicket] = useState<SupportTicket | null>(null);
  const [revision, setRevision] = useState(0);
  const [satisfaction, setSatisfaction] = useState<SatisfactionSummary | null>(null);
  const [satisfactionError, setSatisfactionError] = useState('');
  const [listError, setListError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const replyRequest = useRef<{ ticketId: string; body: string; id: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setSatisfactionError('');
    void supportService.satisfaction(controller.signal).then((data) => { if (!controller.signal.aborted) setSatisfaction(data); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setSatisfactionError(e instanceof Error ? e.message : 'Could not load ratings.'); });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    const controller = new AbortController();
    void supportService.assignees(controller.signal).then((rows) => { if (!controller.signal.aborted) setAssignees(rows); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setAssigneeError(e instanceof Error ? e.message : 'Could not load administrators.'); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (ticket) { setPriority(ticket.priority); setAssignee(ticket.assignedAdminId || ''); }
  }, [ticket]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setListError('');
    void supportService.list(page, controller.signal, priorityFilter || undefined, waitingOnly).then((result) => {
      if (controller.signal.aborted) return;
      setTickets(result.tickets);
      setTotal(result.total);
      setWaitingCount(result.waitingCount);
      setSelected((current) => result.tickets.some((row) => row.id === current) ? current : result.tickets[0]?.id ?? null);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setTickets([]); setTotal(0); setSelected(null);
      setListError(error instanceof Error ? error.message : 'Could not load the inbox.');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [page, revision, priorityFilter, waitingOnly]);

  useEffect(() => {
    setTicket(null);
    setDetailError('');
    if (!selected) return;
    const controller = new AbortController();
    void supportService.ticket(selected, controller.signal).then((result) => {
      if (!controller.signal.aborted) setTicket(result);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setDetailError(error instanceof Error ? error.message : 'Could not load this message.');
    });
    return () => controller.abort();
  }, [selected, revision]);

  useEffect(() => {
    setDraft('');
    replyRequest.current = null;
  }, [selected]);

  const select = (id: string) => {
    if (id === selected) return;
    setSelected(id); setDraft(''); setNotice(''); replyRequest.current = null;
  };
  const changeStatus = async (status: 'OPEN' | 'CLOSED') => {
    if (!selected || busy) return;
    setBusy(true); setNotice('');
    try { await supportService.status(selected, status); setRevision((n) => n + 1); }
    catch (error) { setNotice(error instanceof Error ? error.message : 'Could not update the ticket.'); }
    finally { setBusy(false); }
  };
  const saveTriage = async () => {
    if (!ticket || busy) return;
    setBusy(true); setNotice('');
    try {
      await supportService.triage(ticket.id, { priority, assignedAdminId: assignee || null, expectedVersion: ticket.triageVersion });
      setNotice('Ticket priority and assignment saved.'); setRevision((n) => n + 1);
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not save ticket assignment.'); }
    finally { setBusy(false); }
  };
  const sendReply = async (event: FormEvent) => {
    event.preventDefault();
    const body = draft.trim();
    if (!selected || !body || busy) return;
    const previous = replyRequest.current;
    const request = previous?.ticketId === selected && previous.body === body
      ? previous : { ticketId: selected, body, id: crypto.randomUUID() };
    replyRequest.current = request;
    setBusy(true); setNotice('');
    try {
      const reply = await supportService.reply(selected, request.id, body);
      if (reply.deliveryStatus === 'SENT') { setDraft(''); setNotice('Reply sent by email.'); }
      else if (reply.deliveryStatus === 'FAILED') setNotice('The email provider rejected the reply. Check the email address and try again.');
      else { setDraft(''); setNotice('Email delivery is uncertain. Check the email provider before sending another reply.'); }
      replyRequest.current = null;
      setRevision((n) => n + 1);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not send the reply. Retry to check its status.');
    } finally { setBusy(false); }
  };

  return <main className="min-h-screen bg-slate-50 text-slate-900">
    <header className="border-b border-slate-200 bg-white px-4 py-4 sm:px-8">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
        <div><p className="text-sm font-bold text-blue-700">SharVin Admin</p><h1 className="text-2xl font-bold">Support inbox</h1></div>
        <div className="flex gap-2">{workspaceAllowed && <Link className={button + ' inline-flex items-center'} to="/admin/users">Admin workspace</Link>}
          <Link className={button + ' inline-flex items-center'} to="/">Workspace</Link>
          <button className={button} onClick={() => void logout()}>Sign out</button></div>
      </div>
    </header>
    <div className="mx-auto grid max-w-6xl gap-4 p-4 md:grid-cols-[minmax(240px,1fr)_minmax(0,2fr)] sm:p-8">
      <section className="rounded-2xl border border-slate-200 bg-white p-4">
        <div className="mb-4 rounded-xl bg-slate-50 p-3"><h2 className="font-bold">Support satisfaction</h2>
          {satisfactionError && <p role="alert" className="text-rose-700">{satisfactionError}</p>}
          {satisfaction && <><p>{satisfaction.average == null ? 'No ratings yet' : satisfaction.average.toFixed(1) + ' / 5'} · {satisfaction.count} ratings</p>
            <p className="text-sm text-slate-600">{satisfaction.counts.map((count, i) => `${i + 1}★ ${count}`).join(' · ')}</p></>}
        </div>
        <div className="mb-3 flex items-center justify-between"><h2 className="text-lg font-bold">Messages ({total})</h2>
          <button className={button} disabled={busy || loading} onClick={() => setRevision((n) => n + 1)}>Refresh</button></div>
        <label className="mb-3 block text-sm font-semibold">Filter by priority<select className={button + ' mt-1 w-full'} value={priorityFilter}
          onChange={(e) => { setPriorityFilter(e.target.value as SupportPriority | ''); setPage(1); }}>
          <option value="">All priorities</option>{priorities.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
        <label className="mb-3 flex min-h-11 items-center gap-2 rounded-xl bg-amber-50 px-3 font-semibold text-amber-950">
          <input type="checkbox" checked={waitingOnly} onChange={(e) => { setWaitingOnly(e.target.checked); setPage(1); }} />
          Waiting for support over 24h ({waitingCount})</label>
        {listError && <p role="alert" className="text-rose-700">{listError}</p>}
        {loading && <p className="text-slate-600">Loading messages…</p>}
        {!loading && !listError && tickets.length === 0 && <p className="text-slate-600">No messages yet.</p>}
        <div className="space-y-2">{tickets.map((row) => <button key={row.id} disabled={busy} onClick={() => select(row.id)}
          className={`block w-full rounded-xl border p-3 text-left ${selected === row.id ? 'border-blue-500 bg-blue-50' : 'border-slate-200 hover:bg-slate-50'}`}>
          <span className="block break-words font-bold">{row.subject}</span>
          <span className="block break-words text-sm text-slate-600">{row.name} · {row.status} · {row.priority}</span>
          <span className="block text-xs text-slate-600">{row.assignedAdmin?.fullName || 'Unassigned'}</span>
          {row.waitingOver24Hours && <span className="block text-sm font-semibold text-amber-800">Waiting since {row.waitingSince && date(row.waitingSince)}</span>}
          <span className="block text-xs text-slate-500">{date(row.createdAt)}</span>
        </button>)}</div>
        {total > 50 && <div className="mt-4 flex items-center justify-between gap-2">
          <button className={button} disabled={busy || page === 1} onClick={() => { setPage((p) => p - 1); setDraft(''); replyRequest.current = null; }}>Previous</button>
          <span>{page} / {Math.ceil(total / 50)}</span>
          <button className={button} disabled={busy || page * 50 >= total} onClick={() => { setPage((p) => p + 1); setDraft(''); replyRequest.current = null; }}>Next</button>
        </div>}
      </section>
      <section className="min-w-0 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
        {detailError && <p role="alert" className="text-rose-700">{detailError}</p>}
        {!ticket && !detailError && <p className="text-slate-600">{selected ? 'Loading message…' : 'Select a message to view it.'}</p>}
        {!selected && !loading && <SupportReplyTemplates hasDraft={false} disabled onInsert={() => {}} />}
        {ticket && ticket.id === selected && <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0"><h2 className="break-words text-2xl font-bold">{ticket.subject}</h2>
              <p className="mt-1 break-words text-slate-600">{ticket.name} · {ticket.email}</p>
              <p className="text-sm text-slate-500">{date(ticket.createdAt)} · {ticket.status}</p></div>
            <button className={button} disabled={busy} onClick={() => void changeStatus(ticket.status === 'CLOSED' ? 'OPEN' : 'CLOSED')}>
              {ticket.status === 'CLOSED' ? 'Reopen' : 'Close ticket'}</button>
          </div>
          <form className="mt-4 space-y-3 rounded-xl border border-slate-200 p-3" onSubmit={(e) => { e.preventDefault(); void saveTriage(); }}>
            <h3 className="font-bold">Priority and assignment</h3>
            <label className="block">Priority<select className={button + ' mt-1 w-full'} value={priority} onChange={(e) => setPriority(e.target.value as SupportPriority)}>
              {priorities.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
            <label className="block">Assigned administrator<select className={button + ' mt-1 w-full'} value={assignee} disabled={!!assigneeError}
              onChange={(e) => setAssignee(e.target.value)}><option value="">Unassigned</option>
              {assignee && !assignees.some((a) => a.id === assignee) && <option value={assignee}>Previous administrator (unavailable)</option>}
              {assignees.map((a) => <option key={a.id} value={a.id}>{a.fullName}{a.businessName ? ' · ' + a.businessName : ''}</option>)}</select></label>
            {assigneeError && <p role="alert" className="text-rose-700">{assigneeError}</p>}
            <button className={button} disabled={busy || !!assigneeError}>Save assignment</button>
          </form>
          <p className="mt-5 whitespace-pre-wrap break-words rounded-xl bg-slate-50 p-4">{ticket.message}</p>
          {ticket.satisfaction && <div className="mt-3 rounded-xl bg-emerald-50 p-3 text-emerald-900"><strong>Customer rating · {ticket.satisfaction.rating}/5</strong>
            {ticket.satisfaction.comment && <p className="whitespace-pre-wrap break-words">{ticket.satisfaction.comment}</p>}</div>}
          {(ticket.page || ticket.appVersion) && <p className="mt-2 break-words text-sm text-slate-600">Page {ticket.page || '—'} · Version {ticket.appVersion || '—'}</p>}
          {ticket.screenshot && <img src={ticket.screenshot} alt="Screenshot attached to support ticket" className="mt-3 max-h-96 max-w-full rounded-xl border object-contain" />}
          {ticket.replies.length > 0 && <div className="mt-5 space-y-3"><h3 className="font-bold">Reply history</h3>
            {ticket.replies.map((reply) => <div key={reply.id} className="rounded-xl border border-slate-200 p-3">
              <p className="text-sm font-semibold text-slate-600">{reply.direction === 'USER' ? 'User' : 'Admin'} · {reply.deliveryStatus} · {date(reply.createdAt)}</p>
              <p className="mt-2 whitespace-pre-wrap break-words">{reply.body}</p>
            </div>)}
          </div>}
          <SupportInternalNotes key={ticket.id} ticketId={ticket.id} />
          <SupportReplyTemplates hasDraft={!!draft.trim()} disabled={busy} onInsert={(body) => { setDraft(body); replyRequest.current = null; setNotice(''); }} />
          <form className="mt-6 space-y-3" onSubmit={(event) => void sendReply(event)}>
            <label className="block font-bold">Reply by email<textarea required maxLength={5000} rows={5} value={draft}
              disabled={busy} onChange={(event) => { setDraft(event.target.value); replyRequest.current = null; }}
              className="mt-2 w-full rounded-xl border border-slate-300 p-3 font-normal" /></label>
            <button disabled={busy || !draft.trim()} className="min-h-12 rounded-xl bg-blue-700 px-5 font-bold text-white disabled:opacity-50">
              {busy ? 'Working…' : 'Send email reply'}</button>
          </form>
        </>}
        {notice && <p role="status" className="mt-4 rounded-xl bg-amber-50 p-3 text-amber-950">{notice}</p>}
      </section>
    </div>
  </main>;
}
