import { useEffect, useRef, useState } from 'react';
import { supportService, type SupportReplyTemplate } from './supportService';

const button = 'min-h-11 rounded-xl border border-slate-300 px-4 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const input = 'mt-1 w-full rounded-xl border border-slate-300 bg-white p-3 text-slate-900';

export function SupportReplyTemplates({ onInsert, hasDraft, disabled }: { onInsert: (body: string) => void; hasDraft: boolean; disabled: boolean }) {
  const [rows, setRows] = useState<SupportReplyTemplate[]>([]);
  const [selected, setSelected] = useState('');
  const [editing, setEditing] = useState<SupportReplyTemplate | 'new' | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const createId = useRef('');
  useEffect(() => {
    const controller = new AbortController();
    void supportService.templates(controller.signal).then((data) => { if (!controller.signal.aborted) setRows(data); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load templates.'); });
    return () => controller.abort();
  }, [revision]);

  const edit = (row: SupportReplyTemplate | 'new') => {
    setEditing(row); setTitle(row === 'new' ? '' : row.title); setBody(row === 'new' ? '' : row.body);
    if (row === 'new') createId.current = crypto.randomUUID();
    setError(''); setNotice('');
  };
  const save = async () => {
    if (!editing || busy || !title.trim() || !body.trim()) return;
    setBusy(true); setError('');
    try {
      if (editing === 'new') await supportService.createTemplate(createId.current, title, body);
      else await supportService.updateTemplate({ ...editing, title, body });
      setEditing(null); setNotice('Template saved.'); setRevision((n) => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save template.'); }
    finally { setBusy(false); }
  };
  const toggle = async (row: SupportReplyTemplate) => {
    if (busy || !window.confirm(row.isActive ? 'Archive this template?' : 'Restore this template?')) return;
    setBusy(true); setError('');
    try {
      await supportService.updateTemplate({ ...row, isActive: !row.isActive });
      if (selected === row.id) setSelected('');
      setNotice(row.isActive ? 'Template archived.' : 'Template restored.'); setRevision((n) => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not change template.'); }
    finally { setBusy(false); }
  };
  return <section className="mt-5 space-y-3 rounded-xl border border-slate-200 p-3">
    <h3 className="font-bold">Saved reply templates</h3>
    <div className="flex flex-wrap items-center gap-2"><select aria-label="Choose a reply template" className={input + ' mt-0 flex-1'} value={selected}
      onChange={(e) => setSelected(e.target.value)}><option value="">Choose a template</option>
      {rows.filter((r) => r.isActive).map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}</select>
      <button className={button} disabled={disabled || !selected} onClick={() => {
        const row = rows.find((r) => r.id === selected && r.isActive);
        if (row && (!hasDraft || window.confirm('Replace the current reply draft?'))) onInsert(row.body);
      }}>Insert into draft</button></div>
    <p className="text-sm text-slate-600">Review and edit the draft before sending an email.</p>
    <details><summary className="cursor-pointer font-semibold">Manage templates</summary>
      <div className="mt-3 space-y-2"><button className={button} disabled={busy} onClick={() => edit('new')}>New template</button>
        {rows.map((r) => <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-lg border p-2"><span className="flex-1">{r.title}{!r.isActive && ' · Archived'}</span>
          <button className={button} disabled={busy} onClick={() => edit(r)}>Edit</button>
          <button className={button} disabled={busy} onClick={() => void toggle(r)}>{r.isActive ? 'Archive' : 'Restore'}</button></div>)}
        {editing && <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <label className="block">Title<input required maxLength={120} className={input} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <label className="block">Reply text<textarea required maxLength={5000} rows={4} className={input} value={body} onChange={(e) => setBody(e.target.value)} /></label>
          <div className="flex gap-2"><button className={button} disabled={busy}>Save template</button>
            <button type="button" className={button} disabled={busy} onClick={() => setEditing(null)}>Cancel</button></div></form>}
      </div>
    </details>
    {error && <p role="alert" className="text-rose-700">{error} <button className={button} onClick={() => { setRevision((n) => n + 1); setError(''); }}>Reload</button></p>}
    {notice && <p role="status" className="text-emerald-700">{notice}</p>}
  </section>;
}
