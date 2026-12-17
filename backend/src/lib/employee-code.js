export function initialsFromName(firstName, lastName) {
  const first = String(firstName || "").trim().charAt(0).toUpperCase();
  const last = String(lastName || "").trim().charAt(0).toUpperCase();
  return `${first}${last}`;
}

/**
 * Reserve the next department sequence atomically inside the caller's Prisma
 * transaction. The department row update serializes concurrent allocations,
 * preventing two simultaneous employee creations from receiving the same base
 * sequence. A suffix remains available for legacy/manual code collisions.
 */
export async function generateEmployeeCode(tx, departmentId, firstName, lastName) {
  const department = await tx.department.update({
    where: { id: departmentId },
    data: { nextEmployeeNo: { increment: 1 } },
    select: { id: true, code: true, nextEmployeeNo: true },
  });

  const number = department.nextEmployeeNo - 1;
  const initials = initialsFromName(firstName, lastName);
  const base = `${department.code}-${String(number).padStart(4, "0")}-${initials}`;
  let candidate = base;
  let suffix = 2;

  while (await tx.employee.findUnique({
    where: { employeeCode: candidate },
    select: { id: true },
  })) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }

  return candidate;
}
