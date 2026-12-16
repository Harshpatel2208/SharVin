import { useEffect, useState } from 'react';
import { adminButton, adminRequest, localDate } from './adminService';

type Event = { kind: string; at: string; dateOnly?: boolean };
const labels: Record<string, string> = { ACCOUNT_CREATED: 'Account created', LAST_LOGIN: 'Last login', ACTIVE_DAY: 'Active day (UTC)',
  ACCOUNT_APPROVED: 'Account approved', ACCOUNT_REJECTED: 'Account rejected', ACCOUNT_REACTIVATED: 'Account reactivated',
  ACCOUNT_SUSPENDED: 'Account suspended', BUSINESS_REVIEWED: 'Business reviewed' };

export function AdminAccountActivity({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<Event[] | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setEvents(null); setError('');
    void adminRequest<{ events: Event[] }>('/users/' + encodeURIComponent(userId) + '/activity', 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setEvents(data.events); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load account activity.'); });
    return () => controller.abort();
  }, [open, userId, revision]);
  return <section className="space-y-2 rounded-xl border border-slate-200 p-4">
    <button className={adminButton} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'View'} account activity</button>
    {open && <><p className="text-sm text-slate-600">Latest recorded activity days and account changes.</p>
      <button className={adminButton} onClick={() => setRevision((n) => n + 1)}>Refresh</button>
      {error && <p role="alert" className="text-rose-700">{error}</p>}{!events && !error && <p>Loading activity…</p>}
      {events && <ol className="space-y-2">{events.map((event, i) => <li key={event.kind + event.at + i} className="border-l-2 border-blue-200 pl-3">
        <strong>{labels[event.kind] || event.kind}</strong><p className="text-sm text-slate-600">{event.dateOnly ? event.at.slice(0, 10) : localDate(event.at)}</p>
      </li>)}</ol>}</>}
  </section>;
}
