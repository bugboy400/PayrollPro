import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import PayslipsPage from './PayslipsPage';
import { formatNPR } from '../../lib/format';

const payrollStatus = { FAILED: 'Failed · action required', DRAFT: 'Draft', PROCESSING: 'Processing', PROCESSED: 'Processed', HR_APPROVED: 'HR approved', ADMIN_APPROVED: 'Admin approved', PAID: 'Paid', LOCKED: 'Locked' };
const paymentStatus = {
  PROCESSING: 'Processing',
  EVIDENCE_SUBMITTED: 'Evidence submitted',
  VERIFIED: 'Verified',
  EMPLOYEE_CONFIRMED: 'Fully approved',
  DISPUTED: 'Disputed',
  FAILED: 'Failed',
  REVERSED: 'Reversed',
  RECONCILED: 'Reconciled',
};
const money = (value) => formatNPR(value);
const remainingToPay = (record) => {
  const paid = (record?.payments || []).filter((payment) => !['FAILED', 'REVERSED'].includes(payment.status)).reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
  const adjustmentImpact = (record?.adjustments || []).reduce((sum, adjustment) => sum + Number(adjustment.impactAmount || 0), 0);
  return Math.max(0, Number(record?.net || 0) + adjustmentImpact - paid);
};

// Some failed runs created by older builds stored the same failure text twice.
// Collapse exact repeated copies so the run row shows one readable explanation.
const uniqueFailureReason = (value) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  for (let size = 1; size <= Math.floor(text.length / 2); size += 1) {
    if (text.length % size === 0 && text === text.slice(0, size).repeat(text.length / size)) return text.slice(0, size).trim();
  }
  return text;
};

