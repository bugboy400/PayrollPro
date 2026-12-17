import { handleRouteError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
// Route registrations extracted from the original server entry point.
// Keep route behavior and registration order unchanged.
export function registerSalaryStatutory(app, context) {
  const {
  ApprovalStatus,
  ApprovalType,
  Role,
  StatutoryEnrollmentStatus,
  StatutoryRuleStatus,
  StatutoryScheme,
  allow,
  anyPermission,
  audit,
  auth,
  buildStatutoryOverlapWhere,
  changedFields,
  checkStatutoryReviewCycle,
  clientIp,
  crypto,
  dateOnly,
  fail,
  hasPermission,
  isEmployee,
  isMakerCheckerConflict,
  notify,
  num,
  parseStrictDate,
  permission,
  prisma,
  validEnrollmentStatus,
  validStatutoryBaseType,
  validStatutoryScheme,
  validateRate,
  writeStatutoryAudit
  } = context;

app.get("/api/salary", auth, anyPermission("SALARY_VIEW", "SALARY_EDIT"), async (req, res) => {
  try {
    const canViewOrganizationSalary = [Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER].includes(req.user.role);
    const where = canViewOrganizationSalary
      ? {}
      : { employeeId: req.user.employeeId || -1 };

    const employees = await prisma.employee.findMany({
      where: canViewOrganizationSalary ? {} : { id: req.user.employeeId || -1 },
      include: { salary: true },
      orderBy: { employeeCode: "asc" },
      take: 1000,
    });
    // Return every employee, including those awaiting their first approved salary setup.
    res.json(employees.map((employee) => ({
      ...(employee.salary || {}),
      id: employee.salary?.id || null,
      employeeId: employee.id,
      employee: {
        id: employee.id,
        employeeCode: employee.employeeCode,
        firstName: employee.firstName,
        lastName: employee.lastName,
        email: employee.email,
      },
      hasSalary: Boolean(employee.salary),
      salaryBasis: employee.salary?.salaryBasis || "MONTHLY",
    })));
  } catch {
    fail(res, 500, "Could not load salary");
  }
});

app.get("/api/salary/changes/requests", auth, allow(Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER), async (req, res) => {
  try {
    const approvalQuery = {
      where: { type: ApprovalType.SALARY, entity: "SALARY_CHANGE" },
      include: { requestedBy: { select: { id: true, email: true, role: true } }, reviewer: { select: { id: true, email: true, role: true } } },
      orderBy: { createdAt: "desc" },
      take: 300,
    };
    let rows = await prisma.approvalRequest.findMany(approvalQuery);

    // One-time, lazy recovery for initial salary assignments stranded by the former
    // HR -> Admin workflow. Only recover when the opposite authorized role has
    // already approved the same request token. Never overwrite an existing salary.
    const byToken = new Map();
    for (const item of rows) {
      let itemPayload = {};
      try { itemPayload = JSON.parse(item.comments || "{}"); } catch {}
      const token = itemPayload.requestToken;
      if (!token) continue;
      if (!byToken.has(token)) byToken.set(token, []);
      byToken.get(token).push({ row: item, payload: itemPayload });
    }
    let recoveredAny = false;
    for (const entries of byToken.values()) {
      const pendingLegacy = entries.find(({ row, payload }) => row.status === ApprovalStatus.PENDING && payload.stage === "ADMIN" && payload.isInitialSetup === true);
      if (!pendingLegacy) continue;
      const requesterRole = pendingLegacy.row.requestedBy?.role;
      // Legacy Admin-submitted initial assignments required an HR or Payroll
      // Manager review. The old ADMIN-stage row is only a stale second step.
      const authorizedStages = requesterRole === Role.HR
        ? [Role.PAYROLL_MANAGER]
        : requesterRole === Role.PAYROLL_MANAGER
          ? [Role.HR]
          : requesterRole === Role.ADMIN
            ? [Role.HR, Role.PAYROLL_MANAGER]
            : [];
      if (!authorizedStages.length) continue;
      const priorApproval = entries.find(({ row, payload }) =>
        row.status === ApprovalStatus.APPROVED && authorizedStages.includes(payload.stage) &&
        row.reviewerId && row.reviewerId !== row.requestedById && row.reviewer?.role === payload.stage
      );
      if (!priorApproval) continue;
      const requiredRole = priorApproval.payload.stage;
      const details = priorApproval.payload.changes || pendingLegacy.payload.changes;
      if (!details) continue;
      const employeeId = Number(pendingLegacy.row.entityId);
      const effectiveFrom = new Date(details.effectiveFrom);
      const numeric = [details.basicSalary, details.housingAllowance, details.transportAllowance, details.otherAllowance, details.overtimeRate].map(Number);
      if (!Number.isInteger(employeeId) || employeeId <= 0 || Number.isNaN(effectiveFrom.getTime()) || numeric.some((value) => !Number.isFinite(value) || value < 0) || numeric[0] <= 0) continue;
      const customComponents = Array.isArray(details.customComponents) ? details.customComponents : [];
      const salaryBasis = details.salaryBasis === "ANNUAL" ? "ANNUAL" : "MONTHLY";
      const recovered = await prisma.$transaction(async (tx) => {
        const [current, stillApproved, pendingRows] = await Promise.all([
          tx.salaryStructure.findUnique({ where: { employeeId } }),
          tx.approvalRequest.findUnique({ where: { id: priorApproval.row.id } }),
          tx.approvalRequest.findMany({ where: { id: { in: entries.map(({ row }) => row.id) }, status: ApprovalStatus.PENDING } }),
        ]);
        if (current || stillApproved?.status !== ApprovalStatus.APPROVED || !pendingRows.some((item) => item.id === pendingLegacy.row.id)) return false;
        const salaryData = {
          basicSalary: numeric[0], housingAllowance: numeric[1], transportAllowance: numeric[2],
          otherAllowance: numeric[3], overtimeRate: numeric[4], salaryBasis, customComponents, effectiveFrom,
        };
        await tx.salaryStructure.create({ data: { employeeId, ...salaryData } });
        await tx.salaryChange.create({
          data: {
            employeeId, previousBasic: 0, newBasic: numeric[0], previousValues: null,
            newValues: { basicSalary: numeric[0], housingAllowance: numeric[1], transportAllowance: numeric[2], otherAllowance: numeric[3], overtimeRate: numeric[4], salaryBasis, customComponents, effectiveFrom: effectiveFrom.toISOString() },
            reason: String(details.reason || "Recovered initial salary assignment"), effectiveFrom,
            changedById: pendingLegacy.row.requestedById,
          },
        });
        await tx.approvalRequest.updateMany({
          where: { id: { in: pendingRows.map((item) => item.id) }, status: ApprovalStatus.PENDING },
          data: {
            status: ApprovalStatus.APPROVED, reviewerId: priorApproval.row.reviewerId,
            comments: JSON.stringify({ ...pendingLegacy.payload, stage: "LEGACY_AUTO_FINALIZED", supersededBySingleApproval: true, reviewComments: "Automatically finalized using the existing authorized HR/Payroll Manager approval." }),
          },
        });
        return true;
      });
      if (recovered) {
        recoveredAny = true;
        await prisma.auditLog.create({
          data: {
            userId: priorApproval.row.reviewerId,
            action: "SALARY_CHANGE_LEGACY_AUTO_FINALIZED",
            entity: "SALARY",
            entityId: String(employeeId),
            ipAddress: clientIp(req),
            metadata: { requestToken: pendingLegacy.payload.requestToken, approvedByRole: requiredRole, recoveredByUserId: req.user.id },
          },
        });
      }
    }
    if (recoveredAny) rows = await prisma.approvalRequest.findMany(approvalQuery);

    const grouped = new Map();
    for (const row of rows) {
      let payload = {};
      try { payload = JSON.parse(row.comments || "{}"); } catch {}
      const token = payload.requestToken || `approval-${row.id}`;
      if (!grouped.has(token)) {
        const legacyRequiredRole = row.requestedBy?.role === Role.HR ? Role.PAYROLL_MANAGER : Role.HR;
        grouped.set(token, { requestToken: token, employeeId: Number(row.entityId), requiredRole: payload.requiredRole || legacyRequiredRole, payload: { ...(payload.changes || {}), isInitialSetup: Boolean(payload.isInitialSetup) }, requestedBy: row.requestedBy, createdAt: row.createdAt, approvals: [] });
      }
      const legacyStage = payload.stage === "ADMIN" && row.requestedBy?.role === Role.HR ? "PAYROLL_MANAGER" : payload.stage === "ADMIN" ? "LEGACY_ADMIN" : payload.stage;
      grouped.get(token).approvals.push({ id: row.id, stage: legacyStage || "UNKNOWN", status: row.status, reviewer: row.reviewer, reviewedAt: row.updatedAt, comments: payload.reviewComments || null });
    }
    const requests = [...grouped.values()].filter((x) => x.approvals.some((a) => a.status === ApprovalStatus.PENDING));
    const employeeIds = [...new Set(requests.map((x) => x.employeeId))];
    const employees = await prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, employeeCode: true, firstName: true, lastName: true } });
    const byId = new Map(employees.map((e) => [e.id, e]));
    res.json(requests.map((x) => ({ ...x, employee: byId.get(x.employeeId) || null })));
  } catch (e) {
    logger.error("Salary approval queue:", e);
    fail(res, 500, "Could not load salary change approvals");
  }
});

