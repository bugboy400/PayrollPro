/**
 * Regular payroll eligibility is intentionally separate from employment and
 * login state. Active employees with an explicitly inactive linked account are
 * held for HR review; historical/final-settlement workflows remain separate.
 */
export function partitionRegularPayrollEmployees(employees = []) {
  const eligible = [];
  const blocked = [];
  for (const employee of employees) {
    if (employee?.status !== "ACTIVE") continue;
    if (employee.user && employee.user.isActive === false) blocked.push(employee);
    else eligible.push(employee);
  }
  return { eligible, blocked };
}

export function validatePayrollEmployeeSelection(selectedIds, eligibleIds) {
  if (!Array.isArray(selectedIds)) return { valid: false, reason: "Select at least one payroll-eligible employee." };
  const normalized = [...new Set(selectedIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!normalized.length) return { valid: false, reason: "Select at least one payroll-eligible employee." };
  const allowed = new Set(eligibleIds.map(Number));
  if (normalized.some((id) => !allowed.has(id))) return { valid: false, reason: "One or more selected employees are not eligible for regular payroll. Refresh the preflight and review their employment and login-account status." };
  return { valid: true, employeeIds: normalized };
}

/** Return only selected employees without an existing record in this payroll period. */
export function selectUnprocessedPayrollEmployees(selectedIds = [], existingIds = []) {
  const alreadyProcessed = new Set(existingIds.map(Number));
  return selectedIds.map(Number).filter((id) => !alreadyProcessed.has(id));
}
