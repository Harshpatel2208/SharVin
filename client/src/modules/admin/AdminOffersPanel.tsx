import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { adminButton, adminInput, adminPrimary, adminRequest, localDate, type AdminUser } from './adminService';

type Offer = { id: string; userId: string; kind: string; percent: number; expiresAt: string | null; redeemedAt: string | null;
  revokedAt: string | null; user?: { fullName: string; businessName: string | null } };

export function AdminOffersPanel() {
  const [params, setParams] = useSearchParams();
  const userId = params.get('userId') || '';
  const [search, setSearch] = useState('');
  const [matches, setMatches] = useState<AdminUser[]>([]);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'NEXT_BILL' | 'LIFETIME'>('NEXT_BILL');
  const [percent, setPercent] = useState('10');
  const [expiry, setExpiry] = useState('');
  const [offers, setOffers] = useState<Offer[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ page: String(page) });
    if (userId) query.set('userId', userId);
    void adminRequest<{ offers: Offer[]; hasMore: boolean }>('/offers?' + query, 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) { setOffers(data.offers); setMore(data.hasMore); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load offers.'); });
    if (userId) void adminRequest<AdminUser>('/users/' + encodeURIComponent(userId), 'GET', undefined, controller.signal)
      .then((u) => { if (!controller.signal.aborted) setName(u.businessName || u.fullName); }).catch(() => {});
    return () => controller.abort();
  }, [userId, page, revision]);
  const find = async () => {
    setError('');
    try { setMatches((await adminRequest<{ users: AdminUser[] }>('/users?search=' + encodeURIComponent(search.trim()))).users); }
    catch (e) { setError(e instanceof Error ? e.message : 'Search failed.'); }
  };
  const save = async () => {
    if (!userId || busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      await adminRequest('/offers', 'POST', { userId, kind, percent: Number(percent),
        expiresAt: kind === 'NEXT_BILL' && expiry ? new Date(expiry + 'T23:59:59').toISOString() : null });
      setMessage('Offer saved. Any previous offer is replaced.'); setRevision((n) => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save offer.'); }
    finally { setBusy(false); }
  };
  const revoke = async (id: string) => {
    if (busy || !window.confirm('Revoke this offer for future checkouts? Existing payment links may remain payable.')) return;
    setBusy(true); setError(''); setMessage('');
    try { await adminRequest('/offers/' + encodeURIComponent(id) + '/revoke', 'PATCH', {}); setRevision((n) => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not revoke offer.'); }
    finally { setBusy(false); }
  };
  return <section className="space-y-4"><h2 className="text-2xl font-bold">Subscription offers</h2>
    <p className="text-slate-600">Discounts apply to SharVin subscription bills. A next-bill offer is used only after a successful checkout.</p>
    <div className="space-y-3 rounded-2xl border bg-white p-5">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void find(); }}>
        <input className={adminInput} placeholder="Find a user or business" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button className={adminButton}>Search</button>
      </form>
      {matches.map((u) => <button key={u.id} className={adminButton + ' mr-2'} onClick={() => { setParams({ userId: u.id }); setMatches([]); setPage(1); setName(u.businessName || u.fullName); }}>{u.businessName || u.fullName}</button>)}
      <p className="font-semibold">Selected user {name || userId || 'None'}</p>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label className="space-y-1">Offer type<select className={adminInput} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="NEXT_BILL">Next bill</option><option value="LIFETIME">Lifetime</option></select></label>
        <label className="space-y-1">Discount percentage<input className={adminInput} type="number" required min={1} max={100} value={percent} onChange={(e) => setPercent(e.target.value)} /></label>
        {kind === 'NEXT_BILL' && <label className="space-y-1">Expiry date, optional<input className={adminInput} type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} /></label>}
        <button className={adminPrimary} disabled={!userId || busy}>Save offer</button>
      </form>
    </div>
    {error && <p role="alert" className="text-rose-700">{error}</p>}{message && <p role="status" className="text-emerald-700">{message}</p>}
    <div className="space-y-2">{offers.map((o) => <article key={o.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-white p-4">
      <div><strong>{o.user?.businessName || o.user?.fullName || o.userId} · {o.percent}%</strong><p>{o.kind === 'LIFETIME' ? 'Lifetime' : 'Next bill'} · {o.revokedAt ? 'Revoked' : o.redeemedAt ? 'Used' : o.expiresAt && Date.parse(o.expiresAt) < Date.now() ? 'Expired' : 'Active'}</p>
        {o.expiresAt && <p className="text-sm text-slate-600">Expires {localDate(o.expiresAt)}</p>}</div>
      {!o.revokedAt && !o.redeemedAt && <button className={adminButton} disabled={busy} onClick={() => void revoke(o.id)}>Revoke</button>}
    </article>)}</div>
    <div className="flex gap-2"><button className={adminButton} disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
      <button className={adminButton} disabled={!more} onClick={() => setPage(page + 1)}>Next</button></div>
  </section>;
}
