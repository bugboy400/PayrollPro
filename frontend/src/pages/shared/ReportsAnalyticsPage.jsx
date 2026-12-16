import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import { Download } from 'lucide-react';

export default function ReportsAnalyticsPage() {
  const { hasPermission, hasRole } = useAuth();
  const canExportPayroll = hasRole('ADMIN', 'HR', 'PAYROLL_MANAGER') && (hasPermission('ANALYTICS_VIEW') || hasPermission('REPORT_EXPORT'));
  const [year, setYear] = useState(new Date().getFullYear());
  const [month, setMonth] = useState(new Date().getMonth() + 1);
  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [metadata, setMetadata] = useState([]);
  const [dataset, setDataset] = useState('payroll');
  const [format, setFormat] = useState('xlsx');
  const [columns, setColumns] = useState([]);
  const [periodFrom, setPeriodFrom] = useState(`${new Date().getFullYear()}-01`);
  const [periodTo, setPeriodTo] = useState(`${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`);
  const [search, setSearch] = useState('');
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    Promise.all([api.get('/dashboard'), api.get('/reports/builder/metadata')])
      .then(([dashboardResult, metadataResult]) => { setDashboard(dashboardResult.data); setMetadata(metadataResult.data?.datasets || []); })
      .catch((err) => toast.error(getError(err)))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    const selected = metadata.find((item) => item.id === dataset);
    setColumns(selected?.fields?.map((field) => field.key) || []);
  }, [dataset, metadata]);

  const exportPayrollCsv = async () => {
    try {
      const res = await api.get('/reports/payroll.csv', {
        params: { year, month },
        responseType: 'blob',
      });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = `payroll-${year}-${String(month).padStart(2, '0')}.csv`;
      a.click();
      window.URL.revokeObjectURL(url);
      toast.success('Payroll CSV downloaded');
    } catch (err) {
      toast.error(getError(err) || 'Could not export payroll CSV');
    }
  };

  const selectedDataset = metadata.find((item) => item.id === dataset);
  const exportBuilderReport = async () => {
    if (!columns.length) { toast.error('Select at least one report column'); return; }
    setExporting(true);
    try {
      const { data } = await api.post('/reports/builder/export', { dataset, format, columns, periodFrom, periodTo, search }, { responseType: 'blob' });
      const url = window.URL.createObjectURL(data);
      const a = document.createElement('a'); a.href = url; a.download = `payrollpro-${dataset}-report.${format}`; document.body.appendChild(a); a.click(); a.remove(); window.URL.revokeObjectURL(url);
      toast.success(`${format.toUpperCase()} report downloaded`);
    } catch (err) { toast.error(getError(err)); }
    finally { setExporting(false); }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Reports & Analytics</h1>
        <p className="text-sm text-slate-500">
          Operational reports and exports (separate from employee concerns)
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {(hasRole('EMPLOYEE') ? [
          ['Leave balance', dashboard?.employee?.leaveBalance ?? '—'],
          ['Leave used', dashboard?.employee?.leaveUsed ?? '—'],
          ['Open concerns', dashboard?.employee?.openReports ?? '—'],
        ] : [
          ['Employees', dashboard?.totalEmployees ?? dashboard?.employees ?? '—'],
          ['Active', dashboard?.activeEmployees ?? dashboard?.active ?? '—'],
          ['Pending leave', dashboard?.pendingLeaves ?? dashboard?.leavePending ?? '—'],
          ['Open concerns', dashboard?.openReports ?? dashboard?.reportsOpen ?? '—'],
        ]).map(([label, value]) => (
          <div key={label} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <p className="text-sm text-slate-500">{label}</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{loading ? '…' : value}</p>
          </div>
        ))}
      </div>

      {canExportPayroll && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="font-semibold text-slate-900">Payroll export</h2>
          <p className="mt-1 text-sm text-slate-500">
            Download payroll CSV for a period via <code className="text-xs">GET /api/reports/payroll.csv</code>
          </p>
          <div className="mt-4 flex flex-wrap items-end gap-3">
            <div>
              <label className="label">Year</label>
              <input
                type="number"
                className="input w-28"
                value={year}
                onChange={(e) => setYear(Number(e.target.value))}
              />
            </div>
            <div>
              <label className="label">Month</label>
              <input
                type="number"
                min={1}
                max={12}
                className="input w-24"
                value={month}
                onChange={(e) => setMonth(Number(e.target.value))}
              />
            </div>
            <button type="button" className="btn-primary" onClick={exportPayrollCsv}>
              <Download className="h-4 w-4" />
              Export CSV
            </button>
          </div>
        </section>
      )}

      {hasPermission('REPORT_EXPORT') && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-4">
          <div><h2 className="font-semibold text-slate-900">Dynamic report builder</h2><p className="mt-1 text-sm text-slate-500">Choose a dataset, fields, period range and output format. Exports are permission-checked and limited to 5,000 rows.</p></div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-sm">Dataset<select className="input mt-1" value={dataset} onChange={(e) => setDataset(e.target.value)}>{metadata.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
            <label className="text-sm">Format<select className="input mt-1" value={format} onChange={(e) => setFormat(e.target.value)}><option value="xlsx">Excel (.xlsx)</option><option value="pdf">PDF</option><option value="csv">CSV</option></select></label>
            <label className="text-sm">From period<input className="input mt-1" type="month" value={periodFrom} onChange={(e) => setPeriodFrom(e.target.value)} /></label>
            <label className="text-sm">To period<input className="input mt-1" type="month" value={periodTo} onChange={(e) => setPeriodTo(e.target.value)} /></label>
          </div>
          <label className="block text-sm">Search rows<input className="input mt-1" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Employee, department, status…" /></label>
          <div><p className="mb-2 text-sm font-medium">Columns</p><div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{(selectedDataset?.fields || []).map((field) => <label key={field.key} className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={columns.includes(field.key)} onChange={(e) => setColumns((old) => e.target.checked ? [...old, field.key] : old.filter((key) => key !== field.key))} />{field.label}</label>)}</div></div>
          <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-slate-500">Employee accounts are restricted to their own records. Large PDF exports are capped at 1,500 rows.</p><button type="button" className="btn-primary" disabled={exporting || !columns.length} onClick={exportBuilderReport}><Download className="h-4 w-4" />{exporting ? 'Preparing report…' : `Export ${format.toUpperCase()}`}</button></div>
        </section>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="font-semibold text-slate-900">Available analytics areas</h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-slate-600">
          <li>Workforce / employee counts (dashboard)</li>
          <li>Payroll period export (CSV)</li>
          <li>Audit trail (Administration → Admin Records / Audit)</li>
          <li>Leave & attendance summaries (via those modules)</li>
        </ul>
        <p className="mt-3 text-sm text-slate-500">
          Employee complaints and concerns are under <strong>Reports & Concerns</strong>, not this page.
        </p>
      </section>
    </div>
  );
}