app.put(
  "/api/salary/:employeeId",
  auth,
  allow(Role.HR, Role.PAYROLL_MANAGER),
  permission("SALARY_EDIT"),
  async (req, res) => {
    try {
      const employeeId = num(req.params.employeeId);
      if (req.user.role === Role.EMPLOYEE && !isEmployee(req, employeeId)) {
        return fail(res, 403, "You may only request a change to your own salary structure");
      }
      const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true, status: true } });
      if (!employee) return fail(res, 404, "Employee not found");
      const old = await prisma.salaryStructure.findUnique({ where: { employeeId } });
      const existingPending = await prisma.approvalRequest.findFirst({
        where: { type: ApprovalType.SALARY, entity: "SALARY_CHANGE", entityId: String(employeeId), status: ApprovalStatus.PENDING },
        select: { id: true },
      });
      if (existingPending) return fail(res, 409, "This employee already has a salary change awaiting approval. Resolve that request before submitting another.");
      const numericFields = ["basicSalary", "housingAllowance", "transportAllowance", "otherAllowance", "overtimeRate"];
      const changes = {};
      for (const field of numericFields) {
        const value = req.body[field] === "" || req.body[field] == null ? 0 : Number(req.body[field]);
        if (!Number.isFinite(value) || value < 0 || value > 999999999999) return fail(res, 400, `${field} must be a valid non-negative amount within the supported limit`);
        changes[field] = value;
      }
      const salaryBasis = req.body.salaryBasis === undefined ? (old?.salaryBasis || "MONTHLY") : String(req.body.salaryBasis).toUpperCase();
      if (!["MONTHLY", "ANNUAL"].includes(salaryBasis)) return fail(res, 400, "salaryBasis must be MONTHLY or ANNUAL");
      if (changes.basicSalary <= 0) return fail(res, 400, "Basic salary must be greater than zero for an active salary structure.");
      changes.salaryBasis = salaryBasis;
      const basicSalaryBasis = String(req.body.basicSalaryBasis || old?.basicSalaryBasis || salaryBasis).toUpperCase();
      const allowancesSalaryBasis = String(req.body.allowancesSalaryBasis || old?.allowancesSalaryBasis || salaryBasis).toUpperCase();
      if (![basicSalaryBasis, allowancesSalaryBasis].every((basis) => ["MONTHLY", "ANNUAL"].includes(basis))) return fail(res, 400, "Basic and allowance salary basis must be MONTHLY or ANNUAL");
      changes.basicSalaryBasis = basicSalaryBasis;
      changes.allowancesSalaryBasis = allowancesSalaryBasis;
      if (req.body.customComponents !== undefined) {
        if (!Array.isArray(req.body.customComponents) || req.body.customComponents.length > 30) return fail(res, 400, "customComponents must be an array containing at most 30 items");
        changes.customComponents = req.body.customComponents.map((item, index) => {
          const name = String(item?.name || "").trim();
          const type = String(item?.type || "EARNING").toUpperCase();
          const amount = Number(item?.amount);
          if (!name || name.length > 80 || !["EARNING", "DEDUCTION"].includes(type) || !Number.isFinite(amount) || amount < 0) throw new Error(`Custom salary component ${index + 1} is invalid`);
          const salaryBasis = String(item?.salaryBasis || allowancesSalaryBasis).toUpperCase(); if (!["MONTHLY", "ANNUAL"].includes(salaryBasis)) throw new Error(`Custom salary component ${index + 1} has an invalid salary basis`); return { name, code: String(item?.code || name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")).slice(0, 40), type, amount, salaryBasis, taxable: item?.taxable !== false, statutory: item?.statutory !== false };
        });
      }
      const effectiveDateCheck = req.body.effectiveFrom ? parseStrictDate(req.body.effectiveFrom, "Effective date") : { valid: true };
      if (!effectiveDateCheck.valid) return fail(res, 400, effectiveDateCheck.message);
      const effectiveFrom = req.body.effectiveFrom ? dateOnly(req.body.effectiveFrom) : (old?.effectiveFrom || dateOnly(new Date()));
      const reason = String(req.body.reason || "Salary structure revision").trim();
      if (!reason) return fail(res, 400, "Please provide a reason for the salary change");
      const requestToken = crypto.randomUUID();
      const requiredRole = req.user.role === Role.HR ? Role.PAYROLL_MANAGER : Role.HR;
      const payload = { requestToken, stage: requiredRole, requiredRole, isInitialSetup: !old, changes: { ...changes, effectiveFrom: effectiveFrom.toISOString(), reason } };
      await prisma.approvalRequest.create({ data: { type: ApprovalType.SALARY, status: ApprovalStatus.PENDING, requestedById: req.user.id, entity: "SALARY_CHANGE", entityId: String(employeeId), comments: JSON.stringify(payload) } });
      await audit(req, "SALARY_CHANGE_SUBMITTED", "SALARY", employeeId, { requestToken, reason, requiredRole });
      res.status(202).json({ message: old ? `Salary change submitted. It is awaiting approval from ${requiredRole === Role.HR ? "HR" : "Payroll Manager"}.` : `Initial salary setup submitted. It is awaiting approval from ${requiredRole === Role.HR ? "HR" : "Payroll Manager"}.`, requestToken, status: "PENDING_APPROVAL" });
    } catch (e) {
      logger.error("Salary change submission:", e);
      handleRouteError(res, e, "Could not submit salary change for approval", req);
    }
  },
);