export default function PayrollPage() {
  const { user, hasPermission, hasRole } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const employeeView = hasRole('EMPLOYEE');
  const canViewPayrollWorkspace = ['PAYROLL_VIEW', 'PAYROLL_PROCESS', 'PAYROLL_APPROVE', 'PAYROLL_PAY', 'PAYROLL_LOCK'].some((code) => hasPermission(code));
  const canViewPayments = ['PAYMENT_VIEW', 'PAYMENT_INITIATE', 'PAYMENT_VERIFY', 'PAYMENT_RECONCILE'].some((code) => hasPermission(code)) || hasRole('HR') || hasRole('ADMIN');
  const tabs = employeeView
    ? [
        ...(hasPermission('SALARY_VIEW') ? [{ id: 'compensation', label: 'My Compensation' }] : []),
        ...(hasPermission('PAYSLIP_VIEW') ? [{ id: 'payslips', label: 'Payslips' }] : []),
        ...(canViewPayments ? [{ id: 'payments', label: 'Payment History' }] : []),
      ]
    : [
        ...(canViewPayrollWorkspace ? [{ id: 'overview', label: 'Overview' }, { id: 'runs', label: 'Payroll Runs' }] : []),
        ...(hasPermission('PAYSLIP_VIEW') ? [{ id: 'payslips', label: 'Payslips' }] : []),
        ...(canViewPayments ? [{ id: 'payments', label: 'Payments & Reconciliation' }] : []),
      ];
  const tabIds = tabs.map((item) => item.id).join('|');
  const [periods, setPeriods] = useState([]);
  const [payments, setPayments] = useState([]);
  const [paymentSearch, setPaymentSearch] = useState('');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState('ALL');
  const [mySalary, setMySalary] = useState(null);
  const [myContributions, setMyContributions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [processing, setProcessing] = useState(false);
  const [preflight, setPreflight] = useState(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [selectedPayrollEmployeeIds, setSelectedPayrollEmployeeIds] = useState([]);
  const [activeTab, setActiveTab] = useState(employeeView ? 'compensation' : 'overview');
  const [year, setYear] = useState(new Date().getFullYear());
  const [month, setMonth] = useState(new Date().getMonth() + 1);
  const [payPeriod, setPayPeriod] = useState(null);
  const [selectedPaymentEmployeeIds, setSelectedPaymentEmployeeIds] = useState([]);
  const [partialRecord, setPartialRecord] = useState(null);
  const [partialAmount, setPartialAmount] = useState('');
  const [partialMethod, setPartialMethod] = useState('BANK_TRANSFER');
  const [partialRef, setPartialRef] = useState('');
  const [partialNotes, setPartialNotes] = useState('');
  const [partialReplacementId, setPartialReplacementId] = useState('');
  const [method, setMethod] = useState('BANK_TRANSFER');
  const [batchRef, setBatchRef] = useState('');
  const [batchNotes, setBatchNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [actionDialog, setActionDialog] = useState(null);
  const [actionForm, setActionForm] = useState({ reason: '', reference: '', outcome: 'PAYMENT_CONFIRMED', note: '', checks: ['AMOUNT_MATCHES', 'EMPLOYEE_DETAILS_MATCH', 'BANK_EVIDENCE_REVIEWED', 'PAYMENT_PROCESSED'] });
  const [statementFrom, setStatementFrom] = useState(`${new Date().getFullYear()}-01-01`);
  const [statementTo, setStatementTo] = useState(new Date().toISOString().slice(0, 10));
  const [statementSections, setStatementSections] = useState(['salary', 'tax', 'ssf', 'pf', 'other', 'payments']);
  const [statementBusy, setStatementBusy] = useState(false);
  const [exceptionRequests, setExceptionRequests] = useState([]);
  const [exceptionAction, setExceptionAction] = useState('PROCESS_PAYROLL');
  const [exceptionReason, setExceptionReason] = useState('');
  const [exceptionBusy, setExceptionBusy] = useState(false);
  const hasApprovedException = (action, targetYear, targetMonth) => exceptionRequests.some((x) => x.action === action && x.year === Number(targetYear) && x.month === Number(targetMonth) && x.status === 'APPROVED');
  const canProcessPeriod = (targetYear, targetMonth) => hasRole('PAYROLL_MANAGER') || (hasRole('ADMIN') && hasApprovedException('PROCESS_PAYROLL', targetYear, targetMonth));
  const canInitiatePeriodPayment = (targetYear, targetMonth) => hasRole('PAYROLL_MANAGER') || (hasRole('ADMIN') && hasApprovedException('INITIATE_PAYMENT', targetYear, targetMonth));

  const load = async () => {
    setLoading(true);
    try {
      const canViewPayments = hasPermission('PAYMENT_VIEW') || hasPermission('PAYMENT_INITIATE') || hasPermission('PAYMENT_VERIFY') || hasPermission('PAYMENT_RECONCILE') || hasRole('HR') || hasRole('ADMIN');
      const [payrollResult, paymentResult, salaryResult, contributionResult, exceptionResult] = await Promise.all([
        api.get('/payroll'),
        canViewPayments ? api.get('/payments') : Promise.resolve({ data: [] }),
        employeeView ? api.get('/salary') : Promise.resolve({ data: [] }),
        employeeView ? api.get('/payroll-contributions') : Promise.resolve({ data: [] }),
        (hasRole('ADMIN') || hasRole('HR')) ? api.get('/payroll/exception-authorizations') : Promise.resolve({ data: [] }),
      ]);
      setPeriods(Array.isArray(payrollResult.data) ? payrollResult.data : payrollResult.data?.data || []);
      setPayments(Array.isArray(paymentResult.data) ? paymentResult.data : []);
      setMySalary(Array.isArray(salaryResult.data) ? salaryResult.data[0] || null : null);
      setMyContributions(Array.isArray(contributionResult.data) ? contributionResult.data : []);
      setExceptionRequests(Array.isArray(exceptionResult.data) ? exceptionResult.data : []);
    } catch (err) { toast.error(getError(err)); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);
  useEffect(() => { const tab = searchParams.get('tab'); if (tab && tabs.some((item) => item.id === tab)) setActiveTab(tab); }, [searchParams, tabIds]);
  useEffect(() => { if (!tabs.some((item) => item.id === activeTab)) setActiveTab(tabs[0]?.id || (employeeView ? 'compensation' : 'overview')); }, [tabIds, activeTab]);

  const processPayroll = async () => {
    setPreflightLoading(true);
    try {
      const { data } = await api.get('/payroll/preflight', { params: { year, month } });
      setPreflight(data);
      setSelectedPayrollEmployeeIds((data.summary?.employeeConfigurations || []).filter((item) => item.payrollEligible && item.salaryConfigured).map((item) => item.employeeId));
    } catch (err) { toast.error(getError(err)); }
    finally { setPreflightLoading(false); }
  };

  const confirmProcessPayroll = async () => {
    if (!preflight?.ready) return;
    setProcessing(true);
    try { await api.post('/payroll/process', { year, month, employeeIds: selectedPayrollEmployeeIds }); toast.success('Payroll processed'); setPreflight(null); await load(); }
    catch (err) { toast.error(getError(err)); }
    finally { setProcessing(false); }
  };

  const action = async (id, endpoint, label, body = {}) => {
    try { await api.post(`/payroll/${id}/${endpoint}`, body); toast.success(label); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const initiateBatch = async (event) => {
    event.preventDefault();
    if (!payPeriod) return;
    setSubmitting(true);
    try {
      const { data } = await api.post(`/payroll/${payPeriod.id}/pay`, { method, batchReference: batchRef, transactionRef: batchRef, notes: batchNotes, employeeIds: selectedPaymentEmployeeIds });
      toast.success(`${data.paymentsCreated} employee payment records initiated. They are not yet marked paid.`);
      setPayPeriod(null); setSelectedPaymentEmployeeIds([]); setBatchRef(''); setBatchNotes(''); await load(); setActiveTab('payments');
    } catch (err) { toast.error(getError(err)); }
    finally { setSubmitting(false); }
  };

  const initiatePartial = async (event) => {
    event.preventDefault(); if (!partialRecord) return;
    setSubmitting(true);
    try { await api.post(`/payroll-records/${partialRecord.id}/payments`, { amount: Number(partialAmount), method: partialMethod, transactionRef: partialRef, notes: partialNotes, ...(partialReplacementId ? { replacementForPaymentId: Number(partialReplacementId) } : {}) }); toast.success('Additional payment recorded as processing; it still needs evidence and verification.'); setPartialRecord(null); setPartialAmount(''); setPartialRef(''); setPartialNotes(''); setPartialReplacementId(''); await load(); }
    catch (err) { toast.error(getError(err)); }
    finally { setSubmitting(false); }
  };

  const uploadEvidence = async (paymentId, file, evidenceType = 'EMPLOYER') => {
    if (!file) return;
    const form = new FormData(); form.append('evidence', file); form.append('evidenceType', evidenceType);
    try { await api.post(`/payments/${paymentId}/evidence`, form, { headers: { 'Content-Type': 'multipart/form-data' } }); toast.success(evidenceType === 'EMPLOYEE_RECEIPT' ? 'Receipt evidence uploaded' : 'Employer payment evidence uploaded'); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const confirmPayment = async (paymentId) => {
    try { await api.post(`/payments/${paymentId}/confirm`); toast.success('Receipt confirmed. Payment is now fully approved.'); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const acknowledgeCashPayment = async (payment) => {
    if (!window.confirm(`Confirm that you physically received NPR ${money(payment.amount)} in cash?`)) return;
    try { await api.post(`/payments/${payment.id}/cash-acknowledgment`, { receivedAt: new Date().toISOString().slice(0, 10), amount: Number(payment.amount), acknowledgment: true }); toast.success('Cash receipt acknowledged.'); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const uploadBatchEvidence = async (batchId, file) => {
    if (!file) return;
    const form = new FormData(); form.append('evidence', file);
    try { await api.post(`/payment-batches/${batchId}/evidence`, form, { headers: { 'Content-Type': 'multipart/form-data' } }); toast.success('Shared batch evidence uploaded'); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const downloadBatchEvidence = async (batchId, evidence) => {
    try {
      const { data } = await api.get(`/payment-batches/${batchId}/evidence/${evidence.id}/download`, { responseType: 'blob' });
      const url = URL.createObjectURL(data); const anchor = document.createElement('a'); anchor.href = url; anchor.download = evidence.fileName || 'batch-payment-evidence'; document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
    } catch (err) { toast.error(getError(err)); }
  };

  const editPaymentReference = async (payment) => {
    const value = window.prompt('Enter or correct the transaction / settlement reference:', payment.transactionRef || '');
    if (value === null) return;
    try { await api.patch(`/payments/${payment.id}/reference`, { transactionRef: value.trim() }); toast.success('Payment reference updated; previous value retained in activity history.'); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const recordCashDisbursement = async (payment) => {
    const date = window.prompt('Cash handover date (YYYY-MM-DD):', new Date().toISOString().slice(0, 10)); if (!date) return;
    const recipient = window.prompt('Employee / recipient full name:'); if (!recipient?.trim()) return;
    const handedOverBy = window.prompt('Name of person handing over the cash:'); if (!handedOverBy?.trim()) return;
    const witness = window.prompt('Witness name (optional):') || '';
    const voucherReference = window.prompt('Cash voucher / register reference (optional):') || '';
    try { await api.post(`/payments/${payment.id}/cash-disbursement`, { date, amount: Number(payment.amount), recipient: recipient.trim(), handedOverBy: handedOverBy.trim(), witness: witness.trim(), voucherReference: voucherReference.trim() }); toast.success('Employer cash-disbursement details recorded. Employee acknowledgment is still required.'); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const requestExceptionAuthorization = async (event) => {
    event.preventDefault(); setExceptionBusy(true);
    try { await api.post('/payroll/exception-authorizations', { action: exceptionAction, year: Number(year), month: Number(month), reason: exceptionReason.trim() }); toast.success('Emergency authorization request sent to HR'); setExceptionReason(''); await load(); }
    catch (err) { toast.error(getError(err)); }
    finally { setExceptionBusy(false); }
  };

  const reviewExceptionAuthorization = async (id, approve) => {
    try { if (approve) await api.post(`/payroll/exception-authorizations/${id}/approve`); else { const reason = window.prompt('Reason for rejecting this emergency authorization (minimum 8 characters):'); if (!reason || reason.trim().length < 8) return; await api.post(`/payroll/exception-authorizations/${id}/reject`, { reason: reason.trim() }); } toast.success(approve ? 'Emergency authorization approved' : 'Emergency authorization rejected'); await load(); }
    catch (err) { toast.error(getError(err)); }
  };

  const openPaymentAction = (type, payment) => {
    setActionForm({ reason: '', reference: '', outcome: 'PAYMENT_CONFIRMED', note: '', checks: ['AMOUNT_MATCHES', 'EMPLOYEE_DETAILS_MATCH', 'BANK_EVIDENCE_REVIEWED', 'PAYMENT_PROCESSED'] });
    setActionDialog({ type, payment });
  };

  const submitPaymentAction = async (event) => {
    event.preventDefault();
    if (!actionDialog) return;
    const { type, payment } = actionDialog;
    const reason = actionForm.reason.trim();
    try {
      if (type === 'VERIFY') await api.post(`/payments/${payment.id}/verify`, { note: actionForm.note.trim(), checks: actionForm.checks });
      if (type === 'DISPUTE') await api.post(`/payments/${payment.id}/dispute`, { reason });
      if (type === 'RECONCILE') await api.post(`/payments/${payment.id}/reconcile`, { bankReference: actionForm.reference.trim() });
      if (type === 'REVERSE') await api.post(`/payments/${payment.id}/reverse`, { reason, reversalReference: actionForm.reference.trim() });
      if (type === 'RESOLVE') {
        const dispute = payment.disputes?.find((d) => d.status === 'OPEN');
        if (!dispute) throw new Error('No open dispute was found for this payment');
        await api.post(`/payments/${payment.id}/disputes/${dispute.id}/resolve`, { outcome: actionForm.outcome, resolution: reason });
      }
      toast.success(({ VERIFY: 'Payment independently verified', DISPUTE: 'Payment dispute submitted', RECONCILE: 'Payment reconciled', REVERSE: 'Payment reversed; original history retained', RESOLVE: 'Dispute investigation saved' })[type]);
      setActionDialog(null);
      await load();
    } catch (err) { toast.error(getError(err)); }
  };

  const downloadStatement = async () => {
    if (!statementFrom || !statementTo || statementFrom > statementTo) { toast.error('Choose a valid custom date range'); return; }
    if (!statementSections.length) { toast.error('Select at least one statement section'); return; }
    setStatementBusy(true);
    try {
      const { data } = await api.get('/payroll-statements/pdf', { params: { period: 'custom', from: statementFrom, to: statementTo, sections: statementSections.join(','), recorded: 'recorded' }, responseType: 'blob' });
      const url = URL.createObjectURL(data);
      const link = document.createElement('a'); link.href = url; link.download = `payroll-statement-${statementFrom}-to-${statementTo}.pdf`; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
      toast.success('Recorded salary and contribution statement downloaded');
    } catch (err) { toast.error(getError(err)); }
    finally { setStatementBusy(false); }
  };

  const downloadEvidence = async (paymentId, evidence) => {
    try {
      const { data } = await api.get(`/payments/${paymentId}/evidence/${evidence.id}/download`, { responseType: 'blob' });
      const url = URL.createObjectURL(data);
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = evidence.fileName || 'payment-evidence'; document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
    } catch (err) { toast.error(getError(err)); }
  };

  const totals = useMemo(() => {
    const records = periods.flatMap((p) => p.records || []);
    return { gross: records.reduce((sum, r) => sum + Number(r.gross || 0), 0), net: records.reduce((sum, r) => sum + Number(r.net || 0) + (r.adjustments || []).reduce((adj, item) => adj + Number(item.impactAmount || 0), 0), 0), disputed: payments.filter((p) => p.status === 'DISPUTED').length, outstanding: payments.filter((p) => ['PROCESSING', 'EVIDENCE_SUBMITTED'].includes(p.status)).length };
  }, [periods, payments]);

  const filteredPayments = useMemo(() => payments.filter((payment) => {
    const search = paymentSearch.trim().toLowerCase();
    const employee = payment.payrollRecord?.employee;
    const searchable = `${employee?.firstName || ''} ${employee?.lastName || ''} ${employee?.employeeCode || ''} ${payment.transactionRef || ''}`.toLowerCase();
    const statusMatches = paymentStatusFilter === 'ALL'
      || (paymentStatusFilter === 'ADMIN_VERIFIED' && payment.status === 'VERIFIED' && payment.verifiedBy?.role === 'ADMIN')
      || (paymentStatusFilter === 'HR_VERIFIED' && payment.status === 'VERIFIED' && payment.verifiedBy?.role === 'HR')
      || (paymentStatusFilter === 'ADMIN_OR_HR_VERIFIED' && payment.status === 'VERIFIED')
      || (paymentStatusFilter === 'AWAITING_EMPLOYEE' && payment.status === 'VERIFIED')
      || payment.status === paymentStatusFilter;
    return (!search || searchable.includes(search)) && statusMatches;
  }), [payments, paymentSearch, paymentStatusFilter]);

  const paymentGroups = useMemo(() => {
    const grouped = new Map();
    for (const payment of filteredPayments) {
      const period = payment.payrollRecord?.period;
      const key = period ? `${period.year}-${String(period.month).padStart(2, '0')}` : 'Unknown period';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(payment);
    }
    return [...grouped.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([key, rows]) => ({ key, rows }));
  }, [filteredPayments]);

  const actionTitle = actionDialog ? ({ VERIFY: 'Independent payment verification', DISPUTE: 'Report payment not received', RECONCILE: 'Reconcile payment', REVERSE: 'Reverse payment', RESOLVE: 'Resolve payment dispute' }[actionDialog.type] || 'Payment action') : '';
  // Salary structures are stored in their entered basis. Show annual fixed
  // compensation as monthly equivalents on the employee's My Pay page.
  const basicDivisor = (mySalary?.basicSalaryBasis || mySalary?.salaryBasis) === 'ANNUAL' ? 12 : 1;
  const allowanceDivisor = (mySalary?.allowancesSalaryBasis || mySalary?.salaryBasis) === 'ANNUAL' ? 12 : 1;
  const monthlySalary = mySalary ? {
    basicSalary: Number(mySalary.basicSalary || 0) / basicDivisor,
    housingAllowance: Number(mySalary.housingAllowance || 0) / allowanceDivisor,
    transportAllowance: Number(mySalary.transportAllowance || 0) / allowanceDivisor,
    otherAllowance: Number(mySalary.otherAllowance || 0) / allowanceDivisor,
    overtimeRate: Number(mySalary.overtimeRate || 0),
  } : null;


  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold">{employeeView ? 'My Pay' : 'Payroll'}</h1>
          <p className="text-sm text-slate-500">{employeeView ? 'Your salary statements, payment evidence and receipt history.' : 'Payroll processing, approvals, payment evidence and reconciliation.'}</p>
        </div>
        {!employeeView && hasPermission('PAYROLL_PROCESS') && activeTab === 'runs' && (
          <div className="flex flex-wrap items-end gap-2">
            <div><label className="label">Year</label><input type="number" className="input w-24" value={year} onChange={(e) => setYear(Number(e.target.value))} /></div>
            <div><label className="label">Month</label><input type="number" min={1} max={12} className="input w-20" value={month} onChange={(e) => setMonth(Number(e.target.value))} /></div>
            {canProcessPeriod(year, month) && <button className="btn-primary" disabled={processing || preflightLoading || !Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12} onClick={processPayroll}>{preflightLoading ? 'Checking setup…' : `Review & process ${year}-${String(month).padStart(2, '0')}`}</button>}
            <p className="w-full text-xs text-slate-500">Selected period: {year}-{String(month).padStart(2, '0')}. Existing runs below are listed separately and are not changed by selecting a month.</p>
          </div>
        )}
      </div>

      {!employeeView && activeTab === 'runs' && (
        <section className="card space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2"><div><h2 className="font-semibold">Payroll Manager unavailable?</h2><p className="text-xs text-slate-500">Admin may request a one-action exception only when no active Payroll Manager account exists. HR must approve before Admin can process payroll or initiate payments.</p></div><button type="button" className="btn-secondary text-xs" onClick={load}>Refresh approval status</button></div>
          {hasRole('ADMIN') && <form onSubmit={requestExceptionAuthorization} className="grid gap-2 sm:grid-cols-[1fr_2fr_auto]">
            <span className="self-center text-xs text-slate-500">Scope: {year}-{String(month).padStart(2, '0')}</span><select className="input" value={exceptionAction} onChange={(e) => setExceptionAction(e.target.value)}><option value="PROCESS_PAYROLL">Process payroll</option><option value="INITIATE_PAYMENT">Initiate payment</option></select>
            <input className="input" required minLength={15} value={exceptionReason} onChange={(e) => setExceptionReason(e.target.value)} placeholder="Explain why Payroll Manager is unavailable" />
            <button className="btn-secondary" disabled={exceptionBusy || exceptionReason.trim().length < 15}>{exceptionBusy ? 'Sending…' : 'Request HR approval'}</button>
          </form>}
          {hasRole('HR') && <div className="space-y-2">{exceptionRequests.filter((x) => x.status === 'PENDING').map((x) => <div key={x.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm"><div><strong>{x.action.replaceAll('_', ' ')}</strong> · {x.year}-{String(x.month).padStart(2, '0')}<p className="text-xs text-slate-500">Requested by {x.requestedBy?.email}: {x.reason}</p></div><div className="flex gap-2"><button className="btn-primary text-xs" onClick={() => reviewExceptionAuthorization(x.id, true)}>Approve</button><button className="btn-secondary text-xs" onClick={() => reviewExceptionAuthorization(x.id, false)}>Reject</button></div></div>)}{!exceptionRequests.some((x) => x.status === 'PENDING') && <p className="text-xs text-slate-500">No pending emergency authorization requests.</p>}</div>}
          {hasRole('ADMIN') && <div className="space-y-1">{exceptionRequests.slice(0, 5).map((x) => <p key={x.id} className="text-xs text-slate-500">{x.action.replaceAll('_', ' ')} · {x.year}-{String(x.month).padStart(2, '0')} · {x.status}{x.approvedBy?.email ? ` by ${x.approvedBy.email}` : ''}</p>)}</div>}
        </section>
      )}

      {preflight && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"><div className="max-h-[85vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-2xl bg-white p-6 shadow-xl"><div className="flex items-start justify-between gap-3"><div><h2 className="text-lg font-semibold">Payroll configuration preflight</h2><p className="text-sm text-slate-500">Period {year}-{String(month).padStart(2, '0')}. No payroll run has been created yet.</p></div><button className="btn-secondary" onClick={() => setPreflight(null)}>Close</button></div><div className="grid gap-3 sm:grid-cols-2"><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Active employee records</p><p className="text-lg font-semibold">{preflight.summary?.activeEmployees ?? '—'}</p><p className="text-xs text-slate-500">Payroll eligible: {preflight.summary?.payrollEligibleEmployees ?? '—'} · Inactive accounts blocked: {preflight.summary?.blockedInactiveAccounts ?? 0}</p></div><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Salary structures available</p><p className="text-lg font-semibold">{preflight.summary?.employeesWithSalary ?? '—'}</p></div><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Income tax</p><p className="text-sm font-medium">{preflight.summary?.incomeTaxEnabled ? 'Enabled · verified schedule required' : 'Disabled'}</p></div><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Statutory schemes</p><p className="text-sm font-medium">{(preflight.summary?.statutorySchemesEnabled || []).join(', ') || 'None enabled'}</p></div><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Other employee deductions</p><p className="text-sm font-medium">{preflight.summary?.otherDeductionsEnabled ? 'Enabled · approved assignments only' : 'Disabled'}</p></div><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Employer contributions</p><p className="text-sm font-medium">{preflight.summary?.employerContributionsEnabled ? 'Enabled · verified rules only' : 'Disabled'}</p></div></div><div className="space-y-2"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold text-sm">Select employees for regular payroll</h3><div className="flex gap-3 text-xs"><button type="button" className="text-blue-700 underline" onClick={() => setSelectedPayrollEmployeeIds((preflight.summary?.employeeConfigurations || []).filter((item) => item.payrollEligible && item.salaryConfigured).map((item) => item.employeeId))}>Select all eligible</button><button type="button" className="text-blue-700 underline" onClick={() => setSelectedPayrollEmployeeIds([])}>Clear selection</button></div></div><div className="overflow-x-auto rounded-lg border"><table className="w-full min-w-[850px] text-left text-xs"><thead className="bg-slate-50 text-slate-500"><tr><th className="p-2">Select</th><th className="p-2">Employee</th><th className="p-2">Employment</th><th className="p-2">Login account</th><th className="p-2">Salary</th><th className="p-2">SSF / EPF</th><th className="p-2">Other deductions</th></tr></thead><tbody>{(preflight.summary?.employeeConfigurations || []).map((item) => <tr key={item.employeeCode} className="border-t"><td className="p-2"><input type="checkbox" checked={selectedPayrollEmployeeIds.includes(item.employeeId)} disabled={!item.payrollEligible || !item.salaryConfigured} onChange={(event) => setSelectedPayrollEmployeeIds((old) => event.target.checked ? [...old, item.employeeId] : old.filter((id) => id !== item.employeeId))} /></td><td className="p-2"><strong>{item.employeeCode}</strong><div>{item.employeeName}</div></td><td className="p-2">{item.employmentStatus}</td><td className="p-2"><span className={item.accountStatus === 'INACTIVE' ? 'font-semibold text-red-700' : 'text-emerald-700'}>{item.accountStatus === 'NO_LOGIN' ? 'No login' : item.accountStatus}</span>{item.exclusionReason && <div className="mt-1 max-w-56 text-red-700">{item.exclusionReason}</div>}</td><td className="p-2">{item.salaryConfigured ? 'Configured' : 'Missing'}</td><td className="p-2">{item.statutory.length ? item.statutory.join(' · ') : 'No current assignment'}</td><td className="p-2">{item.deductions.length ? item.deductions.join(' · ') : 'None assigned'}</td></tr>)}</tbody></table></div><p className="text-xs text-slate-500">{selectedPayrollEmployeeIds.length} employee(s) selected. Inactive login accounts are excluded from regular payroll; employment and statutory history are not changed.</p></div>{preflight.summary?.employerContributionRules?.length ? <p className="text-xs text-slate-500">Verified employer contributions: {preflight.summary.employerContributionRules.join(', ')}</p> : <p className="text-xs text-slate-500">No verified additional employer-contribution rules apply. SSF/EPF remain shown separately above.</p>}{preflight.errors?.length ? <div className="rounded-lg border border-amber-300 bg-amber-50 p-4"><h3 className="font-semibold text-amber-900">Setup needs attention</h3><ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-amber-900">{preflight.errors.map((error, index) => <li key={`${index}-${error}`}>{error}</li>)}</ul><p className="mt-3 text-xs text-amber-800">Complete and independently verify these items in Payroll Setup. PayrollPro has not created a run for this period.</p></div> : <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900">Required payroll configuration is present and verified for this period. You can proceed with processing.</div>}<div className="flex justify-end gap-2"><button className="btn-secondary" onClick={() => setPreflight(null)}>Cancel</button><button className="btn-primary" disabled={!preflight.ready || processing || selectedPayrollEmployeeIds.length === 0} onClick={confirmProcessPayroll}>{processing ? 'Processing…' : 'Confirm & process payroll'}</button></div></div></div>}

      <div className="flex gap-1 overflow-x-auto border-b border-slate-200">
        {tabs.map((tab) => <button key={tab.id} onClick={() => setActiveTab(tab.id)} className={`whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-medium ${activeTab === tab.id ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>{tab.label}</button>)}
      </div>

      {activeTab === 'overview' && !employeeView && (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div className="card"><p className="text-sm text-slate-500">Gross payroll in loaded periods</p><p className="mt-2 text-xl font-semibold">{money(totals.gross)}</p></div>
          <div className="card"><p className="text-sm text-slate-500">Net payroll in loaded periods</p><p className="mt-2 text-xl font-semibold">{money(totals.net)}</p></div>
          <div className="card"><p className="text-sm text-slate-500">Payments awaiting verification</p><p className="mt-2 text-xl font-semibold">{totals.outstanding}</p></div>
          <div className="card"><p className="text-sm text-slate-500">Payment disputes</p><p className="mt-2 text-xl font-semibold">{totals.disputed}</p></div>
          <div className="card sm:col-span-2 xl:col-span-4"><h2 className="font-semibold">Payroll control stages</h2><p className="mt-2 text-sm text-slate-600">Payroll calculated → HR evidence review → Admin approval → Payroll Manager payment initiation → employer evidence verification by Admin or HR → employee receipt evidence and confirmation → fully approved payment → optional reconciliation / period lock.</p><p className="mt-2 text-xs text-amber-700">An approved payroll is not considered paid merely because a payment batch was initiated. Payment records must be verified against evidence first.</p></div>
        </div>
      )}

      {activeTab === 'runs' && !employeeView && (
        <div className="card overflow-hidden p-0">
          <table className="w-full text-left text-sm"><thead className="border-b bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-4 py-3">Period</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Employees</th><th className="px-4 py-3">Actions</th></tr></thead><tbody className="divide-y">
            {loading ? <tr><td colSpan={4} className="px-4 py-12 text-center text-slate-400">Loading…</td></tr> : periods.length === 0 ? <tr><td colSpan={4} className="px-4 py-12 text-center text-slate-400">No payroll periods yet</td></tr> : periods.map((p) => <tr key={p.id}><td className="px-4 py-3 font-medium">{p.year}-{String(p.month).padStart(2, '0')}</td><td className="px-4 py-3"><span className="badge">{payrollStatus[p.status] || p.status}</span>{p.failureReason && <p className="mt-1 max-w-sm text-xs text-rose-700">{uniqueFailureReason(p.failureReason)}</p>}</td><td className="px-4 py-3"><details><summary className="cursor-pointer text-blue-700 underline">{p._count?.records ?? p.records?.length ?? 0} employees</summary><div className="mt-2 min-w-[260px] space-y-2">{(p.records || []).map((record) => { const remaining = remainingToPay(record); const adjustedNet = Number(record.net || 0) + (record.adjustments || []).reduce((sum, item) => sum + Number(item.impactAmount || 0), 0); return <div key={record.id} className="flex items-center justify-between gap-3 border-t pt-2"><div><p className="text-xs font-medium">{record.employee?.firstName} {record.employee?.lastName}</p><p className="text-[11px] text-slate-500">Gross {money(record.gross)} · Adjusted net {money(adjustedNet)} · Remaining {money(remaining)}</p><p className="text-[11px] text-slate-500">Employee deductions: tax {money(record.tax)} · SSF {money(record.employeeSSF)} · PF {money(record.employeePF)} · other {money(Number(record.otherDeductions || 0) + Number(record.unpaidLeaveDeduction || 0))}</p><p className="text-[11px] text-slate-500">Employer contributions: SSF {money(record.employerSSF)} · PF {money(record.employerPF)} · other {money(record.employerOtherContributions)}</p></div>{remaining > 0 && ['ADMIN_APPROVED', 'LOCKED'].includes(p.status) && canInitiatePeriodPayment(p.year, p.month) && <button className="btn-secondary text-xs" onClick={() => { setPartialRecord({ id: record.id, employee: record.employee, period: p, remaining, replacementOptions: payments.filter((payment) => payment.payrollRecordId === record.id && payment.status === 'REVERSED' && !(payment.replacements || []).length) }); setPartialAmount(String(remaining.toFixed(2))); setPartialReplacementId(''); }}>Pay</button>}</div>; })}</div></details></td><td className="px-4 py-3"><div className="flex flex-wrap gap-2">
              {p.status === 'PROCESSING' && hasRole('PAYROLL_MANAGER') && Date.now() - new Date(p.processingStartedAt || p.updatedAt).getTime() >= 15 * 60 * 1000 && <button className="btn-secondary text-xs" onClick={() => { if (window.confirm('Recover this stale payroll run? PayrollPro will first verify that no payroll records, payments or contribution deposits exist.')) action(p.id, 'recover', 'Stale payroll run recovered. You can now retry it.'); }}>Recover stuck run</button>}
              {p.status === 'FAILED' && /statutory|applicability/i.test(p.failureReason || '') && hasPermission('PAYROLL_CONFIG_VIEW') && <button className="btn-secondary text-xs" onClick={() => navigate('/admin/payroll-setup')}>Open statutory assignments</button>}
              {p.status === 'FAILED' && canProcessPeriod(p.year, p.month) && <>
                <button className="btn-primary text-xs" onClick={() => { if (!window.confirm(`Retry payroll for ${p.year}-${String(p.month).padStart(2, '0')}? The system will revalidate all configurations and will not duplicate existing financial records.`)) return; api.post('/payroll/process', { year: p.year, month: p.month }).then(() => { toast.success(`Payroll ${p.year}-${String(p.month).padStart(2, '0')} retry started`); load(); }).catch((err) => toast.error(getError(err))); }}>Retry payroll</button>
                <button className="btn-secondary text-xs" onClick={() => { if (!window.confirm(`Reprocess ${p.year}-${String(p.month).padStart(2, '0')} from the beginning using the corrected configuration? This is allowed only while no financial records exist.`)) return; api.post(`/payroll/${p.id}/reprocess`).then(() => { toast.success(`Payroll ${p.year}-${String(p.month).padStart(2, '0')} reprocessing started`); load(); }).catch((err) => toast.error(getError(err))); }}>Reprocess payroll</button>
                {hasRole('PAYROLL_MANAGER') && <button className="btn-secondary text-xs" onClick={() => { if (window.confirm('Cancel this failed run? This returns it to Draft and keeps the period available for later processing.')) action(p.id, 'cancel', 'Failed payroll run cancelled'); }}>Cancel failed run</button>}
                {hasRole('PAYROLL_MANAGER') && <button className="btn-danger text-xs" onClick={() => { if (!window.confirm(`Permanently delete the empty failed payroll run ${p.year}-${String(p.month).padStart(2, '0')}? Financial records, payments and contribution deposits are protected; deletion is audited.`)) return; api.post(`/payroll/${p.id}/delete`, { reason: 'User requested deletion of empty failed payroll run' }).then(() => { toast.success('Failed payroll run deleted'); load(); }).catch((err) => toast.error(getError(err))); }}>Delete run</button>}
              </>}
              {p.status === 'DRAFT' && canProcessPeriod(p.year, p.month) && <>
                <button className="btn-primary text-xs" onClick={() => { setYear(p.year); setMonth(p.month); if (!window.confirm(`Process Draft payroll ${p.year}-${String(p.month).padStart(2, '0')} now?`)) return; api.post('/payroll/process', { year: p.year, month: p.month }).then(() => { toast.success(`Payroll ${p.year}-${String(p.month).padStart(2, '0')} processing started`); load(); }).catch((err) => toast.error(getError(err))); }}>Process run</button>
                {hasRole('PAYROLL_MANAGER') && <button className="btn-danger text-xs" onClick={() => { if (!window.confirm(`Delete empty Draft payroll ${p.year}-${String(p.month).padStart(2, '0')}? This action is audited.`)) return; api.post(`/payroll/${p.id}/delete`, { reason: 'User requested deletion of empty draft payroll run' }).then(() => { toast.success('Draft payroll run deleted'); load(); }).catch((err) => toast.error(getError(err))); }}>Delete run</button>}
              </>}
              {p.status === 'PROCESSED' && hasRole('HR') && <button className="btn-secondary text-xs" onClick={() => { const reviewNote = window.prompt('Record the HR evidence review: what was checked and why payroll is ready for Admin approval? (minimum 10 characters)'); if (reviewNote && reviewNote.trim().length >= 10) action(p.id, 'hr-approve', 'HR evidence review saved and forwarded to Admin', { reviewNote: reviewNote.trim() }); }}>HR evidence review</button>}
              {p.status === 'HR_APPROVED' && hasRole('ADMIN') && <><p className="text-xs text-slate-500">HR review: {p.hrReviewNote || 'Recorded'}</p><button className="btn-secondary text-xs" onClick={() => action(p.id, 'admin-approve', 'Admin approved')}>Admin Approve</button></>}
              {p.status === 'ADMIN_APPROVED' && canInitiatePeriodPayment(p.year, p.month) && (p.records || []).some((record) => remainingToPay(record) > 0) && <button className="btn-primary text-xs" onClick={() => { setPayPeriod(p); setSelectedPaymentEmployeeIds((p.records || []).filter((record) => remainingToPay(record) > 0).map((record) => record.employeeId)); }}>Initiate payments</button>}
              {p.status === 'LOCKED' && <span className="text-xs text-slate-500">Locked · read only</span>}
              {p.status === 'PAID' && hasPermission('PAYROLL_LOCK') && <button className="btn-secondary text-xs" onClick={() => action(p.id, 'lock', 'Payroll period locked')}>Lock period</button>}
            </div></td></tr>)}
          </tbody></table>
        </div>
      )}

      {activeTab === 'compensation' && employeeView && (
        <div className="space-y-4">
          {!mySalary ? <div className="card text-sm text-slate-500">Your current salary structure is not available yet. Contact HR to confirm your employee profile and salary setup.</div> : <>
            <div className="card"><div className="flex flex-wrap items-start justify-between gap-2"><div><h2 className="font-semibold">Current salary structure</h2><p className="text-xs text-slate-500">Read-only · Effective {mySalary.effectiveFrom ? new Date(mySalary.effectiveFrom).toLocaleDateString() : '—'} · {mySalary.basicSalaryBasis === 'ANNUAL' || mySalary.allowancesSalaryBasis === 'ANNUAL' ? 'Monthly equivalent using each component basis' : 'Monthly salary'}</p></div><span className="badge">Active</span></div><div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[['Basic salary', monthlySalary.basicSalary], ['Housing allowance', monthlySalary.housingAllowance], ['Transport allowance', monthlySalary.transportAllowance], ['Other allowance', monthlySalary.otherAllowance], ['Total monthly fixed earnings', monthlySalary.basicSalary + monthlySalary.housingAllowance + monthlySalary.transportAllowance + monthlySalary.otherAllowance], ['Overtime rate / hour', monthlySalary.overtimeRate]].map(([label, value]) => <div key={label} className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">{label}</p><p className="mt-1 font-semibold">{money(value)}</p></div>)}</div></div>
            <p className="text-xs text-slate-500">This view shows your current approved salary structure. Salary changes require the company's approval workflow and are not editable here.</p>
          </>}
          <section className="card space-y-3"><div><h2 className="font-semibold">Your statutory contribution history</h2><p className="text-xs text-slate-500">Employee deductions and employer contributions are shown separately. Deposited status reflects recorded remittance evidence.</p></div><div className="overflow-x-auto"><table className="w-full min-w-[650px] text-left text-sm"><thead className="border-b text-xs text-slate-500"><tr><th className="py-2">Period / Scheme</th><th>Employee contribution</th><th>Employer contribution</th><th>Status / Deposited</th></tr></thead><tbody>{myContributions.map((row) => { const deposited = (row.deposits || []).filter((d) => d.status === 'DEPOSITED').reduce((sum, d) => sum + Number(d.amount), 0); return <tr key={row.id} className="border-b"><td className="py-2">{row.payrollRecord?.period?.year}-{String(row.payrollRecord?.period?.month || '').padStart(2,'0')} · {row.label}</td><td>{money(row.employeeAmount)}</td><td>{money(row.employerAmount)}</td><td>{row.status} · {money(deposited)} deposited</td></tr>; })}{!myContributions.length && <tr><td colSpan={4} className="py-5 text-center text-slate-400">No contribution records have been recorded yet.</td></tr>}</tbody></table></div></section>
          <section className="card space-y-3">
            <div><h2 className="font-semibold">Download salary & contribution history</h2><p className="text-xs text-slate-500">Custom date range · recorded entries only. Unrecorded amounts are not shown as zero.</p></div>
            <div className="grid gap-3 sm:grid-cols-2"><div><label className="label">From</label><input type="date" className="input" value={statementFrom} onChange={(e) => setStatementFrom(e.target.value)} /></div><div><label className="label">To</label><input type="date" className="input" value={statementTo} onChange={(e) => setStatementTo(e.target.value)} /></div></div>
            <div><p className="label mb-2">Include sections</p><div className="grid gap-2 sm:grid-cols-3">{[['salary','Salary'],['tax','Income tax'],['ssf','SSF'],['pf','PF / EPF'],['other','Other additions & deductions'],['payments','Payments']].map(([key,label]) => <label key={key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={statementSections.includes(key)} onChange={(e) => setStatementSections((old) => e.target.checked ? [...old,key] : old.filter((x) => x !== key))} />{label}</label>)}</div></div>
            <div className="flex flex-wrap items-center justify-between gap-3"><span className="text-xs text-slate-500">Display mode: Recorded only</span><button className="btn-primary" disabled={statementBusy} onClick={downloadStatement}>{statementBusy ? 'Preparing PDF…' : 'Download PDF statement'}</button></div>
          </section>
        </div>
      )}

      {activeTab === 'payslips' && <PayslipsPage />}

      {activeTab === 'payments' && (
        <div className="space-y-4">
          {!employeeView && <div className="space-y-3"><div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-semibold">Payment ledger</h2><p className="text-sm text-slate-500">Employee count is distinct; payment-record count includes reversals and replacement history.</p></div><button className="btn-secondary text-sm" onClick={load}>Refresh records</button></div><div className="grid gap-3 sm:grid-cols-2"><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Distinct employees</p><p className="text-xl font-semibold">{new Set(payments.map((p) => p.payrollRecord?.employeeId).filter(Boolean)).size}</p></div><div className="rounded-lg border p-3"><p className="text-xs text-slate-500">Payment records (including history)</p><p className="text-xl font-semibold">{payments.length}</p></div></div><div className="flex flex-wrap gap-2"><input className="input min-w-[220px] flex-1" value={paymentSearch} onChange={(e) => setPaymentSearch(e.target.value)} placeholder="Search employee, code or reference"/><select className="input sm:max-w-xs" value={paymentStatusFilter} onChange={(e) => setPaymentStatusFilter(e.target.value)}><option value="ALL">All payments</option>{[['PROCESSING','Awaiting evidence'],['EVIDENCE_SUBMITTED','Evidence submitted'],['VERIFIED','Admin / HR verified'],['EMPLOYEE_CONFIRMED','Fully approved'],['DISPUTED','Disputed'],['REVERSED','Reversed'],['RECONCILED','Reconciled'],['FAILED','Failed']].map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select></div></div>}
          <div className="space-y-3">{loading ? <div className="card p-8 text-center text-slate-400">Loading payment records…</div> : payments.length === 0 ? <div className="card p-8 text-center text-slate-400">No payment records have been initiated yet.</div> : filteredPayments.length === 0 ? <div className="card p-8 text-center text-slate-400">No payment records match the selected search and status.</div> : paymentGroups.map((group) => <details key={group.key} className="card overflow-hidden p-0" open><summary className="flex cursor-pointer list-none items-center justify-between gap-3 bg-slate-50 px-4 py-3"><div><p className="font-semibold">Payroll {group.key}</p><p className="text-xs text-slate-500">{group.rows.length} employee payment record(s)</p></div><div className="text-xs text-slate-500">{group.rows.filter((p) => ['PROCESSING','EVIDENCE_SUBMITTED'].includes(p.status)).length} awaiting verification · {group.rows.filter((p) => p.status === 'DISPUTED').length} disputed</div></summary><div className="overflow-x-auto"><table className="w-full min-w-[900px] text-left text-sm"><thead className="border-b bg-white text-xs uppercase text-slate-500"><tr><th className="px-4 py-3">Employee</th><th className="px-4 py-3">Amount</th><th className="px-4 py-3">Method / Reference</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Evidence</th><th className="px-4 py-3">Actions</th></tr></thead><tbody className="divide-y">{group.rows.map((p) => {
          const canVerify = ['ADMIN', 'HR'].some((role) => hasRole(role)) && p.initiatedById !== user?.id && ['PROCESSING','EVIDENCE_SUBMITTED'].includes(p.status) && ((p.evidence || []).some((e) => e.evidenceType === 'EMPLOYER' && e.isCurrent) || (p.batch?.evidence || []).some((e) => e.isCurrent) || (p.method === 'CASH' && Boolean(p.cashDisbursement)));
          const canUpload = !employeeView && ['PAYROLL_MANAGER', 'ADMIN'].some((role) => hasRole(role)) && p.initiatedById === user?.id && ['PROCESSING','EVIDENCE_SUBMITTED','VERIFIED'].includes(p.status);
          const canUploadReceipt = employeeView && p.status === 'VERIFIED';
          const hasCurrentReceipt = (p.evidence || []).some((e) => e.evidenceType === 'EMPLOYEE_RECEIPT' && e.isCurrent && e.uploadedById === user?.id);
          const reserved = (p.payrollRecord?.payments || []).filter((x) => !['FAILED','REVERSED'].includes(x.status)).reduce((sum, x) => sum + Number(x.amount), 0);
          const remaining = Math.max(0, Number(p.payrollRecord?.net || 0) - reserved);
          return <tr key={p.id} className="align-top"><td className="px-4 py-3"><div className="font-medium">{p.payrollRecord?.employee ? `${p.payrollRecord.employee.firstName} ${p.payrollRecord.employee.lastName}` : 'My salary'}</div><div className="text-xs text-slate-500">{p.payrollRecord?.employee?.employeeCode || ''}</div><div className="mt-1 text-[11px] text-slate-400">Initiated by {p.initiatedBy?.email || '—'}</div></td><td className="px-4 py-3 font-semibold">{money(p.amount)}<div className="mt-1 text-[11px] font-normal text-slate-500">Remaining to initiate: {money(remaining)}</div></td><td className="px-4 py-3"><div>{p.method.replaceAll('_', ' ')}</div><div className="text-xs text-slate-500">{p.transactionRef || 'No transaction reference'}</div>{p.batch?.reference && <div className="text-[11px] text-slate-400">Batch: {p.batch.reference}</div>}</td><td className="px-4 py-3"><span className={`badge ${p.status === 'DISPUTED' ? 'bg-rose-100 text-rose-700' : ['VERIFIED','EMPLOYEE_CONFIRMED','RECONCILED'].includes(p.status) ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}`}>{paymentStatus[p.status] || p.status}</span><div className="mt-1 text-xs text-slate-500">{p.verifiedBy?.role ? `${p.verifiedBy.role === 'ADMIN' ? 'Admin' : 'HR'} verified` : 'Not independently verified'}{p.replacementOf && <div className="text-[11px] text-amber-700">Replacement for payment #{p.replacementOf.id}</div>}{p.replacements?.length > 0 && <div className="text-[11px] text-slate-500">Replacement payment(s): {p.replacements.map((r) => `#${r.id}`).join(', ')}</div>}</div>{['PROCESSING','EVIDENCE_SUBMITTED'].includes(p.status) && <div className="mt-1 text-[11px] text-amber-700">Initiated; not yet verified or confirmed by employee.</div>}</td><td className="px-4 py-3"><div className="space-y-1">{(p.evidence || []).map((e) => <button key={e.id} type="button" className="block text-left text-xs text-blue-700 underline" onClick={() => downloadEvidence(p.id, e)}>{e.evidenceType === 'EMPLOYEE_RECEIPT' ? 'Employee receipt' : e.evidenceType === 'RECONCILIATION' ? 'Reconciliation' : 'Employer payment'} · {e.fileName}{e.isCurrent === false ? ' (previous version)' : ''}</button>)}{(p.batch?.evidence || []).map((e) => <button key={`batch-${e.id}`} type="button" className="block text-left text-xs text-indigo-700 underline" onClick={() => downloadBatchEvidence(p.batch.id, e)}>Shared batch evidence · {e.fileName}</button>)}{canUpload && <label className="block cursor-pointer text-xs text-blue-700">+ Upload / replace employer evidence<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { uploadEvidence(p.id, e.target.files?.[0], 'EMPLOYER'); e.target.value = ''; }} /></label>}{!employeeView && hasPermission('PAYMENT_RECONCILE') && ['EMPLOYEE_CONFIRMED','RECONCILED'].includes(p.status) && <label className="block cursor-pointer text-xs text-blue-700">+ Upload reconciliation document<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { uploadEvidence(p.id, e.target.files?.[0], 'RECONCILIATION'); e.target.value = ''; }} /></label>}{canUploadReceipt && <label className="block cursor-pointer text-xs text-blue-700">+ Upload / replace my receipt evidence<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { uploadEvidence(p.id, e.target.files?.[0], 'EMPLOYEE_RECEIPT'); e.target.value = ''; }} /></label>}</div></td><td className="px-4 py-3"><div className="flex flex-wrap gap-1">{employeeView && p.status === 'VERIFIED' && p.method === 'CASH' && <button className="btn-secondary text-xs" onClick={() => acknowledgeCashPayment(p)}>Acknowledge cash received</button>}{employeeView && p.status === 'VERIFIED' && <><button className="btn-secondary text-xs" disabled={!hasCurrentReceipt} title={!hasCurrentReceipt ? 'Upload your receipt evidence first' : 'Confirm receipt'} onClick={() => confirmPayment(p.id)}>Confirm receipt</button><button className="btn-secondary text-xs" onClick={() => openPaymentAction('DISPUTE', p)}>Not received</button></>}{!employeeView && canUpload && p.method === 'CASH' && !p.cashDisbursement && ['PROCESSING','EVIDENCE_SUBMITTED'].includes(p.status) && <button className="btn-secondary text-xs" onClick={() => recordCashDisbursement(p)}>Record cash handover</button>}{!employeeView && canUpload && p.batchId && <label className="btn-secondary cursor-pointer text-xs">+ Batch evidence<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { uploadBatchEvidence(p.batchId, e.target.files?.[0]); e.target.value = ''; }} /></label>}{!employeeView && (hasRole('ADMIN') || (hasRole('PAYROLL_MANAGER') && p.initiatedById === user?.id)) && !['EMPLOYEE_CONFIRMED','RECONCILED','FAILED','REVERSED'].includes(p.status) && <button className="btn-secondary text-xs" onClick={() => editPaymentReference(p)}>Edit reference</button>}{!employeeView && canVerify && ['PROCESSING','EVIDENCE_SUBMITTED'].includes(p.status) && <button className="btn-secondary text-xs" onClick={() => openPaymentAction('VERIFY', p)}>Verify</button>}{!employeeView && hasPermission('PAYMENT_RECONCILE') && p.status === 'EMPLOYEE_CONFIRMED' && <button className="btn-secondary text-xs" onClick={() => openPaymentAction('RECONCILE', p)}>Reconcile</button>}{!employeeView && hasPermission('PAYMENT_VERIFY') && p.status === 'DISPUTED' && <button className="btn-secondary text-xs" onClick={() => openPaymentAction('RESOLVE', p)}>Resolve dispute</button>}{!employeeView && hasRole('ADMIN') && ['VERIFIED','EMPLOYEE_CONFIRMED','RECONCILED','DISPUTED'].includes(p.status) && <button className="btn-secondary text-xs text-rose-700" onClick={() => openPaymentAction('REVERSE', p)}>Reverse payment</button>}</div><details className="mt-2"><summary className="cursor-pointer text-xs text-slate-500">Activity history</summary><div className="mt-2 space-y-1">{(p.events || []).map((event) => <p key={event.id} className="text-[11px] text-slate-500">{new Date(event.createdAt).toLocaleString()} · {event.action.replaceAll('_', ' ')} · {event.actor?.email || 'System'}</p>)}</div></details></td></tr>;
        })}</tbody></table></div></details>)}</div>
          <p className="text-xs text-slate-500">Employee silence is not treated as confirmation. A payment dispute remains visible for investigation; the original payment history is retained.</p>
        </div>
      )}

      {payPeriod && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4"><form onSubmit={initiateBatch} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-xl"><div><h2 className="text-lg font-semibold">Initiate payment batch</h2><p className="text-sm text-slate-500">Payroll {payPeriod.year}-{String(payPeriod.month).padStart(2, '0')}. This creates individual employee payment records; it does not mark the payroll paid.</p></div><div className="space-y-2"><div className="flex items-center justify-between gap-2"><label className="label">Employees to pay</label><button type="button" className="text-xs text-blue-700 underline" onClick={() => setSelectedPaymentEmployeeIds((payPeriod.records || []).filter((record) => remainingToPay(record) > 0).map((record) => record.employeeId))}>Select all outstanding</button></div><div className="max-h-48 space-y-2 overflow-y-auto rounded-lg border p-3">{(payPeriod.records || []).filter((record) => remainingToPay(record) > 0).map((record) => <label key={record.employeeId} className="flex items-center justify-between gap-3 text-sm"><span className="flex items-center gap-2"><input type="checkbox" checked={selectedPaymentEmployeeIds.includes(record.employeeId)} onChange={(e) => setSelectedPaymentEmployeeIds((old) => e.target.checked ? [...old, record.employeeId] : old.filter((id) => id !== record.employeeId))} /><span>{record.employee?.firstName} {record.employee?.lastName} <span className="text-xs text-slate-500">({record.employee?.employeeCode})</span></span></span><strong className="text-xs">{money(remainingToPay(record))}</strong></label>)}</div><p className="text-xs text-slate-500">{selectedPaymentEmployeeIds.length} employee(s) selected. Unselected employees remain unpaid and can be included in a later batch.</p></div><div><label className="label">Payment method</label><select className="input" value={method} onChange={(e) => setMethod(e.target.value)}><option value="BANK_TRANSFER">Bank transfer</option><option value="CASH">Cash</option><option value="CHEQUE">Cheque</option><option value="OTHER">Other</option></select></div><div><label className="label">Batch / transaction reference</label><input className="input" value={batchRef} onChange={(e) => setBatchRef(e.target.value)} placeholder="Bank batch ID or voucher number" /></div><div><label className="label">Notes</label><textarea className="input" rows={2} value={batchNotes} onChange={(e) => setBatchNotes(e.target.value)} /></div><div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => { setPayPeriod(null); setSelectedPaymentEmployeeIds([]); }}>Cancel</button><button className="btn-primary" disabled={submitting || selectedPaymentEmployeeIds.length === 0}>{submitting ? 'Initiating…' : 'Create payment records'}</button></div></form></div>}
      {actionDialog && <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/50 p-4"><form onSubmit={submitPaymentAction} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-xl"><div><h2 className="text-lg font-semibold">{actionTitle}</h2><p className="text-sm text-slate-500">{actionDialog.payment.payrollRecord?.employee?.firstName} {actionDialog.payment.payrollRecord?.employee?.lastName} · {actionDialog.payment.payrollRecord?.period?.year}-{String(actionDialog.payment.payrollRecord?.period?.month || '').padStart(2,'0')} · {money(actionDialog.payment.amount)}</p></div>{actionDialog.type === 'VERIFY' && <><div className="space-y-2 rounded-lg border p-3"><p className="text-sm font-medium">Confirm each independent evidence check</p>{[['AMOUNT_MATCHES','Payment amount matches the approved payroll amount'],['EMPLOYEE_DETAILS_MATCH','Employee and beneficiary details match'],['BANK_EVIDENCE_REVIEWED','Bank / payment evidence reviewed'],['PAYMENT_PROCESSED','Payment was successfully processed']].map(([value,label]) => <label key={value} className="flex items-start gap-2 text-sm"><input type="checkbox" checked={actionForm.checks.includes(value)} onChange={(e) => setActionForm((current) => ({ ...current, checks: e.target.checked ? [...current.checks, value] : current.checks.filter((item) => item !== value) }))} />{label}</label>)}</div><div><label className="label">Verification note / discrepancy details</label><textarea className="input" rows={3} value={actionForm.note} onChange={(e) => setActionForm({ ...actionForm, note: e.target.value })} placeholder="Additional evidence review notes" /></div></>}{actionDialog.type === 'DISPUTE' && <div><label className="label">Why have you not received this payment? (minimum 8 characters)</label><textarea className="input" rows={3} required minLength={8} value={actionForm.reason} onChange={(e) => setActionForm({ ...actionForm, reason: e.target.value })} /></div>}{actionDialog.type === 'RECONCILE' && <div><label className="label">Settlement / reconciliation reference</label><input className="input" required value={actionForm.reference} onChange={(e) => setActionForm({ ...actionForm, reference: e.target.value })} /></div>}{actionDialog.type === 'REVERSE' && <><div><label className="label">Reason for reversal (minimum 10 characters)</label><textarea className="input" rows={3} required minLength={10} value={actionForm.reason} onChange={(e) => setActionForm({ ...actionForm, reason: e.target.value })} /></div>{actionDialog.payment.status === 'RECONCILED' && <div><label className="label">Bank reversal reference</label><input className="input" required value={actionForm.reference} onChange={(e) => setActionForm({ ...actionForm, reference: e.target.value })} /></div>}</>}{actionDialog.type === 'RESOLVE' && <><div><label className="label">Outcome</label><select className="input" value={actionForm.outcome} onChange={(e) => setActionForm({ ...actionForm, outcome: e.target.value })}><option value="PAYMENT_CONFIRMED">Payment confirmed</option><option value="PAYMENT_FAILED">Payment failed</option><option value="REPLACEMENT_REQUIRED">Replacement required</option></select></div><div><label className="label">Investigation notes (minimum 8 characters)</label><textarea className="input" rows={3} required minLength={8} value={actionForm.reason} onChange={(e) => setActionForm({ ...actionForm, reason: e.target.value })} /></div></>}<div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => setActionDialog(null)}>Cancel</button><button className="btn-primary">Confirm</button></div></form></div>}
      {partialRecord && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4"><form onSubmit={initiatePartial} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-xl"><div><h2 className="text-lg font-semibold">Add employee payment</h2><p className="text-sm text-slate-500">{partialRecord.employee?.firstName} {partialRecord.employee?.lastName} · {partialRecord.period?.year}-{String(partialRecord.period?.month).padStart(2, '0')} · Remaining {money(partialRecord.remaining)}</p></div><div><label className="label">Amount (NPR)</label><input type="number" min="0.01" max={partialRecord.remaining} step="0.01" required className="input" value={partialAmount} onChange={(e) => setPartialAmount(e.target.value)} /></div>{partialRecord.replacementOptions?.length > 0 && <div><label className="label">Replacement for reversed payment (optional)</label><select className="input" value={partialReplacementId} onChange={(e) => setPartialReplacementId(e.target.value)}><option value="">Not a replacement / select later</option>{partialRecord.replacementOptions.map((payment) => <option key={payment.id} value={payment.id}>Payment #{payment.id} · {money(payment.amount)} · {payment.transactionRef || 'No reference'}</option>)}</select><p className="text-xs text-slate-500">The replacement remains a new payment record linked to the reversed original.</p></div>}<div><label className="label">Payment method</label><select className="input" value={partialMethod} onChange={(e) => setPartialMethod(e.target.value)}><option value="BANK_TRANSFER">Bank transfer</option><option value="CASH">Cash</option><option value="CHEQUE">Cheque</option><option value="OTHER">Other</option></select></div><div><label className="label">Transaction / voucher reference</label><input className="input" value={partialRef} onChange={(e) => setPartialRef(e.target.value)} /></div><div><label className="label">Notes</label><textarea className="input" rows={2} value={partialNotes} onChange={(e) => setPartialNotes(e.target.value)} /></div><div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={() => setPartialRecord(null)}>Cancel</button><button className="btn-primary" disabled={submitting}>{submitting ? 'Saving…' : 'Record payment'}</button></div></form></div>}

    </div>
  );
}
