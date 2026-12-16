const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
export function calculateAssignedDeductions(assignments = [], { basic = 0, gross = 0, year, month, enabled = true } = {}) {
  if (!enabled) return [];
  const periodStart = new Date(Number(year), Number(month) - 1, 1);
  const periodEnd = new Date(Number(year), Number(month), 0, 23, 59, 59, 999);
  return assignments.filter((assignment) => {
    const rule = assignment.rule || {};
    // Legacy loan/advance assignments are retained for audit, but this release
    // does not apply them because PayrollPro has no Loan Management workflow.
    if (['LOAN_AGREEMENT', 'ADVANCE_AGREEMENT'].includes(String(assignment.authorizationBasis || '').toUpperCase())) return false;
    const from = new Date(assignment.effectiveFrom);
    const to = assignment.effectiveTo ? new Date(assignment.effectiveTo) : null;
    const ruleFrom = new Date(rule.effectiveFrom);
    const ruleTo = rule.effectiveTo ? new Date(rule.effectiveTo) : null;
    if (assignment.status !== 'ACTIVE' || assignment.reviewStatus !== 'APPROVED' || !rule.isActive || rule.reviewStatus !== 'APPROVED') return false;
    if (!assignment.authorizationBasis || !assignment.authorizationReference || !assignment.authorizedAt) return false;
    if (from > periodEnd || (to && to < periodStart) || ruleFrom > periodEnd || (ruleTo && ruleTo < periodStart)) return false;
    if ((rule.frequency || 'RECURRING') === 'ONE_TIME' && (from.getFullYear() !== Number(year) || from.getMonth() + 1 !== Number(month))) return false;
    return true;
  }).map((assignment) => {
    const rule = assignment.rule;
    const calculationType = rule.calculationType || 'FIXED';
    const baseType = rule.baseType || 'BASIC';
    const base = baseType === 'GROSS' ? Number(gross) : Number(basic);
    const rate = Number(assignment.rateOverride ?? rule.rate ?? 0);
    const configuredAmount = Number(assignment.amountOverride ?? rule.amount ?? 0);
    const calculatedAmount = money(calculationType === 'PERCENTAGE' ? base * rate / 100 : configuredAmount);
    const recoveryBalance = assignment.recoveryBalance == null ? null : Math.max(0, Number(assignment.recoveryBalance) - Number(assignment.recoveredAmount || 0));
    const amount = recoveryBalance == null ? calculatedAmount : money(Math.min(calculatedAmount, recoveryBalance));
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`Invalid deduction amount for ${rule.code || rule.name}`);
    return { ruleId: rule.id, assignmentId: assignment.id, name: rule.name, amount, calculationSnapshot: { code: rule.code, calculationType, baseType, base, rate: calculationType === 'PERCENTAGE' ? rate : null, configuredAmount: calculationType === 'FIXED' ? configuredAmount : null, frequency: rule.frequency, effectiveFrom: assignment.effectiveFrom, effectiveTo: assignment.effectiveTo, authorizationBasis: assignment.authorizationBasis, authorizationReference: assignment.authorizationReference, authorizedAt: assignment.authorizedAt, supportingDocumentRef: assignment.supportingDocumentRef || null, recoveryBalanceBefore: recoveryBalance } };
  }).filter((line) => line.amount > 0);
}

export function applyPayrollDeductionLines(calc, assignments = [], recoveries = [], { year, month, enabled = true } = {}) {
  const assigned = calculateAssignedDeductions(assignments, { basic: calc.basic, gross: calc.gross, year, month, enabled });
  const assignedTotal = assigned.reduce((sum, line) => sum + Number(line.amount), 0);
  let remainingNet = money(Number(calc.net) - assignedTotal);
  if (remainingNet < 0) throw new Error('Configured employee deductions exceed the employee net pay');
  const recoveryLines = [];
  if (enabled) for (const recovery of recoveries) {
    const available = Math.max(0, money(Number(recovery.balance || 0)));
    if (!available || remainingNet <= 0) continue;
    const amount = Math.min(available, remainingNet);
    recoveryLines.push({ ruleId: null, assignmentId: null, recoveryAdjustmentId: recovery.id, name: `Recovery #${recovery.id}`, amount, calculationSnapshot: { type: 'RECOVERY', sourceAdjustmentId: recovery.id, requestedAmount: Number(recovery.amount), outstandingBeforePayroll: available, payrollPeriod: `${year}-${String(month).padStart(2, '0')}` } });
    remainingNet = money(remainingNet - amount);
  }
  const recoveryTotal = recoveryLines.reduce((sum, line) => sum + Number(line.amount), 0);
  calc.otherDeductions = money(Number(calc.otherDeductions || 0) + assignedTotal + recoveryTotal);
  calc.net = remainingNet;
  calc.assignedDeductions = [...assigned, ...recoveryLines];
  return calc.assignedDeductions;
}

export function adjustmentImpact(adjustment, original = null) {
  const amount = Number(adjustment.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Adjustment amount must be positive');
  if (adjustment.type === 'SUPPLEMENTAL') return money(amount);
  if (adjustment.type === 'DEDUCTION') return money(-amount);
  if (adjustment.type === 'RECOVERY') return 0;
  if (adjustment.type === 'REVERSAL') {
    if (!original || original.status !== 'APPROVED' || original.type === 'REVERSAL') throw new Error('A reversal must reference an approved non-reversal adjustment');
    const originalImpact = adjustmentImpact(original);
    if (Math.abs(amount - Number(original.amount)) > 0.001) throw new Error('A reversal must exactly match the original adjustment amount');
    return money(-originalImpact);
  }
  throw new Error('Unsupported adjustment type');
}
