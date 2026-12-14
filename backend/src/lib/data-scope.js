export function buildPayrollRecordWhere({ role, employeeId }) {
  // The API route has already required a payroll permission. Only employee
  // accounts are intrinsically restricted to their own payroll records.
  if (role !== "EMPLOYEE") return {};
  return { employeeId: Number.isInteger(employeeId) ? employeeId : -1 };
}

export function buildReportWhere({
  role,
  userId,
  canViewAllReports = false,
  hasAssignedAccess = false,
  query = "",
}) {
  const accessWhere = role === "EMPLOYEE" && !canViewAllReports
    ? (hasAssignedAccess
        ? { OR: [{ reporterId: userId }, { assignedToId: userId }] }
        : { reporterId: userId })
    : undefined;
  const q = String(query || "").trim();
  const searchWhere = q
    ? {
        OR: [
          { reportCode: { contains: q, mode: "insensitive" } },
          { subject: { contains: q, mode: "insensitive" } },
          { category: { contains: q, mode: "insensitive" } },
        ],
      }
    : undefined;
  const visibilityWhere = role !== "ADMIN" && role !== "HR"
    ? { OR: [{ isConfidential: false }, { isConfidential: true, reporterId: userId }] }
    : undefined;
  const constraints = [accessWhere, searchWhere, visibilityWhere].filter(Boolean);
  const where = {};
  if (constraints.length === 1) Object.assign(where, constraints[0]);
  if (constraints.length > 1) where.AND = constraints;
  return where;
}