app.post("/api/salary/changes/requests/:id/approve", auth, allow(Role.HR, Role.PAYROLL_MANAGER), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.approvalRequest.findUnique({ where: { id } });
    if (!row || row.type !== ApprovalType.SALARY || row.entity !== "SALARY_CHANGE") return fail(res, 404, "Salary change request not found");
    if (row.status !== ApprovalStatus.PENDING) return fail(res, 400, "This approval has already been processed");
    let payload = {}; try { payload = JSON.parse(row.comments || "{}"); } catch {}
    const requester = await prisma.user.findUnique({ where: { id: row.requestedById }, select: { role: true } });
    const legacyRequiredRole = requester?.role === Role.HR ? Role.PAYROLL_MANAGER : Role.HR;
    const requiredRole = payload.requiredRole || (payload.stage === "PAYROLL_MANAGER" ? Role.PAYROLL_MANAGER : legacyRequiredRole);
    if (req.user.role !== requiredRole) return fail(res, 403, `This approval requires ${requiredRole === Role.HR ? "HR" : "Payroll Manager"}`);
    if (row.requestedById === req.user.id) return fail(res, 403, "You cannot approve your own salary change request");

    const pair = await prisma.approvalRequest.findMany({ where: { type: ApprovalType.SALARY, entity: "SALARY_CHANGE", entityId: row.entityId, requestedById: row.requestedById, createdAt: { gte: new Date(row.createdAt.getTime() - 5000), lte: new Date(row.createdAt.getTime() + 5000) } }, orderBy: { createdAt: "asc" } });
    const same = pair.filter((item) => { try { return JSON.parse(item.comments || "{}").requestToken === payload.requestToken; } catch { return false; } });
    const details = payload.changes || (same.map((item) => { try { return JSON.parse(item.comments || "{}"); } catch { return {}; } }).find((item) => item.changes)?.changes);
    if (!details) return fail(res, 400, "Salary proposal details could not be read");

    await prisma.$transaction(async (tx) => {
      // A single HR/Payroll Manager approval closes any duplicate legacy approval rows too.
      await tx.approvalRequest.update({ where: { id }, data: { status: ApprovalStatus.APPROVED, reviewerId: req.user.id, comments: JSON.stringify({ ...payload, reviewComments: String(req.body.comments || "").trim() || null }) } });
      for (const sibling of same) {
        if (sibling.id === id || sibling.status !== ApprovalStatus.PENDING) continue;
        let siblingPayload = {}; try { siblingPayload = JSON.parse(sibling.comments || "{}"); } catch {}
        await tx.approvalRequest.update({ where: { id: sibling.id }, data: { status: ApprovalStatus.APPROVED, reviewerId: req.user.id, comments: JSON.stringify({ ...siblingPayload, stage: "LEGACY_CLOSED", supersededBySingleApproval: true, reviewComments: "Closed by the single authorized salary approval." }) } });
      }
      const current = await tx.salaryStructure.findUnique({ where: { employeeId: num(row.entityId) } });
      const salaryData = { basicSalary: details.basicSalary, housingAllowance: details.housingAllowance, transportAllowance: details.transportAllowance, otherAllowance: details.otherAllowance, overtimeRate: details.overtimeRate, salaryBasis: details.salaryBasis || current?.salaryBasis || "MONTHLY", basicSalaryBasis: details.basicSalaryBasis || current?.basicSalaryBasis || details.salaryBasis || "MONTHLY", allowancesSalaryBasis: details.allowancesSalaryBasis || current?.allowancesSalaryBasis || details.salaryBasis || "MONTHLY", customComponents: details.customComponents ?? current?.customComponents ?? undefined, effectiveFrom: new Date(details.effectiveFrom) };
      if (current) await tx.salaryStructure.update({ where: { employeeId: num(row.entityId) }, data: salaryData });
      else await tx.salaryStructure.create({ data: { employeeId: num(row.entityId), ...salaryData } });
      await tx.salaryChange.create({ data: {
        employeeId: num(row.entityId), previousBasic: current?.basicSalary || 0, newBasic: details.basicSalary,
        previousValues: current ? { salaryBasis: current.salaryBasis, basicSalaryBasis: current.basicSalaryBasis, allowancesSalaryBasis: current.allowancesSalaryBasis, basicSalary: Number(current.basicSalary), housingAllowance: Number(current.housingAllowance), transportAllowance: Number(current.transportAllowance), otherAllowance: Number(current.otherAllowance), overtimeRate: Number(current.overtimeRate), customComponents: current.customComponents || [], effectiveFrom: current.effectiveFrom.toISOString() } : null,
        newValues: { salaryBasis: details.salaryBasis || current?.salaryBasis || "MONTHLY", basicSalaryBasis: details.basicSalaryBasis || current?.basicSalaryBasis || details.salaryBasis || "MONTHLY", allowancesSalaryBasis: details.allowancesSalaryBasis || current?.allowancesSalaryBasis || details.salaryBasis || "MONTHLY", basicSalary: details.basicSalary, housingAllowance: details.housingAllowance, transportAllowance: details.transportAllowance, otherAllowance: details.otherAllowance, overtimeRate: details.overtimeRate, customComponents: details.customComponents || current?.customComponents || [], effectiveFrom: details.effectiveFrom },
        reason: details.reason, effectiveFrom: new Date(details.effectiveFrom), changedById: row.requestedById,
      } });
    });
    await audit(req, "SALARY_CHANGE_ACTIVATED", "SALARY", num(row.entityId), { requestToken: payload.requestToken, approvedByRole: req.user.role });
    res.json({ ok: true, activated: true, message: "Salary approved. Salary structure updated." });
  } catch (e) {
    logger.error("Salary change approval:", e);
    handleRouteError(res, e, "Could not approve salary change", req);
  }
});

