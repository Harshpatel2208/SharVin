import { ModalShell } from '../../components/ui/ModalShell';
import React, { useState } from 'react';

interface ShiftCloseModalProps {
  onSubmit: (expectedCash: number) => void;
  onCancel: () => void;
}

export const ShiftCloseModal: React.FC<ShiftCloseModalProps> = ({ onSubmit, onCancel }) => {
  const [cashAmount, setCashAmount] = useState('');
  const expectedCash = Number(cashAmount);
  const isValid = cashAmount.trim() !== '' && Number.isFinite(expectedCash) && expectedCash >= 0;

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!isValid) return;
    onSubmit(expectedCash);
  };

  return <ModalShell title="Close your shift" onClose={onCancel} footer={<>
    <button type="button" onClick={onCancel} className="min-h-11 rounded-lg border border-slate-300 px-4 font-semibold">Cancel</button>
    <button type="submit" form="shift-close-form" disabled={!isValid} className="min-h-11 rounded-lg bg-blue-700 px-4 text-white disabled:opacity-50">Submit &amp; Sign Out</button>
  </>}>
    <form id="shift-close-form" onSubmit={handleSubmit}>
        <p className="mt-1 text-sm leading-5 text-slate-500">
          Count the cash before signing out. This amount will be used for the end-of-day Galla check.
        </p>

        <label htmlFor="expected-cash" className="mt-6 block text-sm font-semibold text-slate-800">
          Expected Cash in Drawer
        </label>
        <div className="mt-2 flex min-h-14 items-center rounded-xl bg-slate-50 px-4 ring-1 ring-slate-300 focus-within:ring-2 focus-within:ring-blue-600">
          <span className="mr-2 text-xl font-bold text-slate-500">₹</span>
          <input
            id="expected-cash"
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            autoFocus
            required
            value={cashAmount}
            onChange={(event) => setCashAmount(event.target.value)}
            placeholder="0.00"
            className="min-w-0 flex-1 bg-transparent text-2xl font-bold text-slate-950 outline-none placeholder:text-slate-300"
          />
        </div>

    </form>
  </ModalShell>;
};
