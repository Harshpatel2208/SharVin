import { useEffect, useState } from 'react';
import { adminButton, adminRequest, localDate } from './adminService';

type ReadStatus = { sent: number; read: number; unread: number; unavailable: number; hasMore: boolean;
  recipients: { userId: string; isRead: boolean; readAt: string | null; user: { fullName: string; businessName: string | null } }[] };

export function AdminAnnouncementReadStatus({ id }: { id: string }) {
  const [data, setData] = useState<ReadStatus | null>(null);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    void adminRequest<ReadStatus>('/announcements/' + encodeURIComponent(id) + '/recipients?page=' + page, 'GET', undefined, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load read status.'); });
    return () => controller.abort();
  }, [id, page, revision]);
  return <section className="mt-3 space-y-2 rounded-xl bg-slate-50 p-3" aria-label="Announcement read status">
    <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-bold">Read status</h4>
      <button className={adminButton} onClick={() => setRevision((n) => n + 1)}>Refresh</button></div>
    <p className="text-sm text-slate-600">Marked read includes the app’s Read all action. Status is shared by the business account.</p>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    {!data && !error && <p>Loading read status…</p>}
    {data && <><p className="font-semibold">{data.sent} sent · {data.read} marked read · {data.unread} unread
      {data.unavailable > 0 && ' · ' + data.unavailable + ' unavailable'}</p>
      <ul className="divide-y">{data.recipients.map((row) => <li key={row.userId} className="flex flex-wrap justify-between gap-2 py-2">
        <span>{row.user.businessName || row.user.fullName}</span><span className="text-slate-600">{row.isRead ? 'Marked read' : 'Unread'}
          {row.isRead && row.readAt && ' · ' + localDate(row.readAt)}</span></li>)}</ul>
      <div className="flex items-center gap-2"><button className={adminButton} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <span>{page}</span><button className={adminButton} disabled={!data.hasMore} onClick={() => setPage(page + 1)}>Next</button></div>
    </>}
  </section>;
}
