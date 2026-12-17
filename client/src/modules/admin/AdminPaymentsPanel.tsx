import { useEffect, useState } from 'react';
import { adminButton, adminInput, adminPrimary, adminRequest, localDate, money, type AdminNote, type AdminPayment } from './adminService';

type Party = { fullName: string; businessName: string | null };
type Balance = { id: string; currentBalance: string; lastTransactionAt: string | null; retailer: Party; wholesaler: Party };
type PlanStatus = { id: string; status: string; isTrial: boolean; expiresAt: string | null; lastPaymentDate: string | null;
  amountPaid: string; user: Party; package: { packageCode: string } };
const name = (party?: Party) => party?.businessName || party?.fullName || '—';

export function AdminPaymentsPanel() {
  const [kind, setKind] = useState<'plans' | 'subscription' | 'b2b' | 'balances'>('plans');
  const [page, setPage] = useState(1);
  const [payments, setPayments] = useState<AdminPayment[]>([]);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [plans, setPlans] = useState<PlanStatus[]>([]);
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [notes, setNotes] = useState<AdminNote[]>([]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(''); setPayments([]); setBalances([]); setPlans([]); setMore(false);
    const path = kind === 'plans' ? `/subscription-status?page=${page}` : kind === 'balances' ? `/balances?page=${page}` : `/payments?kind=${kind}&page=${page}`;
    void adminRequest<{ payments?: AdminPayment[]; balances?: Balance[]; subscriptions?: PlanStatus[]; hasMore: boolean }>(path, 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) { setPayments(data.payments || []); setBalances(data.balances || []); setPlans(data.subscriptions || []); setMore(data.hasMore); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load payments.'); });
    return () => controller.abort();
  }, [kind, page, revision]);
  useEffect(() => {
    setNotes([]); setNote('');
    if (!selected || kind === 'balances' || kind === 'plans') return;
    const controller = new AbortController();
    void adminRequest<AdminNote[]>(`/payment-notes/${kind}/${encodeURIComponent(selected)}`, 'GET', undefined, controller.signal)
      .then((rows) => { if (!controller.signal.aborted) setNotes(rows); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load notes.'); });
    return () => controller.abort();
  }, [selected, kind, revision]);
  const addNote = async () => {
    if (!selected || kind === 'balances' || kind === 'plans' || !note.trim()) return;
    try { await adminRequest(`/payment-notes/${kind}/${encodeURIComponent(selected)}`, 'POST', { body: note }); setRevision((n) => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not save note.'); }
  };
  return <section className="space-y-4"><h2 className="text-2xl font-bold">Payments</h2>
    <div className="flex flex-wrap gap-2">{([['plans', 'Plan status'], ['subscription', 'SharVin payments'], ['b2b', 'B2B payments'], ['balances', 'Outstanding balances']] as const).map(([value, label]) =>
      <button key={value} className={kind === value ? adminPrimary : adminButton} onClick={() => { setKind(value); setPage(1); setSelected(null); }}>{label}</button>)}</div>
    {kind === 'subscription' && <p className="text-sm text-slate-600">Verified payments recorded after this feature is enabled appear here.</p>}
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    <div className="space-y-2">{payments.map((row) => <button key={row.id} onClick={() => setSelected(row.id)} className={`block w-full rounded-xl border p-4 text-left ${selected === row.id ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white'}`}>
      <strong>{kind === 'subscription' ? name(row.user) : `${name(row.retailer)} → ${name(row.wholesaler)}`}</strong>
      <span className="block">{money(row.amount)} · {row.paymentStatus || row.packageCode} · {localDate(row.paymentDate || row.createdAt)}</span>
    </button>)}
      {balances.map((row) => <div key={row.id} className="rounded-xl border border-slate-200 bg-white p-4"><strong>{name(row.retailer)} → {name(row.wholesaler)}</strong>
        <p>{money(row.currentBalance)} outstanding · {localDate(row.lastTransactionAt)}</p></div>)}
      {plans.map((row) => <div key={row.id} className="rounded-xl border bg-white p-4"><strong>{name(row.user)}</strong>
        <p>{row.package.packageCode} · {row.isTrial ? 'Trial' : row.status === 'active' && row.expiresAt && Date.parse(row.expiresAt) < Date.now() ? 'Expired' : row.status}</p>
        <p className="text-sm text-slate-600">Expires {localDate(row.expiresAt)} · Last payment {localDate(row.lastPaymentDate)}</p></div>)}
      {!payments.length && !balances.length && !plans.length && <p className="text-slate-600">No records on this page.</p>}
    </div>
    <div className="flex items-center gap-3"><button className={adminButton} disabled={page === 1} onClick={() => { setPage((n) => n - 1); setSelected(null); }}>Previous</button>
      <span>{page}</span><button className={adminButton} disabled={!more} onClick={() => { setPage((n) => n + 1); setSelected(null); }}>Next</button></div>
    {selected && kind !== 'balances' && kind !== 'plans' && <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5"><h3 className="text-lg font-bold">Internal payment notes</h3>
      {notes.map((row) => <p key={row.id} className="whitespace-pre-wrap rounded-lg bg-slate-50 p-3">{row.body} <span className="block text-xs text-slate-500">{localDate(row.createdAt)}</span></p>)}
      <form onSubmit={(e) => { e.preventDefault(); void addNote(); }}><textarea required maxLength={2000} className={adminInput} value={note} onChange={(e) => setNote(e.target.value)} />
        <button className={adminPrimary + ' mt-2'}>Save note</button></form></div>}
  </section>;
}