app.post("/api/salary/changes/requests/:id/reject", auth, allow(Role.HR, Role.PAYROLL_MANAGER), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.approvalRequest.findUnique({ where: { id } });
    if (!row || row.type !== ApprovalType.SALARY || row.entity !== "SALARY_CHANGE") return fail(res, 404, "Salary change request not found");
    if (row.status !== ApprovalStatus.PENDING) return fail(res, 400, "This approval has already been processed");
    let payload = {}; try { payload = JSON.parse(row.comments || "{}"); } catch {}
    const requester = await prisma.user.findUnique({ where: { id: row.requestedById }, select: { role: true } });
    const legacyRequiredRole = requester?.role === Role.HR ? Role.PAYROLL_MANAGER : Role.HR;
    const requiredRole = payload.requiredRole || (payload.stage === "PAYROLL_MANAGER" ? Role.PAYROLL_MANAGER : legacyRequiredRole);
    if (req.user.role !== requiredRole) return fail(res, 403, `This rejection requires ${requiredRole === Role.HR ? "HR" : "Payroll Manager"}`);
    if (row.requestedById === req.user.id) return fail(res, 403, "You cannot reject your own salary change request");
    const reason = String(req.body.reason || "").trim();
    if (!reason) return fail(res, 400, "A rejection reason is required");
    const related = await prisma.approvalRequest.findMany({ where: { type: ApprovalType.SALARY, entity: "SALARY_CHANGE", entityId: row.entityId, requestedById: row.requestedById, createdAt: { gte: new Date(row.createdAt.getTime() - 5000), lte: new Date(row.createdAt.getTime() + 5000) } } });
    const ids = related.filter((item) => { try { return JSON.parse(item.comments || "{}").requestToken === payload.requestToken; } catch { return false; } }).map((item) => item.id);
    await prisma.approvalRequest.updateMany({ where: { id: { in: ids }, status: ApprovalStatus.PENDING }, data: { status: ApprovalStatus.REJECTED, reviewerId: req.user.id, comments: JSON.stringify({ ...payload, reviewComments: reason }) } });
    await audit(req, "SALARY_CHANGE_REJECTED", "SALARY", num(row.entityId), { requestToken: payload.requestToken, approvedByRole: req.user.role, reason });
    res.json({ ok: true, message: "Salary change request rejected. Current salary remains unchanged." });
  } catch (e) {
    logger.error("Salary change rejection:", e);
    handleRouteError(res, e, "Could not reject salary change", req);
  }
});

app.get(
  "/api/statutory/configs",
  auth,
  permission("PAYROLL_CONFIG_VIEW"),
  async (req, res) => {
    try {
      const where = {};

      if (req.query.scheme) {
        where.scheme = String(req.query.scheme).toUpperCase();
      }

      if (req.query.status) {
        where.status = String(req.query.status).toUpperCase();
      }
      if (req.query.reviewStatus) {
        where.reviewStatus = String(req.query.reviewStatus).toUpperCase();
      }

      // This endpoint returns statutory RULE CONFIGURATIONS only.
      // Employee enrolments are served by /api/statutory/enrollments below.
      // Mixing these models caused the UI to render enrolment rows as rules,
      // producing NaN rates/versions and invalid review actions.
      res.json(
        await prisma.statutoryConfig.findMany({
          where,
          orderBy: [
            { scheme: "asc" },
            { version: "desc" },
          ],
        }),
      );
    } catch (e) {
      logger.error(e);
      fail(res, 500, "Could not load statutory configuration");
    }
  },
);

app.get(
  "/api/statutory/configs/current",
  auth,
  permission("PAYROLL_CONFIG_VIEW"),
  async (req, res) => {
    try {
      const scheme = String(req.query.scheme || "").toUpperCase();

      if (!validStatutoryScheme(scheme)) {
        return fail(res, 400, "Valid statutory scheme is required");
      }

      const now = new Date();

      const config = await prisma.statutoryConfig.findFirst({
        where: {
          scheme,
          status: StatutoryRuleStatus.ACTIVE,
          effectiveFrom: {
            lte: now,
          },
          OR: [
            {
              effectiveTo: null,
            },
            {
              effectiveTo: {
                gte: now,
              },
            },
          ],
        },
        orderBy: [
          {
            effectiveFrom: "desc",
          },
          {
            version: "desc",
          },
        ],
      });

      res.json(config || null);
    } catch {
      fail(res, 500, "Could not load current statutory rule");
    }
  },
);

app.post(
  "/api/statutory/configs",
  auth,
  permission("STATUTORY_RULES_MANAGE"),
  async (req, res) => {
    try {
      const scheme = String(req.body.scheme || "").toUpperCase();

      if (!validStatutoryScheme(scheme)) {
        return fail(res, 400, "Scheme must be SSF or EPF");
      }

      const version = Number(req.body.version);

      if (!Number.isInteger(version) || version <= 0) {
        return fail(res, 400, "Version must be a positive integer");
      }

      const effectiveFrom = dateOnly(req.body.effectiveFrom);

      const effectiveTo = req.body.effectiveTo
        ? dateOnly(req.body.effectiveTo)
        : null;

      if (effectiveTo && effectiveTo <= effectiveFrom) {
        return fail(
          res,
          400,
          "Effective end date must be after effective start date",
        );
      }

      const baseType = String(req.body.baseType || "BASIC").toUpperCase();

      if (!validStatutoryBaseType(baseType)) {
        return fail(res, 400, "Invalid statutory base type");
      }

      let baseDefinition = req.body.baseDefinition ?? null;

      if (
        baseType === "CUSTOM" &&
        (!baseDefinition || typeof baseDefinition !== "object")
      ) {
        return fail(res, 400, "CUSTOM statutory base requires baseDefinition");
      }

      const employeeRate = validateRate(
        req.body.employeeRate ?? 0,
        "Employee rate",
      );

      const employerRate = validateRate(
        req.body.employerRate ?? 0,
        "Employer rate",
      );

      const existing = await prisma.statutoryConfig.findUnique({
        where: {
          scheme_version: {
            scheme,
            version,
          },
        },
      });

      if (existing) {
        return fail(res, 409, "That statutory rule version already exists");
      }

      const x = await prisma.statutoryConfig.create({
        data: {
          scheme,
          version,
          status: StatutoryRuleStatus.DRAFT,
          effectiveFrom,
          effectiveTo,
          employeeRate,
          employerRate,
          baseType,
          baseDefinition,
          authority: req.body.authority || null,
          referenceNumber: req.body.referenceNumber || null,
          sourceUrl: req.body.sourceUrl || null,
          changeReason: req.body.changeReason || null,
          createdById: req.user.id,
          reviewStatus: "DRAFT",
          submittedAt: null,
          returnedAt: null,
          returnedById: null,
          returnNotes: null,
        },
      });

      await audit(req, "STATUTORY_CONFIG_CREATED", "STATUTORY_CONFIG", x.id, {
        scheme,
        version,
      });

      await writeStatutoryAudit({
        action: "CONFIG_CREATED",
        scheme,
        statutoryConfigId: x.id,
        performedById: req.user.id,
        newValues: x,
        reason: req.body.changeReason || null,
        req,
      });

      res.status(201).json(x);
    } catch (e) {
      logger.error(e);
      handleRouteError(res, e, "Could not create statutory configuration", req);
    }
  },
);

