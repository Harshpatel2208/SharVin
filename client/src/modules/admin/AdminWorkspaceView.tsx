import { lazy, Suspense } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';

const Users = lazy(() => import('./AdminUsersPanel').then((m) => ({ default: m.AdminUsersPanel })));
const Payments = lazy(() => import('./AdminPaymentsPanel').then((m) => ({ default: m.AdminPaymentsPanel })));
const Offers = lazy(() => import('./AdminOffersPanel').then((m) => ({ default: m.AdminOffersPanel })));
const Website = lazy(() => import('./AdminWebsitePanel').then((m) => ({ default: m.AdminWebsitePanel })));
const Reports = lazy(() => import('./AdminReportsPanel').then((m) => ({ default: m.AdminReportsPanel })));
const Feedback = lazy(() => import('./AdminFeedbackPanel').then((m) => ({ default: m.AdminFeedbackPanel })));
const Announcements = lazy(() => import('./AdminAnnouncementsPanel').then((m) => ({ default: m.AdminAnnouncementsPanel })));
const sections = [['users', 'Users'], ['payments', 'Payments'], ['offers', 'Offers'], ['website', 'Website'],
  ['reports', 'Reports'], ['feedback', 'Feedback'], ['announcements', 'Announcements'], ['audit', 'Activity history'], ['support', 'Support inbox']] as const;

export function AdminWorkspaceView() {
  const { section = 'users' } = useParams();
  const { logout } = useRole();
  if (!sections.some(([key]) => key === section)) return <Navigate to="/admin/users" replace />;
  return <main className="min-h-screen bg-slate-50 text-slate-900">
    <header className="border-b border-slate-200 bg-white px-4 py-4 sm:px-8"><div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
      <div><p className="text-sm font-bold text-blue-700">SharVin</p><h1 className="text-2xl font-bold">Admin workspace</h1></div>
      <div className="flex gap-3"><Link to="/" className="font-semibold text-blue-700">Workspace</Link><button onClick={() => void logout()} className="font-semibold text-slate-700">Sign out</button></div>
    </div></header>
    <div className="mx-auto max-w-6xl space-y-5 p-4 sm:p-8">
      <nav aria-label="Admin sections" className="flex flex-wrap gap-2">{sections.map(([key, label]) => <Link key={key}
        to={key === 'support' ? '/admin/support' : '/admin/' + key} aria-current={section === key ? 'page' : undefined}
        className={`inline-flex min-h-11 items-center rounded-xl px-4 font-semibold ${section === key ? 'bg-blue-700 text-white' : 'border border-slate-200 bg-white text-slate-700'}`}>{label}</Link>)}</nav>
      <Suspense fallback={<p>Loading…</p>}>
        {section === 'users' && <Users />}{section === 'payments' && <Payments />}{section === 'offers' && <Offers />}
        {section === 'website' && <Website />}{(section === 'reports' || section === 'audit') && <Reports auditOnly={section === 'audit'} />}
        {section === 'feedback' && <Feedback />}{section === 'support' && <Navigate to="/admin/support" replace />}
        {section === 'announcements' && <Announcements />}
      </Suspense>
    </div>
  </main>;
}
