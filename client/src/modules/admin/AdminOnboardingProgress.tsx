import { useEffect, useState } from 'react';
import { adminButton, adminRequest } from './adminService';

type Progress = { retailer: boolean; steps: { key: string; complete: boolean }[] };
const labels: Record<string, string> = { profile: 'Business profile', email: 'Business email', catalog: 'Catalog or inventory',
  connections: 'Trading connection', orders: 'First order' };

export function AdminOnboardingProgress({ userId }: { userId: string }) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setProgress(null); setError('');
    void adminRequest<Progress>('/users/' + encodeURIComponent(userId) + '/onboarding', 'GET', undefined, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setProgress(data); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load onboarding progress.'); });
    return () => controller.abort();
  }, [userId, revision]);
  return <section className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-4">
    <div className="flex items-center justify-between gap-2"><h4 className="font-bold">Onboarding progress</h4>
      <button className={adminButton} onClick={() => setRevision((n) => n + 1)}>Refresh</button></div>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    {!progress && !error && <p>Loading progress…</p>}
    {progress && <><p className="text-sm text-slate-600">{progress.steps.filter((s) => s.complete).length} of {progress.steps.length} steps complete</p>
      <ul className="space-y-1">{progress.steps.map((step) => <li key={step.key} className="flex justify-between gap-2">
        <span>{labels[step.key] || step.key}</span><span className={step.complete ? 'text-emerald-700' : 'text-slate-600'}>{step.complete ? 'Complete' : 'Pending'}</span></li>)}</ul></>}
  </section>;
}