app.patch("/api/statutory/configs/:id", auth, permission("STATUTORY_RULES_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const current = await prisma.statutoryConfig.findUnique({ where: { id } });
    if (!current) return fail(res, 404, "Statutory configuration not found");
    if (current.status !== StatutoryRuleStatus.DRAFT || !["DRAFT", "RETURNED"].includes(current.reviewStatus)) return fail(res, 409, "Only draft or returned statutory rules can be edited. Create a new version to correct an active or superseded rule.");
    if (current.createdById && Number(current.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can edit this draft or returned statutory rule.");
    const data = {};
    if (req.body.employeeRate !== undefined) data.employeeRate = validateRate(req.body.employeeRate, "Employee rate");
    if (req.body.employerRate !== undefined) data.employerRate = validateRate(req.body.employerRate, "Employer rate");
    if (req.body.baseType !== undefined) {
      const baseType = String(req.body.baseType).toUpperCase();
      if (!validStatutoryBaseType(baseType)) return fail(res, 400, "Invalid statutory base type");
      data.baseType = baseType;
      data.baseDefinition = req.body.baseDefinition ?? null;
    }
    if (req.body.effectiveFrom !== undefined) { const check = parseStrictDate(req.body.effectiveFrom, "Effective from"); if (!check.valid) return fail(res, 400, check.message); data.effectiveFrom = dateOnly(req.body.effectiveFrom); }
    if (req.body.effectiveTo !== undefined) { if (req.body.effectiveTo) { const check = parseStrictDate(req.body.effectiveTo, "Effective to"); if (!check.valid) return fail(res, 400, check.message); } data.effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null; }
    const from = data.effectiveFrom || current.effectiveFrom;
    const to = data.effectiveTo === undefined ? current.effectiveTo : data.effectiveTo;
    if (to && to <= from) return fail(res, 400, "Effective end date must be after effective start date");
    for (const field of ["authority", "referenceNumber", "sourceUrl", "changeReason"]) if (req.body[field] !== undefined) data[field] = String(req.body[field] || "").trim() || null;
    data.createdById = current.createdById || req.user.id;
    data.lastEditedById = req.user.id;
    data.reviewStatus = "DRAFT";
    data.returnNotes = null;
    data.returnedAt = null;
    data.returnedById = null;
    const updated = await prisma.statutoryConfig.update({ where: { id }, data });
    await audit(req, "STATUTORY_CONFIG_DRAFT_UPDATED", "STATUTORY_CONFIG", id, { fields: Object.keys(data), version: updated.version });
    await writeStatutoryAudit({ action: "CONFIG_DRAFT_UPDATED", scheme: updated.scheme, statutoryConfigId: id, performedById: req.user.id, previousValues: current, newValues: updated, reason: updated.changeReason, req });
    res.json(updated);
  } catch (e) { handleRouteError(res, e, "Could not update statutory draft", req); }
});

app.delete("/api/statutory/configs/:id", auth, permission("STATUTORY_RULES_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.statutoryConfig.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Statutory configuration not found");
    if (row.status !== StatutoryRuleStatus.DRAFT || !["DRAFT", "RETURNED"].includes(row.reviewStatus)) return fail(res, 409, "Only an unverified draft or returned statutory rule can be deleted. Verified or active history is protected.");
    if (row.createdById && Number(row.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can delete this draft.");
    await prisma.statutoryConfig.delete({ where: { id } });
    await audit(req, "STATUTORY_CONFIG_DRAFT_DELETED", "STATUTORY_CONFIG", id, { scheme: row.scheme, version: row.version, reviewStatus: row.reviewStatus });
    res.json({ ok: true, id });
  } catch (e) { handleRouteError(res, e, "Could not delete statutory draft", req); }
});

app.post("/api/statutory/configs/:id/submit", auth, permission("STATUTORY_RULES_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.statutoryConfig.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Statutory configuration not found");
    if (!["DRAFT", "RETURNED"].includes(row.reviewStatus) || row.status !== StatutoryRuleStatus.DRAFT) return fail(res, 409, "Only draft or returned statutory rules can be submitted");
    if (row.createdById && Number(row.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can submit this rule");
    if (!row.authority || !row.sourceUrl || !row.changeReason) return fail(res, 400, "Add issuing authority, official source URL and change reason before submission");
    const updated = await prisma.statutoryConfig.update({ where: { id }, data: { createdById: row.createdById || req.user.id, reviewStatus: "PENDING_REVIEW", submittedAt: new Date(), returnNotes: null, returnedAt: null, returnedById: null } });
    await audit(req, "STATUTORY_CONFIG_SUBMITTED_FOR_REVIEW", "STATUTORY_CONFIG", id, { scheme: row.scheme, version: row.version });
    const reviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.PAYROLL_MANAGER] } }, select: { id: true, role: true } });
    await Promise.all(reviewers.filter((u) => u.id !== req.user.id).map(async (u) => { if (u.role === Role.ADMIN || await hasPermission(u.id, u.role, "STATUTORY_RULES_REVIEW")) await notify(u.id, "Statutory rule awaiting review", `${row.scheme} rule version ${row.version} was submitted for independent review.`, "STATUTORY_RULE_REVIEW"); }));
    res.json(updated);
  } catch (e) { handleRouteError(res, e, "Could not submit statutory rule", req); }
});

