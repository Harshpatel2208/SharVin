import { useState } from 'react';

export type Satisfaction = { rating: number; comment: string | null; createdAt: string };

export function SupportSatisfactionForm({ value, onRate }: { value: Satisfaction | null; onRate: (rating: number, comment: string) => Promise<void> }) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (!rating || busy) return;
    setBusy(true); setError('');
    try { await onRate(rating, comment); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not save your rating.'); }
    finally { setBusy(false); }
  };
  if (value) return <p className="rounded-lg bg-emerald-50 p-3 text-emerald-900">Your support rating · {value.rating}/5
    {value.comment && <span className="mt-1 block whitespace-pre-wrap break-words">{value.comment}</span>}</p>;
  return <form className="space-y-2 rounded-xl bg-slate-50 p-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    <fieldset><legend className="font-semibold">How was your support experience?</legend>
      <div className="mt-2 flex gap-2">{[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" aria-pressed={rating === n}
        className={`min-h-11 min-w-11 rounded-xl border font-semibold ${rating === n ? 'bg-blue-700 text-white' : 'bg-white text-slate-800'}`}
        onClick={() => setRating(n)}>{n}</button>)}</div><p className="text-sm text-slate-600">1 = poor · 5 = excellent</p></fieldset>
    <label className="block">Comment (optional)<textarea className="mt-1 w-full rounded-xl border border-slate-300 p-3" maxLength={1000}
      value={comment} onChange={(e) => setComment(e.target.value)} rows={2} /></label>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    <button className="min-h-11 rounded-xl bg-blue-700 px-4 font-semibold text-white disabled:opacity-50" disabled={!rating || busy}>Submit rating</button>
  </form>;
}
