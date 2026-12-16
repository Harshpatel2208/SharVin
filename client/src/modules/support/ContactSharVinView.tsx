import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useLocation } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { useSupportCopy } from './supportCopy';
import { supportService } from './supportService';

export function ContactSharVinView() {
  const copy = useSupportCopy();
  const { user, isAuthenticated } = useRole();
  const location = useLocation();
  const [form, setForm] = useState({ name: user?.fullName || '', email: user?.email || '', subject: '', message: '' });
  const [screenshot, setScreenshot] = useState('');
  const [reference, setReference] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const update = (key: keyof typeof form, value: string) => setForm((current) => ({ ...current, [key]: value }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    setError('');
    setSending(true);
    const from = (location.state as { from?: unknown } | null)?.from;
    const page = typeof from === 'string' && /^\/(?!\/)[^?#]*$/.test(from) ? from : '/contact';
    try { setReference((await supportService.submit({ ...form, page, appVersion: 'web', ...(screenshot && { screenshot }) }, isAuthenticated)).id); }
    catch { setError(copy.failure); }
    finally { setSending(false); }
  };
  const input = 'mt-2 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-base text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-100';
  return (
    <main className="min-h-screen bg-slate-50 px-4 py-10 text-slate-900">
      <section className="mx-auto max-w-xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
        <Link to="/" className="font-semibold text-blue-700 hover:underline">← {copy.home}</Link>
        <h1 className="mt-6 text-3xl font-bold">{copy.contact}</h1>
        <p className="mt-2 text-slate-600">{copy.intro}</p>
        {reference ? <div role="status" className="mt-6 rounded-xl bg-emerald-50 p-4 text-emerald-900">
          {copy.success} <span className="block break-all font-semibold">{reference}</span>
        </div> : <form onSubmit={(event) => void submit(event)} className="mt-6 space-y-4">
          <label className="block font-semibold">{copy.name}<input className={input} required maxLength={100} autoComplete="name" value={form.name} onChange={(e) => update('name', e.target.value)} /></label>
          <label className="block font-semibold">{copy.email}<input className={input} required type="email" maxLength={254} autoComplete="email" value={form.email} onChange={(e) => update('email', e.target.value)} /></label>
          <label className="block font-semibold">{copy.subject}<input className={input} required maxLength={120} value={form.subject} onChange={(e) => update('subject', e.target.value)} /></label>
          <label className="block font-semibold">{copy.message}<textarea className={input} required maxLength={5000} rows={6} value={form.message} onChange={(e) => update('message', e.target.value)} /></label>
          <label className="block font-semibold">Screenshot, optional (PNG or JPEG, up to 500 KB)
            <input className="mt-2 block w-full" type="file" accept="image/png,image/jpeg" onChange={(e) => {
              const file = e.target.files?.[0]; setScreenshot(''); setError('');
              if (!file) return;
              if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 500_000) {
                e.target.value = ''; setError('Choose a PNG or JPEG under 500 KB.'); return;
              }
              const reader = new FileReader();
              reader.onload = () => { if (typeof reader.result === 'string') setScreenshot(reader.result); };
              reader.onerror = () => setError('Could not read the screenshot.');
              reader.readAsDataURL(file);
            }} />
          </label>
          <p className="text-sm text-slate-600">{copy.privacy}</p>
          {error && <p role="alert" className="text-rose-700">{error}</p>}
          <button disabled={sending} className="min-h-12 w-full rounded-xl bg-blue-700 px-5 font-bold text-white disabled:opacity-60">{sending ? copy.sending : copy.send}</button>
        </form>}
      </section>
    </main>
  );
}