app.post("/api/statutory/configs/:id/return", auth, permission("STATUTORY_RULES_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.statutoryConfig.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Statutory configuration not found");
    if (row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted statutory rules can be returned");
    if (isMakerCheckerConflict(req.user.id, [row.createdById, row.lastEditedById])) return fail(res, 403, "Maker-checker control: the proposer or last editor cannot review this rule.");
    const returnNotes = String(req.body.returnNotes || "").trim();
    if (returnNotes.length < 5) return fail(res, 400, "Provide correction comments of at least five characters");
    const updated = await prisma.statutoryConfig.update({ where: { id }, data: { reviewStatus: "RETURNED", returnedAt: new Date(), returnedById: req.user.id, returnNotes } });
    await audit(req, "STATUTORY_CONFIG_RETURNED", "STATUTORY_CONFIG", id, { returnNotes, proposerId: row.createdById });
    await notify(row.createdById, "Statutory rule returned for correction", `${row.scheme} rule version ${row.version} was returned. Comments: ${returnNotes}`, "STATUTORY_RULE_RETURNED");
    res.json(updated);
  } catch (e) { handleRouteError(res, e, "Could not return statutory rule", req); }
});

app.post(
  "/api/statutory/configs/:id/activate",
  auth,
  permission("STATUTORY_RULES_REVIEW"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const result = await prisma.$transaction(async (tx) => {
        const config = await tx.statutoryConfig.findUnique({
          where: {
            id,
          },
        });

        if (!config) {
          throw new Error("Statutory configuration not found");
        }

        if (config.status !== StatutoryRuleStatus.DRAFT || config.reviewStatus !== "PENDING_REVIEW") {
          throw new Error("Only submitted statutory rules awaiting independent review can be activated");
        }
        if (isMakerCheckerConflict(req.user.id, [config.createdById, config.lastEditedById])) {
          throw new Error("Maker-checker control: the person who created or last edited this rule cannot verify or activate it. A different authorized reviewer must do so.");
        }
        if (!config.authority || !config.sourceUrl || !config.changeReason) {
          throw new Error("Add the issuing authority, official source URL and review reason before activating this statutory rule");
        }

        const conflicting = await tx.statutoryConfig.findMany({
          where: {
            scheme: config.scheme,
            status: StatutoryRuleStatus.ACTIVE,
          },
          orderBy: {
            effectiveFrom: "desc",
          },
        });

        for (const current of conflicting) {
          const currentEnd =
            current.effectiveTo || new Date("9999-12-31T00:00:00.000Z");

          const newEnd =
            config.effectiveTo || new Date("9999-12-31T00:00:00.000Z");

          if (
            config.effectiveFrom < currentEnd &&
            current.effectiveFrom < newEnd
          ) {
            const sameStart = config.effectiveFrom.getTime() === current.effectiveFrom.getTime();
            if (config.effectiveFrom < current.effectiveFrom || (sameStart && Number(config.version) <= Number(current.version))) {
              throw new Error(
                `The new ${config.scheme} rule overlaps an existing active rule. A same-date correction must use a higher version.`,
              );
            }
          }
        }

        const current = conflicting.find(
          (item) => item.effectiveFrom <= config.effectiveFrom,
        );

        if (current) {
          await tx.statutoryConfig.update({
            where: {
              id: current.id,
            },
            data: {
              status: StatutoryRuleStatus.SUPERSEDED,
              ...(current.effectiveFrom < config.effectiveFrom ? { effectiveTo: config.effectiveFrom } : {}),
              supersededAt: new Date(),
              supersededById: config.id,
            },
          });
        }

        const activated = await tx.statutoryConfig.update({
          where: {
            id,
          },
          data: {
            status: StatutoryRuleStatus.ACTIVE,
            activatedById: req.user.id,
            activatedAt: new Date(),
            reviewStatus: "VERIFIED",
          },
        });

        return {
          activated,
          previous: current,
        };
      });

      await audit(req, "STATUTORY_CONFIG_ACTIVATED", "STATUTORY_CONFIG", id, {
        scheme: result.activated.scheme,
        version: result.activated.version,
      });

      await notify(result.activated.createdById, "Statutory rule verified and activated", `${result.activated.scheme} rule version ${result.activated.version} was independently verified and activated.`, "STATUTORY_RULE_VERIFIED");

      await writeStatutoryAudit({
        action: "CONFIG_ACTIVATED",
        scheme: result.activated.scheme,
        statutoryConfigId: id,
        performedById: req.user.id,
        oldValues: result.previous,
        newValues: result.activated,
        reason: req.body.reason || result.activated.changeReason || null,
        req,
      });

      res.json(result.activated);
    } catch (e) {
      handleRouteError(res, e, "Could not activate statutory configuration", req);
    }
  },
);

app.get(
  "/api/statutory/enrollments",
  auth,
  permission("PAYROLL_CONFIG_VIEW"),
  async (req, res) => {
    try {
      const where = {};

      if (req.query.employeeId) {
        where.employeeId = num(req.query.employeeId);
      }

      if (req.query.scheme) {
        where.scheme = String(req.query.scheme).toUpperCase();
      }

      if (req.query.status) {
        where.status = String(req.query.status).toUpperCase();
      }

      if (req.query.reviewStatus) {
        where.reviewStatus = String(req.query.reviewStatus).toUpperCase();
      }

      const canViewMembershipIds = req.user.role === Role.ADMIN ||
        await hasPermission(req.user.id, req.user.role, "PAYROLL_CONFIG_VIEW");
      const rows = await prisma.statutoryEnrollment.findMany({
        where,
        include: { employee: true },
        orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
        take: 1000,
      });

      res.json(rows.map((row) => ({
        ...row,
        externalId: canViewMembershipIds ? row.externalId : null,
      })));
    } catch (e) {
      logger.error("Could not load statutory enrollments:", e);
      fail(res, 500, "Could not load statutory enrollments");
    }
  },
);

app.get("/api/statutory/enrollments/:employeeId", auth, async (req, res) => {
  try {
    const employeeId = num(req.params.employeeId);

    if (req.user.role === Role.EMPLOYEE && !isEmployee(req, employeeId)) {
      return fail(res, 403, "Own statutory information only");
    }

    const canViewMembershipIds = req.user.role === Role.ADMIN || await hasPermission(req.user.id, req.user.role, "PAYROLL_CONFIG_VIEW");
    const rows = await prisma.statutoryEnrollment.findMany({
      where: { employeeId },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
    });
    res.json(rows.map((row) => ({
      ...row,
      externalId: canViewMembershipIds ? row.externalId : null,
    })));
  } catch {
    fail(res, 500, "Could not load statutory enrollments");
  }
});

