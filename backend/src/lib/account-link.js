/** Link a login to an Employee row without changing its authorization role. */
export function employeeLinkUpdateData(employeeId) {
  return { employeeId: Number(employeeId) };
}

export function canAttachUserToEmployee({ currentEmployeeId, targetEmployeeId }) {
  return currentEmployeeId == null || Number(currentEmployeeId) === Number(targetEmployeeId);
}
