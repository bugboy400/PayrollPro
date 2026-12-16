import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';

export default function TaxProfileReviewPage() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);

  const load = async () => {
    setLoading(true);
    try {
      const { data } = await api.get('/tax-profiles/pending');
      setRows(Array.isArray(data) ? data : []);
    } catch (error) {
      toast.error(getError(error));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);

  const review = async (row, outcome) => {
    let reason = '';
    if (outcome === 'REJECT') {
      reason = window.prompt('Provide a reason for returning this tax declaration:') || '';
      if (reason.trim().length < 5) return;
    } else if (!window.confirm(`Verify the PAN and prior-employer declaration for ${row.employee?.employeeCode || 'this employee'} for ${row.taxYear}?`)) {
      return;
    }
    setBusyId(row.id);
    try {
      await api.post(`/tax-profiles/${row.id}/review`, { outcome, reason });
      toast.success(outcome === 'VERIFY' ? 'Tax declaration verified' : 'Tax declaration returned');
      await load();
    } catch (error) {
      toast.error(getError(error));
    } finally {
      setBusyId(null);
    }
  };

  return <div className="space-y-5">
    <div><h1 className="text-2xl font-bold text-slate-900">Employee Tax Declarations</h1><p className="text-sm text-slate-500">Review employee PAN and prior-employer income and withholding declarations. Only verified declarations are used in annual tax calculations.</p></div>
    <div className="card overflow-x-auto">
      <table className="w-full min-w-[760px] text-left text-sm">
        <thead className="border-b bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-3 py-2">Employee</th><th className="px-3 py-2">Tax year</th><th className="px-3 py-2">Schedule category</th><th className="px-3 py-2">PAN</th><th className="px-3 py-2">Prior taxable income</th><th className="px-3 py-2">Tax withheld</th><th className="px-3 py-2">Notes</th><th className="px-3 py-2">Review</th></tr></thead>
        <tbody className="divide-y">
          {rows.map((row) => <tr key={row.id}>
            <td className="px-3 py-3">{row.employee?.employeeCode} · {row.employee?.firstName} {row.employee?.lastName}</td>
            <td className="px-3 py-3">{row.taxYear}</td><td className="px-3 py-3">{row.taxCategory || 'GENERAL'}</td>
            <td className="px-3 py-3">{row.panNumber ? `••••${row.panNumber.slice(-3)}` : 'Not provided'}</td>
            <td className="px-3 py-3 tabular-nums">{Number(row.previousTaxableIncome || 0).toLocaleString()}</td>
            <td className="px-3 py-3 tabular-nums">{Number(row.previousTaxWithheld || 0).toLocaleString()}</td>
            <td className="max-w-[220px] px-3 py-3 text-xs text-slate-500">{row.declarationNotes || '—'}</td>
            <td className="px-3 py-3"><div className="flex gap-1"><button className="btn-primary text-xs" disabled={busyId === row.id} onClick={() => review(row, 'VERIFY')}>Verify</button><button className="btn-secondary text-xs" disabled={busyId === row.id} onClick={() => review(row, 'REJECT')}>Return</button></div></td>
          </tr>)}
          {!loading && rows.length === 0 && <tr><td colSpan={8} className="px-3 py-8 text-center text-slate-400">No tax declarations awaiting review</td></tr>}
          {loading && <tr><td colSpan={8} className="px-3 py-8 text-center text-slate-400">Loading tax declarations…</td></tr>}
        </tbody>
      </table>
    </div>
  </div>;
}
