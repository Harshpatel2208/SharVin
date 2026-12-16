import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminButton, adminRequest, localDate, type AuditEvent } from './adminService';
import { AdminFollowUpsPanel } from './AdminFollowUpsPanel';

type Report = { users: number; pending: number; newUsers: number; trackingSince: string | null;
  periods: { days: number; active: number; eligible: number; retained: number }[] };
type Inactive = { id: string; fullName: string; businessName: string | null; createdAt: string; lastLoginAt: string | null; activityDays: { day: string }[] };

export function AdminReportsPanel({ auditOnly }: { auditOnly: boolean }) {
  const [report, setReport] = useState<Report>();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [inactive, setInactive] = useState<Inactive[]>([]);
  const [days, setDays] = useState(30);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [followUpId, setFollowUpId] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    const load = async () => {
      if (auditOnly) {
        const data = await adminRequest<{ events: AuditEvent[]; hasMore: boolean }>('/audit?page=' + page, 'GET', undefined, controller.signal);
        if (!controller.signal.aborted) { setEvents(data.events); setMore(data.hasMore); }
      } else {
        const [stats, rows] = await Promise.all([
          adminRequest<Report>('/reports', 'GET', undefined, controller.signal),
          adminRequest<{ users: Inactive[]; hasMore: boolean }>('/inactive?days=' + days + '&page=' + page, 'GET', undefined, controller.signal),
        ]);
        if (!controller.signal.aborted) { setReport(stats); setInactive(rows.users); setMore(rows.hasMore); }
      }
    };
    void load().catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load report.'); });
    return () => controller.abort();
  }, [auditOnly, page, days]);
  const download = async (kind: string) => {
    if (exporting) return;
    setExporting(true); setError('');
    try {
      const response = await fetch('/api/v1/admin/export?kind=' + kind, { credentials: 'include' });
      if (!response.ok) throw new Error('Export failed.');
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a'); a.href = url; a.download = 'sharvin-' + kind + '.csv'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError(e instanceof Error ? e.message : 'Export failed.'); }
    finally { setExporting(false); }
  };
  return <section className="space-y-4"><h2 className="text-2xl font-bold">{auditOnly ? 'Admin activity history' : 'Reports and retention'}</h2>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    {auditOnly ? <div className="space-y-2">{events.map((event) => <article key={event.id} className="rounded-xl border bg-white p-4">
      <strong>{event.action}</strong><p className="break-all text-sm text-slate-600">{localDate(event.createdAt)} · Admin {event.actorId} · {event.targetId || '—'}</p>
      {event.details != null && <pre className="mt-2 whitespace-pre-wrap break-words text-sm">{JSON.stringify(event.details, null, 2)}</pre>}
    </article>)}</div> : <>
      {report && <><div className="grid gap-3 sm:grid-cols-3">{[['All accounts', report.users], ['Pending approval', report.pending], ['New in 7 days', report.newUsers]].map(([label, n]) =>
        <div key={label} className="rounded-xl border bg-white p-4"><p className="text-slate-600">{label}</p><strong className="text-3xl tabular-nums">{n}</strong></div>)}</div>
        <div className="grid gap-3 md:grid-cols-3">{report.periods.map((p) => <article key={p.days} className="rounded-xl border bg-white p-4">
          <h3 className="font-bold">{p.days} days</h3><p>{p.active} active in period</p>
          <p>{p.eligible ? Math.round(100 * p.retained / p.eligible) + '% on day ' + p.days : 'No eligible cohort yet'}</p>
          <p className="text-sm text-slate-600">{p.retained} of {p.eligible} eligible signups</p>
        </article>)}</div><p className="text-sm text-slate-600">Activity tracking began {localDate(report.trackingSince)}. Retention measures activity on the exact day after signup.</p></>}
      <div className="rounded-xl border bg-white p-4"><h3 className="mb-2 font-bold">CSV exports</h3><div className="flex flex-wrap gap-2">
        {[['users', 'Users'], ['subscription', 'Subscription payments'], ['b2b', 'B2B payments'], ['balances', 'Khata balances']].map(([kind, label]) =>
          <button key={kind} className={adminButton} disabled={exporting} onClick={() => void download(kind)}>{label}</button>)}
      </div></div>
      <div className="space-y-2"><div className="flex flex-wrap items-center gap-3"><h3 className="text-xl font-bold">Inactive accounts</h3>
        <select className={adminButton} value={days} onChange={(e) => { setDays(Number(e.target.value)); setPage(1); }}>
          {[7, 30, 90].map((n) => <option key={n} value={n}>{n} days</option>)}</select></div>
        {inactive.map((u) => <article key={u.id} className="rounded-xl border bg-white p-4"><strong>{u.businessName || u.fullName}</strong>
          <p className="text-sm text-slate-600">Last recorded activity {localDate(u.activityDays[0]?.day || u.lastLoginAt || u.createdAt)}</p>
          <div className="mt-2 flex flex-wrap items-center gap-3"><Link className="font-semibold text-blue-700" to={'/admin/users?userId=' + encodeURIComponent(u.id)}>View user</Link>
            <button type="button" className={adminButton} onClick={() => setFollowUpId(u.id)}>Track follow-up</button></div></article>)}
        {inactive.length === 0 && <p className="text-slate-600">No inactive accounts on this page.</p>}
      </div>
      <AdminFollowUpsPanel selectedId={followUpId} onSelect={setFollowUpId} />
    </>}
    <div className="flex items-center gap-3"><button className={adminButton} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
      <span>{page}</span><button className={adminButton} disabled={!more} onClick={() => setPage(page + 1)}>Next</button></div>
  </section>;
}
