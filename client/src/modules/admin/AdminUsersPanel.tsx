import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { adminButton, adminInput, adminPrimary, adminRequest, type AdminUser, type CatalogItem, localDate } from './adminService';
import { AdminOnboardingProgress } from './AdminOnboardingProgress';
import { AdminAccountActivity } from './AdminAccountActivity';

export function AdminUsersPanel() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') || '';
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState<string | null>(() => params.get('userId'));
  const [detail, setDetail] = useState<AdminUser | null>(null);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogMore, setCatalogMore] = useState(false);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogError, setCatalogError] = useState('');
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const filters = new URLSearchParams({ page: String(page) });
    if (status) filters.set('status', status);
    if (query) filters.set('search', query);
    void adminRequest<{ users: AdminUser[]; hasMore: boolean }>('/users?' + filters, 'GET', undefined, controller.signal)
      .then((result) => { if (!controller.signal.aborted) { setUsers(result.users); setMore(result.hasMore); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load users.'); });
    return () => controller.abort();
  }, [page, status, query, revision]);
  useEffect(() => {
    setDetail(null);
    if (!selected) return;
    const controller = new AbortController();
    void adminRequest<AdminUser>('/users/' + encodeURIComponent(selected), 'GET', undefined, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setDetail(result); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load profile.'); });
    return () => controller.abort();
  }, [selected, revision]);
  useEffect(() => {
    setCatalog([]); setCatalogMore(false); setCatalogError(''); setCatalogLoading(!!selected);
    if (!selected) return;
    const controller = new AbortController();
    const filters = new URLSearchParams({ page: String(catalogPage) });
    if (catalogQuery) filters.set('search', catalogQuery);
    void adminRequest<{ products: CatalogItem[]; hasMore: boolean }>(`/users/${encodeURIComponent(selected)}/catalog?${filters}`, 'GET', undefined, controller.signal)
      .then((result) => { if (!controller.signal.aborted) { setCatalog(result.products); setCatalogMore(result.hasMore); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setCatalogError(e instanceof Error ? e.message : 'Could not load catalog.'); })
      .finally(() => { if (!controller.signal.aborted) setCatalogLoading(false); });
    return () => controller.abort();
  }, [selected, catalogPage, catalogQuery, revision]);

  const action = async (path: string, body: object) => {
    if (!selected || busy) return;
    setBusy(true); setError('');
    try { await adminRequest(`/users/${encodeURIComponent(selected)}/${path}`, 'PATCH', body); setReason(''); setRevision((n) => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not update account.'); }
    finally { setBusy(false); }
  };
  const choose = (id: string) => { setSelected(id); setCatalogPage(1); setCatalogSearch(''); setCatalogQuery(''); setReason(''); setError(''); };
  return <section className="space-y-4">
    <h2 className="text-2xl font-bold">Users and approvals</h2>
    <div className="flex flex-wrap gap-2">{[['', 'All'], ['PENDING', 'Pending'], ['APPROVED', 'Approved'], ['REJECTED', 'Rejected']].map(([value, label]) =>
      <button key={value} className={status === value ? adminPrimary : adminButton} onClick={() => { setPage(1); setSelected(null); setError(''); setParams(value ? { status: value } : {}); }}>{label}</button>)}</div>
    <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setQuery(search.trim()); setPage(1); setSelected(null); setError(''); }}>
      <input className={adminInput} placeholder="Search name, business, email or phone" value={search} onChange={(e) => setSearch(e.target.value)} />
      <button className={adminPrimary}>Search</button>
    </form>
    {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-800">{error}</p>}
    <div className="grid gap-4 lg:grid-cols-[minmax(260px,1fr)_minmax(0,2fr)]">
      <div className="space-y-2 rounded-2xl border border-slate-200 bg-white p-4">
        {users.length === 0 && <p className="text-slate-600">No users found.</p>}
        {users.map((user) => <button key={user.id} onClick={() => choose(user.id)} className={`block w-full rounded-xl border p-3 text-left ${selected === user.id ? 'border-blue-500 bg-blue-50' : 'border-slate-200'}`}>
          <strong className="block">{user.businessName || user.fullName}</strong><span className="text-sm text-slate-600">{user.businessTier || user.userType} · {user.approvalStatus}{!user.isActive && ' · Suspended'}</span>
        </button>)}
        <div className="flex items-center justify-between gap-2"><button className={adminButton} disabled={page === 1} onClick={() => { setPage((p) => p - 1); setSelected(null); }}>Previous</button>
          <span>{page}</span><button className={adminButton} disabled={!more} onClick={() => { setPage((p) => p + 1); setSelected(null); }}>Next</button></div>
      </div>
      <div className="min-w-0 space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
        {!detail && <p className="text-slate-600">{selected ? 'Loading profile…' : 'Select a user to view the profile and catalog.'}</p>}
        {detail && <>
          <div><h3 className="text-xl font-bold">{detail.businessName || detail.fullName}</h3>
            <p>{detail.fullName} · {detail.businessTier || detail.userType}</p>
            <p className="break-words text-slate-600">{detail.email || 'No email'} · {detail.phoneNumber || 'No phone'}</p>
            <p className="text-slate-600">Approval {detail.approvalStatus} · {detail.isActive ? 'Active' : 'Suspended'}</p>
            <p className="text-slate-600">Business category {detail.retailerProfile?.businessCategory || detail.wholesalerProfile?.businessCategory || '—'}</p>
            <p className="text-slate-600">Business review {localDate(detail.businessReviewedAt)}</p></div>
          <div className="flex flex-wrap gap-2">
            {detail.approvalStatus !== 'APPROVED' && <button disabled={busy} className={adminPrimary} onClick={() => void action('approval', { status: 'APPROVED' })}>Approve</button>}
            {detail.approvalStatus === 'PENDING' && <button disabled={busy} className={adminButton} onClick={() => { if (window.confirm('Reject this signup?')) void action('approval', { status: 'REJECTED' }); }}>Reject</button>}
            {!detail.businessReviewedAt && <button disabled={busy} className={adminButton} onClick={() => void action('review', {})}>Mark business reviewed</button>}
            <Link className={adminButton} to={'/admin/offers?userId=' + encodeURIComponent(detail.id)}>Manage offer</Link>
          </div>
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (window.confirm(detail.isActive ? 'Suspend this account?' : 'Reactivate this account?')) void action('access', { active: !detail.isActive, reason }); }}>
            <label className="block font-semibold">Account change reason<input required maxLength={500} className={adminInput + ' mt-1'} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
            <button disabled={busy} className={adminButton}>{detail.isActive ? 'Suspend account' : 'Reactivate account'}</button>
          </form>
          {detail.userType !== 'driver' && <AdminOnboardingProgress key={detail.id} userId={detail.id} />}
          <AdminAccountActivity key={'activity-' + detail.id} userId={detail.id} />
          <div className="border-t border-slate-200 pt-4"><h4 className="text-lg font-bold">Catalog</h4>
            <form className="my-2 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setCatalogQuery(catalogSearch.trim()); setCatalogPage(1); }}>
              <input aria-label="Search this catalog by product or brand" className={adminInput + ' flex-1'} maxLength={120}
                placeholder="Search product or brand" value={catalogSearch} onChange={(e) => setCatalogSearch(e.target.value)} />
              <button className={adminButton}>Search catalog</button>
              {catalogQuery && <button type="button" className={adminButton} onClick={() => { setCatalogSearch(''); setCatalogQuery(''); setCatalogPage(1); }}>Clear</button>}
            </form>
            {catalogLoading && <p className="text-slate-600">Loading catalog…</p>}
            {catalogError && <p role="alert" className="text-rose-700">{catalogError}</p>}
            {!catalogLoading && !catalogError && catalog.length === 0 && <p className="text-slate-600">{catalogQuery ? 'No matching products.' : 'No catalog products to display.'}</p>}
            <ul className="divide-y divide-slate-100">{catalog.map((item) => <li key={item.id} className="py-2"><strong>{item.productName}</strong><span className="text-slate-600"> {item.brandName || ''} {item.category?.categoryName ? '· ' + item.category.categoryName : ''}</span></li>)}</ul>
            <div className="mt-2 flex items-center gap-2"><button className={adminButton} disabled={catalogPage === 1} onClick={() => setCatalogPage((p) => p - 1)}>Previous</button>
              <button className={adminButton} disabled={!catalogMore} onClick={() => setCatalogPage((p) => p + 1)}>Next</button></div>
          </div>
        </>}
      </div>
    </div>
  </section>;
}