app.post(
  "/api/statutory/enrollments",
  auth,
  permission("SCHEME_ASSIGNMENTS_MANAGE"),
  async (req, res) => {
    try {
      const employeeId = num(req.body.employeeId);

      const scheme = String(req.body.scheme || "").toUpperCase();

      const status = String(req.body.status || "PENDING").toUpperCase();
      if (status !== StatutoryEnrollmentStatus.PENDING) return fail(res, 400, "New scheme assignments must be submitted as PENDING. A different authorized reviewer must verify applicability.");

      if (!employeeId) {
        return fail(res, 400, "Employee is required");
      }

      if (!validStatutoryScheme(scheme)) {
        return fail(res, 400, "Scheme must be SSF or EPF");
      }

      if (!validEnrollmentStatus(status)) {
        return fail(res, 400, "Invalid enrollment status");
      }

      const effectiveFrom = dateOnly(req.body.effectiveFrom);

      const effectiveTo = req.body.effectiveTo
        ? dateOnly(req.body.effectiveTo)
        : null;

      if (effectiveTo && effectiveTo <= effectiveFrom) {
        return fail(res, 400, "Effective end date must be after effective start date");
      }
      await checkStatutoryReviewCycle(employeeId, effectiveFrom);

      const overlapping = await prisma.statutoryEnrollment.findFirst({
        where: buildStatutoryOverlapWhere({ employeeId, scheme, effectiveFrom, effectiveTo }),
      });

      if (overlapping) {
        return fail(res, 409, "This statutory enrollment overlaps an existing enrollment");
      }

      if ([StatutoryEnrollmentStatus.PENDING, StatutoryEnrollmentStatus.APPLICABLE].includes(status)) {
        const otherScheme = scheme === StatutoryScheme.SSF ? StatutoryScheme.EPF : StatutoryScheme.SSF;
        const otherSchemeOverlap = await prisma.statutoryEnrollment.findFirst({
          where: buildStatutoryOverlapWhere({ employeeId, scheme: otherScheme, effectiveFrom, effectiveTo }),
        });
        if (otherSchemeOverlap) return fail(res, 409, `This employee already has an overlapping ${otherScheme} assignment. SSF and EPF cannot both be assigned as applicable for the same period.`);
      }

      const x = await prisma.statutoryEnrollment.create({
        data: {
          employeeId,
          scheme,
          status,
          externalId: req.body.externalId || null,
          effectiveFrom,
          effectiveTo,
          reason: req.body.reason || null,
          evidenceReference: String(req.body.evidenceReference || "").trim() || null,
          evidenceUrl: String(req.body.evidenceUrl || "").trim() || null,
          recordedById: req.user.id,
          recordedAt: new Date(),
          verifiedById: null,
          verifiedAt: null,
          reviewStatus: "PENDING_REVIEW",
          submittedAt: new Date(),
        },
        include: {
          employee: true,
        },
      });

      await audit(
        req,
        "STATUTORY_ENROLLMENT_CREATED",
        "STATUTORY_ENROLLMENT",
        x.id,
        {
          employeeId,
          scheme,
          status,
        },
      );

      const assignmentReviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.PAYROLL_MANAGER] } }, select: { id: true, role: true } });
      await Promise.all(assignmentReviewers.filter((reviewer) => reviewer.id !== req.user.id).map(async (reviewer) => { if (reviewer.role === Role.ADMIN || await hasPermission(reviewer.id, reviewer.role, "SCHEME_ASSIGNMENTS_REVIEW")) await notify(reviewer.id, "Employee scheme assignment awaiting review", `${x.employee.employeeCode} was assigned to ${scheme} and needs independent verification.`, "SCHEME_ASSIGNMENT_REVIEW"); }));

      await writeStatutoryAudit({
        action: "ENROLLMENT_CREATED",
        scheme,
        enrollmentId: x.id,
        employeeId,
        performedById: req.user.id,
        newValues: x,
        reason: req.body.reason || null,
        req,
      });

      res.status(201).json(x);
    } catch (e) {
      logger.error(e);
      handleRouteError(res, e, "Could not create statutory enrollment", req);
    }
  },
);

app.post(
  "/api/statutory/enrollments/bulk",
  auth,
  permission("SCHEME_ASSIGNMENTS_MANAGE"),
  async (req, res) => {
    try {
      const employeeIds = [...new Set((Array.isArray(req.body.employeeIds) ? req.body.employeeIds : []).map(num).filter((id) => Number.isInteger(id) && id > 0))];
      const scheme = String(req.body.scheme || "").toUpperCase();
      const effectiveFrom = dateOnly(req.body.effectiveFrom);
      const effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
      const reason = String(req.body.reason || "").trim();
      const evidenceReference = String(req.body.evidenceReference || "").trim() || null;
      const evidenceUrl = String(req.body.evidenceUrl || "").trim() || null;
      if (!employeeIds.length || employeeIds.length > 1000) return fail(res, 400, "Select between 1 and 1000 employees.");
      if (!validStatutoryScheme(scheme)) return fail(res, 400, "Scheme must be SSF or EPF.");
      if (effectiveTo && effectiveTo <= effectiveFrom) return fail(res, 400, "Effective end date must be after the start date.");
      if (reason.length < 5) return fail(res, 400, "Provide a reason or evidence note of at least five characters.");

      const batchId = crypto.randomUUID();
      const employees = await prisma.employee.findMany({ where: { id: { in: employeeIds }, status: "ACTIVE" }, select: { id: true, employeeCode: true, firstName: true, lastName: true } });
      const activeIds = new Set(employees.map((employee) => employee.id));
      const rejected = employeeIds.filter((id) => !activeIds.has(id)).map((employeeId) => ({ employeeId, reason: "Employee was not found or is not active." }));
      const created = [];

      for (const employee of employees) {
        try { await checkStatutoryReviewCycle(employee.id, effectiveFrom); }
        catch (error) { rejected.push({ employeeId: employee.id, employeeCode: employee.employeeCode, reason: error.message }); continue; }
        const overlapEnd = effectiveTo || new Date("9999-12-31T00:00:00.000Z");
        const overlap = await prisma.statutoryEnrollment.findFirst({
          where: buildStatutoryOverlapWhere({ employeeId: employee.id, scheme, effectiveFrom, effectiveTo }),
          select: { id: true },
        });
        if (overlap) { rejected.push({ employeeId: employee.id, employeeCode: employee.employeeCode, reason: `An overlapping ${scheme} assignment already exists.` }); continue; }
        const otherScheme = scheme === StatutoryScheme.SSF ? StatutoryScheme.EPF : StatutoryScheme.SSF;
        const otherOverlap = await prisma.statutoryEnrollment.findFirst({
          where: buildStatutoryOverlapWhere({ employeeId: employee.id, scheme: otherScheme, effectiveFrom, effectiveTo }),
          select: { id: true },
        });
        if (otherOverlap) { rejected.push({ employeeId: employee.id, employeeCode: employee.employeeCode, reason: `An overlapping ${otherScheme} assignment exists; review scheme eligibility before assigning ${scheme}.` }); continue; }
        try {
          const row = await prisma.statutoryEnrollment.create({ data: { employeeId: employee.id, scheme, status: StatutoryEnrollmentStatus.PENDING, effectiveFrom, effectiveTo, reason, evidenceReference, evidenceUrl, recordedById: req.user.id, recordedAt: new Date(), reviewStatus: "PENDING_REVIEW", submittedAt: new Date(), batchId }, include: { employee: true } });
          created.push(row);
          await audit(req, "STATUTORY_ENROLLMENT_CREATED", "STATUTORY_ENROLLMENT", row.id, { employeeId: employee.id, scheme, status: "PENDING", batchId });
          await writeStatutoryAudit({ action: "ENROLLMENT_CREATED", scheme, enrollmentId: row.id, employeeId: employee.id, performedById: req.user.id, newValues: row, reason, req });
        } catch (error) {
          rejected.push({ employeeId: employee.id, employeeCode: employee.employeeCode, reason: error.message || "Could not create assignment." });
        }
      }

      const reviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.PAYROLL_MANAGER] } }, select: { id: true, role: true } });
      const message = `${created.length} ${scheme} employee assignment(s) from batch ${batchId.slice(0, 8)} need independent review.`;
      await Promise.all(reviewers.filter((reviewer) => reviewer.id !== req.user.id).map(async (reviewer) => { if (reviewer.role === Role.ADMIN || await hasPermission(reviewer.id, reviewer.role, "SCHEME_ASSIGNMENTS_REVIEW")) await notify(reviewer.id, "Bulk statutory assignments awaiting review", message, "SCHEME_ASSIGNMENT_REVIEW"); }));
      res.status(201).json({ batchId, scheme, createdCount: created.length, rejectedCount: rejected.length, created: created.map((row) => ({ id: row.id, employeeId: row.employeeId, employeeCode: row.employee.employeeCode, reviewStatus: row.reviewStatus })), rejected });
    } catch (error) {
      logger.error(error);
      handleRouteError(res, error, "Could not create bulk statutory assignments.", req);
    }
  },
);

app.patch(
  "/api/statutory/enrollments/:id",
  auth,
  permission("SCHEME_ASSIGNMENTS_MANAGE"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const before = await prisma.statutoryEnrollment.findUnique({
        where: {
          id,
        },
      });

      if (!before) {
        return fail(res, 404, "Statutory enrollment not found");
      }
      if (before.status !== StatutoryEnrollmentStatus.PENDING || !["PENDING_REVIEW", "RETURNED", "REJECTED"].includes(before.reviewStatus)) return fail(res, 409, "Only pending, returned or rejected assignments can be edited. Verified assignments require a new version or correction request.");

      const data = {};

      if (req.body.status !== undefined) {
        return fail(res, 400, "Use the independent review action to verify or mark an assignment not applicable. Editing and verification must be performed by different users.");
      }

      if (req.body.externalId !== undefined) {
        data.externalId = req.body.externalId || null;
      }

      if (req.body.effectiveFrom !== undefined) {
        const check = parseStrictDate(req.body.effectiveFrom, "Effective from");
        if (!check.valid) return fail(res, 400, check.message);
        data.effectiveFrom = dateOnly(req.body.effectiveFrom);
      }

      if (req.body.effectiveTo !== undefined) {
        if (req.body.effectiveTo) {
          const check = parseStrictDate(req.body.effectiveTo, "Effective to");
          if (!check.valid) return fail(res, 400, check.message);
        }
        data.effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
      }

      if (req.body.reason !== undefined) {
        data.reason = req.body.reason || null;
      }
      if (req.body.evidenceReference !== undefined) data.evidenceReference = String(req.body.evidenceReference || "").trim() || null;
      if (req.body.evidenceUrl !== undefined) data.evidenceUrl = String(req.body.evidenceUrl || "").trim() || null;

      const effectiveFrom = data.effectiveFrom !== undefined ? data.effectiveFrom : before.effectiveFrom;
      const effectiveTo = data.effectiveTo !== undefined ? data.effectiveTo : before.effectiveTo;

      if (effectiveTo && effectiveTo <= effectiveFrom) {
        return fail(
          res,
          400,
          "Effective end date must be after effective start date",
        );
      }

      const overlapEnd = effectiveTo || new Date("9999-12-31T00:00:00.000Z");
      const sameSchemeOverlap = await prisma.statutoryEnrollment.findFirst({
        where: buildStatutoryOverlapWhere({ employeeId: before.employeeId, scheme: before.scheme, effectiveFrom, effectiveTo, excludeId: id }),
        select: { id: true },
      });
      if (sameSchemeOverlap) return fail(res, 409, `This employee already has an overlapping ${before.scheme} assignment for the proposed effective dates.`);
      const otherScheme = before.scheme === StatutoryScheme.SSF ? StatutoryScheme.EPF : StatutoryScheme.SSF;
      const otherSchemeOverlap = await prisma.statutoryEnrollment.findFirst({
        where: buildStatutoryOverlapWhere({ employeeId: before.employeeId, scheme: otherScheme, effectiveFrom, effectiveTo, excludeId: id }),
        select: { id: true },
      });
      if (otherSchemeOverlap) return fail(res, 409, `This employee already has an overlapping ${otherScheme} assignment. Review the employee's legal scheme applicability before resubmitting.`);

      data.recordedById = before.recordedById || req.user.id;
      data.lastEditedById = req.user.id;
      data.reviewStatus = "PENDING_REVIEW";
      data.returnNotes = null;
      data.returnedAt = null;
      data.returnedById = null;
      data.submittedAt = new Date();
      const x = await prisma.statutoryEnrollment.update({
        where: {
          id,
        },
        data,
      });

      await audit(
        req,
        "STATUTORY_ENROLLMENT_UPDATED",
        "STATUTORY_ENROLLMENT",
        id,
        {
          changes: changedFields(before, x, Object.keys(data)),
        },
      );

      await writeStatutoryAudit({
        action: "ENROLLMENT_UPDATED",
        scheme: x.scheme,
        enrollmentId: x.id,
        employeeId: x.employeeId,
        performedById: req.user.id,
        oldValues: before,
        newValues: x,
        reason: req.body.reason || null,
        req,
      });

      res.json(x);
    } catch {
      fail(res, 400, "Could not update statutory enrollment");
    }
  },
);
}
