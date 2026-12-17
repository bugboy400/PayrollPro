import { handleRouteError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
// Route registrations extracted from the original server entry point.
// Keep route behavior and registration order unchanged.
export function registerGovernanceReports(app, context) {
  const {
  AccountLinkStatus,
  ApprovalStatus,
  ApprovalType,
  AttendanceApprovalStatus,
  CONFIG_CHANGE_TYPES,
  LeaveStatus,
  OvertimeStatus,
  PDFDocument,
  PasswordTokenType,
  PaymentStatus,
  PayrollStatus,
  REPORT_BUILDER_FIELDS,
  REPORT_FIELD_LABELS,
  Role,
  StatutoryEnrollmentStatus,
  TaxProfileStatus,
  allow,
  anyPermission,
  applyReportQueryFilters,
  attendanceInclude,
  audit,
  auth,
  buildPayrollRecordWhere,
  buildReportWhere,
  buildXlsx,
  calculateLeaveWorkingDays,
  changedFields,
  cleanConfigurationCorrection,
  createCorrectedConfigurationVersion,
  crypto,
  dateOnly,
  effectivePermissions,
  fail,
  fs,
  hasAllowedFileSignature,
  hasPermission,
  hashToken,
  isMakerCheckerConflict,
  nepalClockParts,
  notify,
  num,
  parseNonNegativeAmount,
  passwordHash,
  path,
  permission,
  prisma,
  randomToken,
  retireConfigurationVersion,
  root,
  security,
  sendSecurityEmail,
  upload,
  validTheme,
  validateEmail,
  validateNepalPan,
  verifySmtpConnection
  } = context;

app.get("/api/configuration-changes", auth, async (req, res) => {
  try {
    const types = [];
    for (const [type, c] of Object.entries(CONFIG_CHANGE_TYPES)) {
      if (await hasPermission(req.user.id, req.user.role, c.manage) || await hasPermission(req.user.id, req.user.role, c.review)) types.push(type);
    }
    const where = types.length ? { entityType: { in: types } } : { createdById: req.user.id };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const rows = await prisma.configurationChangeRequest.findMany({ where, orderBy: { createdAt: "desc" }, take: 200 });
    res.json(rows);
  } catch (e) { handleRouteError(res, e, "Could not load configuration change requests", req); }
});

app.post("/api/configuration-changes", auth, async (req, res) => {
  try {
    const entityType = String(req.body.entityType || "").toUpperCase();
    const config = CONFIG_CHANGE_TYPES[entityType];
    const action = String(req.body.action || "").toUpperCase();
    const entityId = num(req.body.entityId);
    const reason = String(req.body.reason || "").trim();
    if (!config || !["CORRECT", "RETIRE"].includes(action) || !Number.isInteger(entityId) || entityId <= 0 || reason.length < 8) return fail(res, 400, "Choose a supported record, correction or retirement, and provide a reason of at least eight characters.");
    if (!(await hasPermission(req.user.id, req.user.role, config.manage))) return fail(res, 403, `Permission required: ${config.manage}`);
    if (entityType === "TAX_SCHEDULE" && action !== "RETIRE") return fail(res, 400, "A verified tax schedule is corrected by creating a new complete schedule version; only retirement is requested here.");
    const proposedData = action === "CORRECT" ? cleanConfigurationCorrection(entityType, req.body.proposedData) : null;
    const existing = await prisma[config.model].findUnique({ where: { id: entityId } });
    if (!existing) return fail(res, 404, "Configuration record not found.");
    if (entityType === "TAX_SCHEDULE") {
      const scheduleRows = await prisma.taxBracket.findMany({ where: { fiscalYear: existing.fiscalYear, taxCategory: existing.taxCategory, genderCriteria: existing.genderCriteria, maritalStatusCriteria: existing.maritalStatusCriteria, scheduleVersion: existing.scheduleVersion } });
      if (!scheduleRows.length || scheduleRows.some((row) => !row.isVerified) || !scheduleRows.some((row) => row.isActive)) return fail(res, 409, "Only a currently active, fully verified tax schedule can be submitted for retirement.");
    }
    if (entityType === "OTHER_EMPLOYER_CONTRIBUTION_RULE") {
      if (!existing.isVerified) return fail(res, 409, "Only a verified employer contribution rule can be corrected or retired through configuration approval.");
      if (action === "RETIRE" && !existing.isActive) return fail(res, 409, "Only an active verified employer contribution rule can be submitted for retirement.");
    }
    if (entityType === "STATUTORY_ENROLLMENT") {
      if (!existing.reviewStatus || !["VERIFIED", "APPROVED"].includes(existing.reviewStatus)) return fail(res, 409, "Only a verified employee statutory assignment can be corrected or retired through configuration approval.");
      if (action === "RETIRE" && existing.status !== StatutoryEnrollmentStatus.APPLICABLE) return fail(res, 409, "Only an applicable verified employee statutory assignment can be submitted for retirement.");
    }
    const pending = await prisma.configurationChangeRequest.findFirst({ where: { entityType, entityId, status: "PENDING_REVIEW" } });
    if (pending) return fail(res, 409, `A change request (#${pending.id}) is already awaiting review for this record.`);
    const request = await prisma.configurationChangeRequest.create({ data: { entityType, entityId, action, reason, proposedData, createdById: req.user.id } });
    await audit(req, `CONFIGURATION_${action}_REQUESTED`, entityType, entityId, { requestId: request.id, reason });
    const reviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER] } }, select: { id: true, role: true } });
    await Promise.all(reviewers.filter((reviewer) => reviewer.id !== req.user.id).map(async (reviewer) => { if (await hasPermission(reviewer.id, reviewer.role, config.review)) await notify(reviewer.id, "Payroll configuration change awaiting review", `${entityType} #${entityId} has a new ${action.toLowerCase()} request #${request.id}.`, "CONFIGURATION_CHANGE_REVIEW"); }));
    res.status(201).json(request);
  } catch (e) { handleRouteError(res, e, "Could not create configuration change request", req); }
});

app.post("/api/configuration-changes/:id/resubmit", auth, async (req, res) => {
  try {
    const id = num(req.params.id);
    const previous = await prisma.configurationChangeRequest.findUnique({ where: { id } });
    if (!previous) return fail(res, 404, "Configuration change request not found.");
    if (!["RETURNED", "REJECTED"].includes(previous.status)) return fail(res, 409, "Only a returned or rejected request can be resubmitted.");
    if (Number(previous.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original requester can resubmit this request.");
    const priorResubmission = await prisma.configurationChangeRequest.findFirst({ where: { parentRequestId: previous.id } });
    if (priorResubmission) return fail(res, 409, `This request already has a resubmission (#${priorResubmission.id}). Continue from the latest request in the chain.`);
    const config = CONFIG_CHANGE_TYPES[previous.entityType];
    if (!config || !(await hasPermission(req.user.id, req.user.role, config.manage))) return fail(res, 403, "You do not have permission to resubmit this configuration request.");
    const reason = String(req.body.reason || "").trim();
    if (reason.length < 8) return fail(res, 400, "Provide an updated reason of at least eight characters.");
    const proposedData = previous.action === "CORRECT" ? cleanConfigurationCorrection(previous.entityType, req.body.proposedData) : null;
    const pending = await prisma.configurationChangeRequest.findFirst({ where: { entityType: previous.entityType, entityId: previous.entityId, status: "PENDING_REVIEW" } });
    if (pending) return fail(res, 409, `A change request (#${pending.id}) is already awaiting review for this record.`);
    const next = await prisma.configurationChangeRequest.create({ data: { entityType: previous.entityType, entityId: previous.entityId, action: previous.action, reason, proposedData, createdById: req.user.id, parentRequestId: previous.id } });
    await audit(req, "CONFIGURATION_CHANGE_RESUBMITTED", previous.entityType, previous.entityId, { previousRequestId: previous.id, requestId: next.id, reason });
    const reviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER] } }, select: { id: true, role: true } });
    await Promise.all(reviewers.filter((reviewer) => reviewer.id !== req.user.id).map(async (reviewer) => { if (await hasPermission(reviewer.id, reviewer.role, config.review)) await notify(reviewer.id, "Payroll configuration change resubmitted", `${previous.entityType} #${previous.entityId} has been resubmitted as request #${next.id}.`, "CONFIGURATION_CHANGE_REVIEW"); }));
    res.status(201).json(next);
  } catch (e) { handleRouteError(res, e, "Could not resubmit configuration change request", req); }
});

app.delete("/api/configuration-changes/:id", auth, async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.configurationChangeRequest.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Configuration change request not found.");
    if (!["RETURNED", "REJECTED"].includes(row.status)) return fail(res, 409, "Only returned or rejected requests can be deleted. Pending and approved requests are protected.");
    if (Number(row.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original requester can delete this request.");
    const child = await prisma.configurationChangeRequest.findFirst({ where: { parentRequestId: id } });
    if (child) return fail(res, 409, "This request has a resubmission linked to it; keep it to preserve the review history.");
    await audit(req, "CONFIGURATION_CHANGE_REQUEST_DELETED", row.entityType, row.entityId, { requestId: id, status: row.status });
    await prisma.configurationChangeRequest.delete({ where: { id } });
    res.json({ ok: true, id });
  } catch (e) { handleRouteError(res, e, "Could not delete configuration change request", req); }
});

app.post("/api/configuration-changes/:id/review", auth, async (req, res) => {
  try {
    const id = num(req.params.id);
    const decision = String(req.body.decision || "").toUpperCase();
    const notes = String(req.body.notes || "").trim();
    const request = await prisma.configurationChangeRequest.findUnique({ where: { id } });
    if (!request) return fail(res, 404, "Configuration change request not found.");
    const config = CONFIG_CHANGE_TYPES[request.entityType];
    if (!config) return fail(res, 400, "Unsupported configuration type.");
    if (!(await hasPermission(req.user.id, req.user.role, config.review))) return fail(res, 403, `Permission required: ${config.review}`);
    if (request.status !== "PENDING_REVIEW") return fail(res, 409, "This change request has already been reviewed.");
    if (isMakerCheckerConflict(req.user.id, [request.createdById])) return fail(res, 403, "Maker-checker control: the requester cannot review their own change request.");
    if (!["APPROVE", "RETURN", "REJECT"].includes(decision) || (decision !== "APPROVE" && notes.length < 8)) return fail(res, 400, "Choose approve, return or reject; return and reject require at least eight characters of notes.");
    const now = new Date();
    const result = await prisma.$transaction(async (tx) => {
      const claim = await tx.configurationChangeRequest.updateMany({
        where: { id, status: "PENDING_REVIEW" },
        data: { status: "PROCESSING" },
      });
      if (claim.count !== 1) throw new Error("This request has already been claimed or reviewed by another user.");
      let resultEntityId = null;
      if (decision === "APPROVE") {
        const changed = request.action === "CORRECT"
          ? await createCorrectedConfigurationVersion(tx, request, config, now)
          : await retireConfigurationVersion(tx, request, config, now);
        resultEntityId = changed.id;
      }
      return tx.configurationChangeRequest.update({ where: { id }, data: {
        status: decision === "APPROVE" ? "APPROVED" : decision === "RETURN" ? "RETURNED" : "REJECTED",
        reviewedById: req.user.id, reviewedAt: now, reviewerNotes: notes || null, resultEntityId,
      } });
    });
    await audit(req, `CONFIGURATION_CHANGE_${decision}`, request.entityType, request.entityId, { requestId: id, action: request.action, resultEntityId: result.resultEntityId, notes });
    await notify(request.createdById, `Configuration change ${result.status.toLowerCase()}`, `Your ${request.action.toLowerCase()} request #${id} for ${request.entityType} #${request.entityId} was ${result.status.toLowerCase()}.${result.resultEntityId ? ` New draft record: #${result.resultEntityId}.` : ""}${notes ? ` Reviewer notes: ${notes}` : ""}`, "CONFIGURATION_CHANGE");
    res.json(result);
  } catch (e) { handleRouteError(res, e, "Could not review configuration change request", req); }
});

app.get("/api/users", auth, allow(Role.ADMIN), async (_req, res) => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        activatedAt: true,
        createdAt: true,
        employee: {
          select: {
            id: true,
            employeeCode: true,
            firstName: true,
            lastName: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    res.json(users);
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not load users");
  }
});

app.get("/api/users/linkable-employees", auth, allow(Role.ADMIN), async (_req, res) => {
  try {
    const linked = await prisma.user.findMany({ where: { employeeId: { not: null } }, select: { employeeId: true } });
    const linkedIds = linked.map((row) => row.employeeId);
    const rows = await prisma.employee.findMany({ where: { id: { notIn: linkedIds } }, select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }] });
    res.json(rows);
  } catch (error) { logger.error(error); fail(res, 500, "Could not load unlinked employees"); }
});

app.post("/api/users", auth, allow(Role.ADMIN), async (req, res) => {
  try {
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();

    const role = String(req.body.role || "").trim();
    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) return fail(res, 400, emailCheck.message);

    const allowedRoles = [Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER];
    const employeeId = req.body.employeeId == null || req.body.employeeId === "" ? null : Number(req.body.employeeId);
    if (employeeId !== null && (!Number.isInteger(employeeId) || employeeId <= 0)) return fail(res, 400, "Select a valid employee record.");
    if (employeeId !== null) {
      const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true } });
      if (!employee) return fail(res, 404, "Selected employee record was not found.");
      const linked = await prisma.user.findUnique({ where: { employeeId }, select: { id: true } });
      if (linked) return fail(res, 409, "This employee is already linked to another user account.");
    }

    if (!email || !role) {
      return fail(res, 400, "Email and role are required");
    }

    if (!allowedRoles.includes(role)) {
      return fail(
        res,
        400,
        "Only Admin, HR, and Payroll Manager accounts can be created here",
      );
    }

    const limits = await prisma.accountLimit.upsert({
      where: {
        id: 1,
      },
      update: {},
      create: {
        id: 1,
        maxAdmins: 3,
        maxHr: 10,
        maxPayrollManagers: 5,
      },
    });

    const roleLimit = {
      [Role.ADMIN]: limits.maxAdmins,
      [Role.HR]: limits.maxHr,
      [Role.PAYROLL_MANAGER]: limits.maxPayrollManagers,
    }[role];

    const activeCount = await prisma.user.count({
      where: {
        role,
        isActive: true,
      },
    });

    if (activeCount >= roleLimit) {
      return fail(
        res,
        409,
        `${role.replace(
          "_",
          " ",
        )} account limit reached (${activeCount}/${roleLimit})`,
      );
    }

    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true, isActive: true, role: true },
    });

    if (existingUser) {
      return fail(
        res,
        409,
        existingUser.isActive
          ? "An account with this email already exists"
          : "An account with this email already exists but is inactive",
      );
    }

    const raw = randomToken();

    const hash = await passwordHash(crypto.randomBytes(24).toString("hex"));

    const user = await prisma.user.create({
      data: {
        employeeId,
        email,
        passwordHash: hash,
        role,
        mustChangePassword: true,
      },
    });

    const tokenHash = hashToken(raw);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        type: PasswordTokenType.ACTIVATION,
      },
    });

    await audit(req, "ACCOUNT_CREATED", "USER", user.id, {
      role,
      accountType: employeeId ? "LINKED_EMPLOYEE_ACCOUNT" : "SYSTEM_ACCOUNT", employeeId,
    });

    await notify(
      user.id,
      "Account created",
      "Your PayrollPro account was created. Use the secure activation link to set your password.",
      "SECURITY",
    );

    const activationUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${raw}`;

    await sendSecurityEmail({
      to: user.email,
      subject: "Your PayrollPro account",
      html: `
          <p>Your PayrollPro account has been created.</p>
          <p><strong>Role:</strong> ${role.replace("_", " ")}</p>
          <p><a href="${activationUrl}">Activate your account and set your password</a></p>
          <p>This link expires in 24 hours.</p>
        `,
    }).catch(() => {});

    res.status(201).json({
      id: user.id,
      email: user.email,
      role: user.role,
      isActive: user.isActive,
      employee: null,
      activationToken: process.env.NODE_ENV === "production" ? undefined : raw,
    });
  } catch (e) {
    logger.error(e);

    fail(
      res,
      400,
      e.code === "P2002"
        ? "An account with this email already exists"
        : "Could not create account",
    );
  }
});

app.patch(
  "/api/users/:id/status",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const id = num(req.params.id);
      const active = Boolean(req.body.isActive);

      const target = await prisma.user.findUnique({
        where: {
          id,
        },
      });

      if (!target) {
        return fail(res, 404, "User not found");
      }

      if (target.role === Role.ADMIN && req.user.id !== target.id) {
        return fail(res, 403, "Only the same Admin can manage this account");
      }

      if (req.user.role === Role.HR && target.role !== Role.EMPLOYEE) {
        return fail(res, 403, "HR can only manage employee accounts");
      }

      const user = await prisma.user.update({
        where: {
          id,
        },
        data: {
          isActive: active,
        },
        select: {
          id: true,
          email: true,
          role: true,
          isActive: true,
        },
      });

      await audit(
        req,
        active ? "ACCOUNT_REACTIVATED" : "ACCOUNT_DEACTIVATED",
        "USER",
        id,
        {
          role: target.role,
        },
      );

      await security(
        req,
        id,
        active ? "ACCOUNT_REACTIVATED" : "ACCOUNT_DEACTIVATED",
        {
          actor: req.user.id,
        },
      );

      await notify(
        id,
        active ? "Account reactivated" : "Account deactivated",
        active
          ? "Your PayrollPro account has been reactivated."
          : "Your PayrollPro account has been deactivated.",
        "SECURITY",
      );

      res.json(user);
    } catch {
      fail(res, 400, "Could not update account");
    }
  },
);

app.patch("/api/users/:id/email", auth, allow(Role.ADMIN), async (req, res) => {
  try {
    const id = num(req.params.id);
    const check = validateEmail(req.body.email);
    if (!check.valid) return fail(res, 400, check.message);
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) return fail(res, 404, "User not found");
    if (target.email.toLowerCase() === check.value) return fail(res, 400, "The new email address is the same as the current address.");
    const duplicateUser = await prisma.user.findFirst({ where: { id: { not: id }, email: { equals: check.value, mode: "insensitive" } }, select: { id: true } });
    const duplicateEmployee = await prisma.employee.findFirst({ where: { email: { equals: check.value, mode: "insensitive" }, ...(target.employeeId ? { id: { not: target.employeeId } } : {}) }, select: { id: true } });
    if (duplicateUser || duplicateEmployee) return fail(res, 409, "That email address is already used by another account or employee.");
    const raw = randomToken();
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { email: check.value, isActive: false, activatedAt: null, mustChangePassword: true } });
      if (target.employeeId) await tx.employee.update({ where: { id: target.employeeId }, data: { email: check.value } });
      await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.passwordResetToken.updateMany({ where: { userId: id, type: PasswordTokenType.ACTIVATION, usedAt: null }, data: { usedAt: new Date() } });
      await tx.passwordResetToken.create({ data: { userId: id, tokenHash: hashToken(raw), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), type: PasswordTokenType.ACTIVATION } });
    });
    const activationUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${raw}`;
    await sendSecurityEmail({ to: check.value, subject: "Verify your updated PayrollPro email", html: `<p>Your PayrollPro account email was changed by an administrator.</p><p><a href="${activationUrl}">Verify this email and reactivate your account</a></p><p>This link expires in 24 hours.</p>` });
    await audit(req, "USER_EMAIL_CHANGED", "USER", id, { oldEmail: target.email, newEmail: check.value });
    res.json({ message: "Email updated. The account is inactive until the new email address is verified.", email: check.value, isActive: false, emailVerified: false });
  } catch (e) { logger.error(e); fail(res, 400, "Could not update account email. Check email delivery settings and try again."); }
});

app.post("/api/users/:id/resend-activation", auth, allow(Role.ADMIN), async (req, res) => {
  try {
    const id = num(req.params.id);
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) return fail(res, 404, "User not found");
    if (target.activatedAt) return fail(res, 409, "This email has already been verified.");
    const raw = randomToken();
    await prisma.$transaction(async (tx) => {
      await tx.passwordResetToken.updateMany({ where: { userId: id, type: PasswordTokenType.ACTIVATION, usedAt: null }, data: { usedAt: new Date() } });
      await tx.passwordResetToken.create({ data: { userId: id, tokenHash: hashToken(raw), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), type: PasswordTokenType.ACTIVATION } });
    });
    const activationUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${raw}`;
    await sendSecurityEmail({ to: target.email, subject: "Verify your PayrollPro email", html: `<p>Please verify your email address and activate your PayrollPro account.</p><p><a href="${activationUrl}">Verify email and activate account</a></p><p>This link expires in 24 hours. If you did not expect this email, contact your administrator.</p>` });
    await audit(req, "EMAIL_ACTIVATION_RESENT", "USER", id, {});
    res.json({ message: "A new email verification and activation link has been sent." });
  } catch (e) { logger.error(e); fail(res, 400, "Could not resend activation email. Check email delivery settings."); }
});

app.post(
  "/api/users/:id/force-password-reset",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const target = await prisma.user.findUnique({
        where: {
          id,
        },
      });

      if (!target) {
        return fail(res, 404, "User not found");
      }

      await prisma.user.update({
        where: {
          id,
        },
        data: {
          mustChangePassword: true,
        },
      });

      await audit(req, "ADMIN_FORCED_PASSWORD_RESET", "USER", id, {
        targetRole: target.role,
      });

      await security(req, id, "ADMIN_FORCED_PASSWORD_RESET", {
        actor: req.user.id,
      });

      await notify(
        id,
        "Security alert",
        "An administrator requires you to change your PayrollPro password at your next sign-in.",
        "SECURITY",
      );

      res.json({
        message: "Password change required at next sign-in",
      });
    } catch {
      fail(res, 400, "Could not force password reset");
    }
  },
);

app.get(
  "/api/reports/payroll.csv",
  auth,
  allow(Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER),
  anyPermission("REPORT_EXPORT", "ANALYTICS_VIEW"),
  async (req, res) => {
    try {
      const year = num(req.query.year);

      const month = num(req.query.month);

      const period = await prisma.payrollPeriod.findUnique({
        where: {
          year_month: {
            year,
            month,
          },
        },
        include: {
          records: {
            include: {
              employee: true,
              adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } },
            },
          },
        },
      });

      if (!period) {
        return fail(res, 404, "Payroll period not found");
      }

      const rows = [
        [
          "Employee Code",
          "Employee Name",
          "Basic",
          "Allowances",
          "Overtime",
          "Unpaid Leave Deduction",
          "Gross",
          "Employee SSF",
          "Employee PF",
          "Tax",
          "Other Deductions",
          "Original Net",
          "Approved Adjustments",
          "Adjusted Net",
          "Employer SSF",
          "Employer PF",
          "Status",
        ],
      ];

      for (const r of period.records) {
        rows.push([
          r.employee.employeeCode,
          `${r.employee.firstName} ${r.employee.lastName}`,
          r.basic,
          r.allowances,
          r.overtime,
          r.unpaidLeaveDeduction,
          r.gross,
          r.employeeSSF,
          r.employeePF,
          r.tax,
          r.otherDeductions,
          r.net,
          r.adjustments.reduce((sum, item) => sum + Number(item.impactAmount || 0), 0),
          Math.max(0, Number(r.net) + r.adjustments.reduce((sum, item) => sum + Number(item.impactAmount || 0), 0)),
          r.employerSSF,
          r.employerPF,
          period.status,
        ]);
      }

      const csv = rows
        .map((row) => row.map((v) => {
          let value = String(v ?? "");
          if (/^[\s]*[=+\-@]/.test(value)) value = `'${value}`;
          return `"${value.replaceAll('"', '""')}"`;
        }).join(","))
        .join("\r\n");

      res.setHeader("Content-Type", "text/csv; charset=utf-8");

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="payroll-${year}-${String(month).padStart(
          2,
          "0",
        )}.csv"`,
      );

      res.send(`\uFEFF${csv}`);
    } catch (e) {
      logger.error(e);
      fail(res, 500, "Could not export payroll");
    }
  },
);

app.use("/api/performance", auth, (_req, res) => fail(res, 410, "The Performance module has been retired."));

app.get("/api/reports/assignees", auth, permission("REPORT_ASSIGN"), async (_req, res) => {
  try {
    const users = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, email: true, role: true, employeeId: true },
      orderBy: { email: "asc" },
    });
    res.json(users);
  } catch {
    fail(res, 500, "Could not load report assignees");
  }
});

app.get("/api/admin/email/status", auth, permission("SECURITY_SETTINGS_MANAGE"), async (_req, res) => {
  res.json({ configured: Boolean(process.env.SMTP_HOST && (process.env.SMTP_FROM || process.env.SMTP_USER)), host: process.env.SMTP_HOST || null, port: Number(process.env.SMTP_PORT || 587), secure: String(process.env.SMTP_SECURE || "false") === "true", senderConfigured: Boolean(process.env.SMTP_FROM || process.env.SMTP_USER), authenticationConfigured: Boolean(process.env.SMTP_USER && process.env.SMTP_PASSWORD), deliveryModel: "database-claimed at-least-once delivery; stable Message-ID per notification" });
});

app.post("/api/admin/email/test", auth, permission("SECURITY_SETTINGS_MANAGE"), async (req, res) => {
  try {
    if (!process.env.SMTP_HOST) return fail(res, 409, "SMTP_HOST is not configured in the backend environment");
    await verifySmtpConnection();
    const to = req.user.email;
    await sendSecurityEmail({ to, subject: "PayrollPro SMTP test", html: `<div style="font-family:Arial,sans-serif"><h2>PayrollPro SMTP test successful</h2><p>This message confirms that the configured SMTP transport accepted a test email for ${String(to).replace(/[&<>"']/g, "") }.</p><p>This test does not guarantee delivery to the recipient inbox; check spam/quarantine and provider logs.</p></div>` });
    await audit(req, "SMTP_TEST_EMAIL_SENT", "EMAIL_CONFIGURATION", req.user.id, { recipient: to });
    res.json({ success: true, recipient: to, message: "SMTP connection verified and test message accepted by the configured SMTP server" });
  } catch (e) { logger.error("SMTP test failed:", e.message); fail(res, 502, e.message || "SMTP test failed"); }
});

app.get("/api/reports/builder/metadata", auth, anyPermission("ANALYTICS_VIEW", "REPORT_EXPORT"), async (_req, res) => {
  res.json({ datasets: Object.entries(REPORT_BUILDER_FIELDS).map(([id, fields]) => ({ id, label: ({ payroll: "Payroll Register", employees: "Employee Directory", payments: "Payment Register", deductions: "Employee Deductions" })[id], fields: fields.map((key) => ({ key, label: REPORT_FIELD_LABELS[key] || key })) })), formats: ["csv", "xlsx", "pdf"], maxRows: 5000 });
});

app.post("/api/reports/builder/export", auth, permission("REPORT_EXPORT"), async (req, res) => {
  try {
    const dataset = String(req.body.dataset || "payroll").toLowerCase();
    const allowed = REPORT_BUILDER_FIELDS[dataset];
    if (!allowed) return fail(res, 400, "Choose a supported report dataset");
    if (dataset === "employees" && !(await hasPermission(req.user.id, req.user.role, "EMPLOYEE_VIEW"))) return fail(res, 403, "Employee directory export permission is required");
    const format = String(req.body.format || "xlsx").toLowerCase();
    if (!["csv", "xlsx", "pdf"].includes(format)) return fail(res, 400, "Choose CSV, Excel or PDF format");
    const columns = Array.isArray(req.body.columns) && req.body.columns.length ? req.body.columns : allowed;
    if (!columns.every((column) => allowed.includes(column))) return fail(res, 400, "The report contains an unsupported column");
    const search = String(req.body.search || "").trim().toLowerCase();
    const periodFrom = String(req.body.periodFrom || "").trim(), periodTo = String(req.body.periodTo || "").trim();
    const validPeriod = (value) => !value || /^20\d{2}-(0[1-9]|1[0-2])$/.test(value);
    if (!validPeriod(periodFrom) || !validPeriod(periodTo) || (periodFrom && periodTo && periodFrom > periodTo)) return fail(res, 400, "Use a valid payroll period range (YYYY-MM)");
    const payrollScope = buildPayrollRecordWhere({ role: req.user.role, employeeId: req.user.employeeId });
    const staff = req.user.role !== Role.EMPLOYEE;
    let rows = [];
    if (dataset === "payroll") {
      const records = await prisma.payrollRecord.findMany({ where: { ...payrollScope, ...(req.body.status ? { period: { is: { status: String(req.body.status) } } } : {}) }, include: { employee: { include: { department: true, branch: true } }, period: true, adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } } }, orderBy: [{ period: { year: "desc" } }, { period: { month: "desc" } }], take: 5000 });
      rows = records.map((r) => ({ employeeCode: r.employee.employeeCode, employeeName: `${r.employee.firstName} ${r.employee.lastName}`, department: r.employee.department?.name || "", branch: r.employee.branch?.name || "", period: `${r.period.year}-${String(r.period.month).padStart(2,"0")}`, status: r.period.status, gross: Number(r.gross), tax: Number(r.tax), employeeSSF: Number(r.employeeSSF), employeePF: Number(r.employeePF), otherDeductions: Number(r.otherDeductions), approvedAdjustments: r.adjustments.reduce((sum,x) => sum + Number(x.impactAmount || 0),0), adjustedNet: Math.max(0, Number(r.net) + r.adjustments.reduce((sum,x) => sum + Number(x.impactAmount || 0),0)) }));
    } else if (dataset === "employees") {
      const employees = await prisma.employee.findMany({ where: staff ? {} : { id: req.user.employeeId || -1 }, include: { department: true, branch: true, designation: true }, orderBy: { employeeCode: "asc" }, take: 5000 });
      rows = employees.map((e) => ({ employeeCode: e.employeeCode, employeeName: `${e.firstName} ${e.lastName}`, email: e.email, department: e.department?.name || "", branch: e.branch?.name || "", designation: e.designation?.title || "", status: e.status, joiningDate: e.joiningDate.toISOString().slice(0,10) }));
    } else if (dataset === "payments") {
      const payments = await prisma.paymentRecord.findMany({ where: staff ? {} : { payrollRecord: { employeeId: req.user.employeeId || -1 } }, include: { payrollRecord: { include: { employee: true, period: true } } }, orderBy: { paymentDate: "desc" }, take: 5000 });
      rows = payments.map((p) => ({ employeeCode: p.payrollRecord.employee.employeeCode, employeeName: `${p.payrollRecord.employee.firstName} ${p.payrollRecord.employee.lastName}`, period: `${p.payrollRecord.period.year}-${String(p.payrollRecord.period.month).padStart(2,"0")}`, paymentDate: p.paymentDate.toISOString().slice(0,10), amount: Number(p.amount), method: p.method, status: p.status, transactionRef: p.transactionRef || "" }));
    } else {
      const lines = await prisma.payrollRecordDeduction.findMany({ where: staff ? {} : { payrollRecord: { employeeId: req.user.employeeId || -1 } }, include: { rule: true, payrollRecord: { include: { employee: true, period: true } } }, orderBy: { createdAt: "desc" }, take: 5000 });
      rows = lines.map((line) => ({ employeeCode: line.payrollRecord.employee.employeeCode, employeeName: `${line.payrollRecord.employee.firstName} ${line.payrollRecord.employee.lastName}`, period: `${line.payrollRecord.period.year}-${String(line.payrollRecord.period.month).padStart(2,"0")}`, deductionName: line.name, amount: Number(line.amount), ruleCode: line.recoveryAdjustmentId ? `RECOVERY-${line.recoveryAdjustmentId}` : (line.rule?.code || "Historical") }));
    }
    rows = rows.filter((row) => (!periodFrom || !row.period || row.period >= periodFrom) && (!periodTo || !row.period || row.period <= periodTo) && (!req.body.branch || row.branch === String(req.body.branch)) && (!req.body.department || row.department === String(req.body.department)) && (!search || Object.values(row).some((value) => String(value ?? "").toLowerCase().includes(search))));
    const headers = columns.map((key) => REPORT_FIELD_LABELS[key] || key);
    const values = rows.map((row) => columns.map((key) => row[key] ?? ""));
    const filename = `payrollpro-${dataset}-report-${new Date().toISOString().slice(0,10)}`;
    if (format === "csv") {
      const safe = (value) => { let v = String(value ?? ""); if (/^[\s]*[=+\-@]/.test(v)) v = `'${v}`; return `"${v.replace(/"/g,'""')}"`; };
      res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename="${filename}.csv"`); return res.send(`\uFEFF${[headers.map(safe).join(","), ...values.map((r) => r.map(safe).join(","))].join("\r\n")}`);
    }
    if (format === "xlsx") {
      const workbook = buildXlsx({ headers, rows: values, sheetName: `${dataset} report` });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); res.setHeader("Content-Disposition", `attachment; filename="${filename}.xlsx"`); return res.send(workbook);
    }
    if (values.length > 1500) return fail(res, 400, "PDF exports are limited to 1,500 rows. Use Excel for larger reports.");
    res.setHeader("Content-Type", "application/pdf"); res.setHeader("Content-Disposition", `attachment; filename="${filename}.pdf"`);
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 28 }); doc.pipe(res); doc.fontSize(15).text(`PayrollPro ${dataset} report`, { continued: false }); doc.moveDown(0.3).fontSize(7).text(`Generated ${new Date().toISOString()} · ${values.length} rows`); doc.moveDown();
    const line = (row) => row.map((v) => String(v ?? "").replace(/\s+/g," ").slice(0, 34)).join("  |  ");
    doc.font("Helvetica-Bold").fontSize(7).text(line(headers), { continued: false }); doc.moveDown(0.25); doc.font("Helvetica");
    for (const row of values) { if (doc.y > 540) doc.addPage(); doc.fontSize(6.5).text(line(row), { continued: false }); }
    doc.end();
  } catch (e) { logger.error("Report builder export:", e); if (!res.headersSent) handleRouteError(res, e, "Could not export report", req); else res.end(); }
});

app.get("/api/reports/concerns/export.csv", auth, permission("REPORT_EXPORT"), async (req, res) => {
  try {
    const canViewAllReports = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ALL");
    const hasAssignedAccess = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ASSIGNED") || await hasPermission(req.user.id, req.user.role, "REPORT_UPDATE") || await hasPermission(req.user.id, req.user.role, "REPORT_ASSIGN") || await hasPermission(req.user.id, req.user.role, "REPORT_RESOLVE") || await hasPermission(req.user.id, req.user.role, "REPORT_CLOSE");
    const where = applyReportQueryFilters(buildReportWhere({ role: req.user.role, userId: req.user.id, canViewAllReports, hasAssignedAccess, query: req.query.q }), req.query);
    const rows = await prisma.report.findMany({ where, include: { reporter: { select: { email: true } }, assignedTo: { select: { email: true } } }, orderBy: { createdAt: "desc" }, take: 5000 });
    const fields = ["reportCode", "category", "subject", "priority", "status", "reporterEmail", "assignedToEmail", "createdAt", "updatedAt", "isConfidential"];
    const escapeCsv = (value) => {
      let text = String(value ?? "");
      if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const lines = [fields.join(","), ...rows.map((row) => [row.reportCode, row.category, row.subject, row.priority, row.status, row.reporter?.email, row.assignedTo?.email, row.createdAt.toISOString(), row.updatedAt.toISOString(), row.isConfidential].map(escapeCsv).join(","))];
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="payrollpro-concerns.csv"');
    res.send(`\uFEFF${lines.join("\r\n")}`);
  } catch (e) { handleRouteError(res, e, "Could not export concerns", req); }
});

app.get("/api/reports/concerns", auth, anyPermission("REPORT_CREATE", "REPORT_VIEW_OWN", "REPORT_VIEW_ASSIGNED", "REPORT_VIEW_ALL", "REPORT_COMMENT", "REPORT_UPDATE", "REPORT_ASSIGN", "REPORT_RESOLVE", "REPORT_CLOSE"), async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();

    const canViewAllReports = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ALL");
    const hasAssignedAccess = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ASSIGNED") || await hasPermission(req.user.id, req.user.role, "REPORT_UPDATE") || await hasPermission(req.user.id, req.user.role, "REPORT_ASSIGN") || await hasPermission(req.user.id, req.user.role, "REPORT_RESOLVE") || await hasPermission(req.user.id, req.user.role, "REPORT_CLOSE");
    const where = applyReportQueryFilters(buildReportWhere({
      role: req.user.role,
      userId: req.user.id,
      canViewAllReports,
      hasAssignedAccess,
      query: q,
    }), req.query);
    const page = Math.max(1, Math.min(10000, num(req.query.page) || 1));
    const pageSize = Math.max(1, Math.min(200, num(req.query.pageSize) || 100));

    const [rows, total] = await Promise.all([prisma.report.findMany({
      where,
      include: {
        reporter: {
          select: {
            id: true,
            email: true,
            role: true,
            employee: {
              select: {
                employeeCode: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
        relatedEmployee: {
          select: {
            id: true,
            employeeCode: true,
            firstName: true,
            lastName: true,
          },
        },
        relatedDepartment: {
          select: {
            id: true,
            name: true,
          },
        },
        assignedTo: {
          select: {
            id: true,
            email: true,
            role: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }), prisma.report.count({ where })]);

    res.json({ rows, page, pageSize, total, totalPages: Math.ceil(total / pageSize) });
  } catch (e) {
    handleRouteError(res, e, "Could not load reports", req);
  }
});

app.post("/api/reports/concerns", auth, permission("REPORT_CREATE"), async (req, res) => {
  try {
    const {
      category,
      subject,
      description,
      relatedEmployeeId,
      relatedDepartmentId,
      priority = "NORMAL",
      isConfidential = false,
      attachmentUrl,
    } = req.body;

    if (!category || !subject || !description) {
      return fail(res, 400, "Category, subject and description are required");
    }

    const reportCode =
      "RP-" + new Date().getFullYear() + "-" + String(Date.now()).slice(-6);

    const relatedEmployee = relatedEmployeeId ? num(relatedEmployeeId) : null;

    const r = await prisma.report.create({
      data: {
        reportCode,
        reporterId: req.user.id,
        relatedEmployeeId: relatedEmployee || null,
        relatedDepartmentId: relatedDepartmentId
          ? num(relatedDepartmentId)
          : null,
        category: String(category),
        subject: String(subject),
        description: String(description),
        priority: String(priority),
        isConfidential: Boolean(isConfidential),
        attachmentUrl: attachmentUrl || null,
        updates: {
          create: {
            userId: req.user.id,
            message: "Report submitted",
            status: "SUBMITTED",
            isInternal: false,
          },
        },
      },
      include: {
        reporter: {
          select: {
            email: true,
            employee: {
              select: {
                employeeCode: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    const managers = await prisma.user.findMany({
      where: {
        role: {
          in: [Role.ADMIN, Role.HR],
        },
        isActive: true,
      },
      select: {
        id: true,
      },
    });

    for (const m of managers) {
      await notify(
        m.id,
        "New employee report",
        `${r.reportCode}: ${r.subject}`,
        "REPORT",
      );
    }

    await audit(req, "REPORT_SUBMITTED", "REPORT", r.id, {
      category: r.category,
      priority: r.priority,
      confidential: r.isConfidential,
    });

    res.status(201).json(r);
  } catch (e) {
    logger.error(e);
    fail(res, 400, "Could not submit report");
  }
});

app.get("/api/reports/concerns/:id", auth, anyPermission("REPORT_VIEW_OWN", "REPORT_VIEW_ASSIGNED", "REPORT_VIEW_ALL", "REPORT_CREATE", "REPORT_COMMENT", "REPORT_UPDATE", "REPORT_ASSIGN", "REPORT_RESOLVE", "REPORT_CLOSE"), async (req, res) => {
  try {
    const r = await prisma.report.findUnique({
      where: {
        id: num(req.params.id),
      },
      include: {
        reporter: {
          select: {
            id: true,
            email: true,
            role: true,
            employee: {
              select: {
                employeeCode: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
        relatedEmployee: true,
        relatedDepartment: true,
        assignedTo: {
          select: {
            id: true,
            email: true,
            role: true,
          },
        },
        assignmentHistory: [Role.ADMIN, Role.HR].includes(req.user.role) ? {
          orderBy: { createdAt: "asc" },
          include: { changedBy: { select: { id: true, email: true, role: true } } },
        } : false,
        updates: {
          where: req.user.role === Role.EMPLOYEE ? { isInternal: false } : {},
          orderBy: {
            createdAt: "asc",
          },
          include: {
            user: {
              select: {
                email: true,
                role: true,
              },
            },
          },
        },
      },
    });

    if (!r) {
      return fail(res, 404, "Report not found");
    }

    if (req.user.role === Role.EMPLOYEE && r.reporterId !== req.user.id) {
      const canViewAll = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ALL");
      const canViewAssigned = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ASSIGNED") || await hasPermission(req.user.id, req.user.role, "REPORT_UPDATE") || await hasPermission(req.user.id, req.user.role, "REPORT_ASSIGN") || await hasPermission(req.user.id, req.user.role, "REPORT_RESOLVE") || await hasPermission(req.user.id, req.user.role, "REPORT_CLOSE");
      if (!canViewAll && !(canViewAssigned && r.assignedToId === req.user.id)) {
        return fail(res, 403, "Own or assigned reports only");
      }
    }

    if (r.isConfidential && ![Role.ADMIN, Role.HR].includes(req.user.role) && r.reporterId !== req.user.id) {
      return fail(res, 403, "Confidential report restricted");
    }

    res.json(r);
  } catch {
    fail(res, 500, "Could not load report");
  }
});

app.patch(
  "/api/reports/concerns/:id",
  auth,
  anyPermission("REPORT_UPDATE", "REPORT_RESOLVE", "REPORT_CLOSE", "REPORT_ASSIGN"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const before = await prisma.report.findUnique({
        where: {
          id,
        },
      });

      if (!before) {
        return fail(res, 404, "Report not found");
      }
      const requestedStatus = req.body.status === undefined ? null : String(req.body.status).toUpperCase();
      const isTerminal = ["RESOLVED", "REJECTED", "CLOSED"].includes(String(before.status).toUpperCase());
      const reviewRole = [Role.ADMIN, Role.HR].includes(req.user.role);
      const canResolve = reviewRole && await hasPermission(req.user.id, req.user.role, "REPORT_RESOLVE");
      const canClose = reviewRole && await hasPermission(req.user.id, req.user.role, "REPORT_CLOSE");
      const reason = String(req.body.message || "").trim();
      if (isTerminal) {
        const validReopen = req.user.role === Role.ADMIN && requestedStatus === "REOPENED" && reason.length >= 5;
        if (!validReopen) return fail(res, 409, "This report is finalized. Only an Admin may reopen it with a documented reason.");
        if (req.body.assignedToId !== undefined || req.body.priority !== undefined) return fail(res, 409, "Reopen the report first; assignment and priority cannot be changed in the same action.");
      }
      if (["RESOLVED", "REJECTED"].includes(requestedStatus) && !canResolve) return fail(res, 403, "Only an authorized HR reviewer or Admin may resolve or reject a report");
      if (requestedStatus === "CLOSED" && !canClose) return fail(res, 403, "Only an authorized HR reviewer or Admin may close a report");
      if (["RESOLVED", "REJECTED", "CLOSED"].includes(requestedStatus || "") && reason.length < 5) return fail(res, 400, "Provide a documented reason before finalizing this report");
      if (requestedStatus && requestedStatus !== before.status && reason.length < 5) return fail(res, 400, "Add an investigation note of at least five characters for every workflow status change.");
      if (req.body.assignedToId !== undefined && (!reviewRole || !(await hasPermission(req.user.id, req.user.role, "REPORT_ASSIGN")))) return fail(res, 403, "Only authorized HR reviewers and Admin may assign reports");
      if (req.body.assignedToId !== undefined && (req.body.assignedToId ? num(req.body.assignedToId) : null) !== before.assignedToId && String(req.body.assignmentReason || req.body.message || "").trim().length < 5) return fail(res, 400, "Provide a reason of at least 5 characters for every assignment change");
      if (req.body.assignedToId) {
        const assignee = await prisma.user.findUnique({ where: { id: num(req.body.assignedToId) }, select: { id: true, isActive: true } });
        if (!assignee?.isActive) return fail(res, 400, "The selected investigator does not exist or is inactive");
      }
      if (before.isConfidential && ![Role.ADMIN, Role.HR].includes(req.user.role) && before.reporterId !== req.user.id) {
        return fail(res, 403, "Confidential report restricted");
      }
      if (req.user.role === Role.EMPLOYEE) {
        const canViewAll = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ALL");
        const canViewAssigned = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ASSIGNED") ||
          await hasPermission(req.user.id, req.user.role, "REPORT_UPDATE") ||
          await hasPermission(req.user.id, req.user.role, "REPORT_ASSIGN") ||
          await hasPermission(req.user.id, req.user.role, "REPORT_RESOLVE") ||
          await hasPermission(req.user.id, req.user.role, "REPORT_CLOSE");
        if (before.reporterId !== req.user.id && !canViewAll && !(canViewAssigned && before.assignedToId === req.user.id)) {
          return fail(res, 403, "Own or assigned reports only");
        }
      }

      const data = {};
      const allowedStatuses = ["SUBMITTED", "ACKNOWLEDGED", "UNDER_REVIEW", "INVESTIGATING", "RESOLVED", "REJECTED", "CLOSED", "REOPENED"];
      if (requestedStatus && !allowedStatuses.includes(requestedStatus)) return fail(res, 400, "Invalid report status");
      if (requestedStatus && !reviewRole) return fail(res, 403, "Only HR reviewers and Admin may change report workflow status");

      for (const k of ["status", "priority", "assignedToId"]) {
        if (req.body[k] !== undefined) {
          data[k] =
            k === "assignedToId"
              ? req.body[k]
                ? num(req.body[k])
                : null
              : String(req.body[k]);
        }
      }

      const r = await prisma.$transaction(async (tx) => {
        const x = await tx.report.update({
          where: {
            id,
          },
          data,
        });

        if (req.body.assignedToId !== undefined && x.assignedToId !== before.assignedToId) {
          await tx.reportAssignmentHistory.create({ data: {
            reportId: id, changedById: req.user.id,
            previousUserId: before.assignedToId, newUserId: x.assignedToId,
            reason: String(req.body.assignmentReason || req.body.message || "").trim(),
          } });
        }

        if (req.body.message) {
          await tx.reportUpdate.create({
            data: {
              reportId: id,
              userId: req.user.id,
              status: x.status,
              message: String(req.body.message),
              isInternal: Boolean(req.body.isInternal),
            },
          });
        }

        return x;
      });

      await audit(req, "REPORT_UPDATED", "REPORT", id, {
        changes: changedFields(before, r, [
          "status",
          "priority",
          "assignedToId",
        ]),
      });

      await notify(
        before.reporterId,
        "Report updated",
        `${before.reportCode} has been updated. Status: ${r.status}`,
        "REPORT",
      );

      res.json(r);
    } catch {
      fail(res, 400, "Could not update report");
    }
  },
);

app.post("/api/reports/concerns/:id/comments", auth, permission("REPORT_COMMENT"), async (req, res) => {
  try {
    const r = await prisma.report.findUnique({
      where: {
        id: num(req.params.id),
      },
    });

    if (!r) {
      return fail(res, 404, "Report not found");
    }

    if (r.isConfidential && ![Role.ADMIN, Role.HR].includes(req.user.role) && r.reporterId !== req.user.id) {
      return fail(res, 403, "Confidential report restricted");
    }
    if (req.user.role === Role.EMPLOYEE && r.reporterId !== req.user.id) {
      const canViewAll = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ALL");
      const canViewAssigned = await hasPermission(req.user.id, req.user.role, "REPORT_VIEW_ASSIGNED") ||
        await hasPermission(req.user.id, req.user.role, "REPORT_UPDATE") ||
        await hasPermission(req.user.id, req.user.role, "REPORT_ASSIGN") ||
        await hasPermission(req.user.id, req.user.role, "REPORT_RESOLVE") ||
        await hasPermission(req.user.id, req.user.role, "REPORT_CLOSE");
      if (!canViewAll && !(canViewAssigned && r.assignedToId === req.user.id)) {
        return fail(res, 403, "Own or assigned reports only");
      }
    }

    if (!req.body.message) {
      return fail(res, 400, "Message required");
    }

    const u = await prisma.reportUpdate.create({
      data: {
        reportId: r.id,
        userId: req.user.id,
        message: String(req.body.message),
        isInternal: Boolean(
          req.body.isInternal && req.user.role !== Role.EMPLOYEE,
        ),
        status: r.status,
      },
    });

    await audit(req, "REPORT_COMMENTED", "REPORT", r.id, {
      internal: u.isInternal,
    });

    await notify(
      r.reporterId,
      "Report update",
      `A new update was added to ${r.reportCode}.`,
      "REPORT",
    );

    res.status(201).json(u);
  } catch {
    fail(res, 400, "Could not add report update");
  }
});

app.get("/api/account-link-requests/me", auth, async (req, res) => {
  try { res.json(await prisma.accountLinkRequest.findMany({ where: { requesterId: req.user.id }, orderBy: { createdAt: "desc" }, take: 50 })); }
  catch { fail(res, 500, "Could not load your account-link requests"); }
});

app.post("/api/account-link-requests", auth, async (req, res) => {
  try {
    if (req.user.employeeId) return fail(res, 409, "Your account is already linked to an employee profile");
    const employeeCode = String(req.body.employeeCode || "").trim().toUpperCase();
    if (!employeeCode) return fail(res, 400, "Enter your employee code");
    const employee = await prisma.employee.findUnique({ where: { employeeCode }, include: { user: { select: { id: true } } } });
    if (!employee) return fail(res, 404, "No employee profile was found for that employee code");
    if (String(employee.email).toLowerCase() !== String(req.user.email).toLowerCase()) return fail(res, 403, "You can only request a link to an employee profile registered with your login email");
    if (employee.user) return fail(res, 409, "That employee profile is already linked to another login account");
    const pending = await prisma.accountLinkRequest.findFirst({ where: { requesterId: req.user.id, status: AccountLinkStatus.PENDING } });
    if (pending) return fail(res, 409, "You already have an account-link request awaiting review");
    const request = await prisma.accountLinkRequest.create({ data: { requesterId: req.user.id, employeeCode, reason: String(req.body.reason || "").trim() || null } });
    const admins = await prisma.user.findMany({ where: { role: Role.ADMIN, isActive: true }, select: { id: true } });
    await Promise.all(admins.map((a) => notify(a.id, "Employee account link request", `A user requested a link to employee code ${employeeCode}.`, "ACCOUNT_LINK")));
    await audit(req, "ACCOUNT_LINK_REQUESTED", "ACCOUNT_LINK_REQUEST", request.id, { employeeCode });
    res.status(201).json(request);
  } catch (e) { logger.error(e); fail(res, 400, "Could not submit account-link request"); }
});

app.get("/api/account-link-requests", auth, allow(Role.ADMIN), permission("ACCOUNT_LINK_REVIEW"), async (_req, res) => {
  try {
    const requests = await prisma.accountLinkRequest.findMany({ where: { status: AccountLinkStatus.PENDING }, include: { requester: { select: { id: true, email: true, role: true, employeeId: true } } }, orderBy: { createdAt: "asc" }, take: 200 });
    const employees = await prisma.employee.findMany({ where: { employeeCode: { in: requests.map((r) => r.employeeCode) } }, select: { id: true, employeeCode: true, firstName: true, middleName: true, lastName: true, email: true, status: true, department: { select: { name: true } }, designation: { select: { title: true } }, user: { select: { id: true, email: true } } } });
    const byCode = new Map(employees.map((e) => [e.employeeCode, e]));
    res.json(requests.map((r) => ({ ...r, employee: byCode.get(r.employeeCode) || null })));
  } catch { fail(res, 500, "Could not load account-link requests"); }
});

app.post("/api/account-link-requests/:id/review", auth, allow(Role.ADMIN), permission("ACCOUNT_LINK_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id), outcome = String(req.body.outcome || "").toUpperCase(), reviewReason = String(req.body.reason || "").trim();
    const request = await prisma.accountLinkRequest.findUnique({ where: { id }, include: { requester: true } });
    if (!request || request.status !== AccountLinkStatus.PENDING) return fail(res, 404, "Pending account-link request not found");
    if (request.requesterId === req.user.id) return fail(res, 403, "Another Admin must review your own account-link request");
    if (!["APPROVE", "REJECT"].includes(outcome)) return fail(res, 400, "Choose approve or reject");
    if (outcome === "REJECT" && reviewReason.length < 5) return fail(res, 400, "Provide a reason for rejection");
    const employee = outcome === "APPROVE" ? await prisma.employee.findUnique({ where: { employeeCode: request.employeeCode }, include: { user: true } }) : null;
    if (outcome === "APPROVE" && (!employee || employee.user || request.requester.employeeId || String(employee.email).toLowerCase() !== String(request.requester.email).toLowerCase())) return fail(res, 409, "The employee profile or login account is no longer eligible for linking; verify that both email addresses match");
    const updated = await prisma.$transaction(async (tx) => {
      if (outcome === "APPROVE") await tx.user.update({ where: { id: request.requesterId }, data: { employeeId: employee.id } });
      return tx.accountLinkRequest.update({ where: { id }, data: { status: outcome === "APPROVE" ? AccountLinkStatus.APPROVED : AccountLinkStatus.REJECTED, reviewedById: req.user.id, reviewReason: reviewReason || null, reviewedAt: new Date() } });
    });
    await notify(request.requesterId, outcome === "APPROVE" ? "Employee account linked" : "Account-link request declined", outcome === "APPROVE" ? `Your login is now linked to employee ${employee.employeeCode}.` : `Your account-link request was declined: ${reviewReason}`, "ACCOUNT_LINK");
    await audit(req, `ACCOUNT_LINK_${outcome}D`, "ACCOUNT_LINK_REQUEST", id, { employeeCode: request.employeeCode, requesterId: request.requesterId, reason: reviewReason || null });
    res.json(updated);
  } catch (e) { logger.error(e); fail(res, 400, "Could not review account-link request"); }
});

app.get("/api/employees/:id/tax-profile", auth, async (req, res) => {
  try {
    const employeeId = num(req.params.id);
    const own = req.user.employeeId === employeeId;
    const reviewer = [Role.ADMIN, Role.HR].includes(req.user.role) && await hasPermission(req.user.id, req.user.role, "SALARY_VIEW");
    if (!own && !reviewer) return fail(res, 403, "You may view only your own tax profile; HR/Admin access is restricted");
    const taxYear = String(req.query.taxYear || "").trim();
    const profile = await prisma.employeeTaxProfile.findFirst({ where: { employeeId, ...(taxYear ? { taxYear } : {}) }, orderBy: [{ updatedAt: "desc" }, { taxYear: "desc" }] });
    res.json(profile || null);
  } catch { fail(res, 500, "Could not load employee tax profile"); }
});

app.put("/api/employees/:id/tax-profile", auth, async (req, res) => {
  try {
    const employeeId = num(req.params.id);
    const own = req.user.employeeId === employeeId;
    const manager = [Role.ADMIN, Role.HR].includes(req.user.role) && await hasPermission(req.user.id, req.user.role, "SALARY_EDIT");
    if (!own && !manager) return fail(res, 403, "You may update only your own tax profile; HR/Admin access is restricted");
    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) return fail(res, 404, "Employee not found");
    const taxYear = String(req.body.taxYear || "").trim();
    if (!/^20\d{2}\/\d{2}$/.test(taxYear)) return fail(res, 400, "Enter the Nepali fiscal year in YYYY/YY format, e.g. 2083/84.");
    const taxCategory = String(req.body.taxCategory || "GENERAL").trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,40}$/.test(taxCategory)) return fail(res, 400, "Tax category must be a valid category code.");
    const approvedCategory = await prisma.taxBracket.findFirst({ where: { fiscalYear: taxYear, taxCategory, isActive: true, isVerified: true }, select: { id: true } });
    if (!approvedCategory) return fail(res, 400, "This tax category has no active, verified schedule for the selected fiscal year. Ask HR/Admin to verify the correct schedule first.");
    const panNumber = String(req.body.panNumber || "").trim();
    if (panNumber && !validateNepalPan(panNumber)) return fail(res, 400, "Nepal PAN must contain exactly 9 digits.");
    if (panNumber) {
      const duplicatePan = await prisma.employeeTaxProfile.findFirst({ where: { panNumber, employeeId: { not: employeeId } }, select: { id: true, employeeId: true } });
      if (duplicatePan) return fail(res, 409, "This PAN is already associated with another employee profile. Ask HR to verify the record.");
    }
    const previousTaxableIncome = Number(req.body.previousTaxableIncome || 0);
    const previousTaxWithheld = Number(req.body.previousTaxWithheld || 0);
    if (![previousTaxableIncome, previousTaxWithheld].every((v) => Number.isFinite(v) && v >= 0 && v <= 999999999999)) return fail(res, 400, "Previous income and tax withheld must be valid non-negative amounts within the supported limit");
    if (previousTaxWithheld > previousTaxableIncome) return fail(res, 400, "Tax withheld cannot exceed the declared prior taxable income. Verify the declaration before submitting.");
    const existing = await prisma.employeeTaxProfile.findUnique({ where: { employeeId_taxYear: { employeeId, taxYear } } });
    const profile = await prisma.employeeTaxProfile.upsert({
      where: { employeeId_taxYear: { employeeId, taxYear } },
      update: { panNumber: panNumber || null, taxYear, taxCategory, previousTaxableIncome, previousTaxWithheld, declarationNotes: String(req.body.declarationNotes || "").trim() || null, status: TaxProfileStatus.PENDING, reviewReason: null, verifiedById: null, verifiedAt: null },
      create: { employeeId, panNumber: panNumber || null, taxYear, taxCategory, previousTaxableIncome, previousTaxWithheld, declarationNotes: String(req.body.declarationNotes || "").trim() || null, status: TaxProfileStatus.PENDING },
    });
    await audit(req, existing ? "EMPLOYEE_TAX_PROFILE_UPDATED" : "EMPLOYEE_TAX_PROFILE_SUBMITTED", "EMPLOYEE_TAX_PROFILE", profile.id, { employeeId, taxYear, status: profile.status });
    if (own) {
      const reviewers = await prisma.user.findMany({ where: { role: { in: [Role.ADMIN, Role.HR] }, isActive: true }, select: { id: true, role: true } });
      await Promise.all(reviewers.map(async (r) => { if (r.role === Role.ADMIN || await hasPermission(r.id, r.role, "SALARY_VIEW")) await notify(r.id, "Employee tax declaration submitted", `Employee ${employee.employeeCode} submitted tax details for ${taxYear}. Review is required before payroll can use prior-employer amounts.`, "TAX_PROFILE"); }));
    }
    res.status(existing ? 200 : 201).json(profile);
  } catch (e) { logger.error(e); fail(res, 400, "Could not save employee tax profile"); }
});

app.get("/api/tax-profiles/pending", auth, permission("TAX_DECLARATIONS_REVIEW"), async (_req, res) => {
  try {
    res.json(await prisma.employeeTaxProfile.findMany({ where: { status: { in: [TaxProfileStatus.PENDING, TaxProfileStatus.REJECTED] } }, include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, email: true } } }, orderBy: { updatedAt: "asc" }, take: 500 }));
  } catch { fail(res, 500, "Could not load pending tax declarations"); }
});

app.post("/api/tax-profiles/:id/review", auth, permission("TAX_DECLARATIONS_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id), outcome = String(req.body.outcome || "").toUpperCase(), reason = String(req.body.reason || "").trim();
    const profile = await prisma.employeeTaxProfile.findUnique({ where: { id }, include: { employee: true } });
    if (!profile) return fail(res, 404, "Employee tax profile not found");
    if (req.user.employeeId === profile.employeeId) return fail(res, 403, "Another authorized reviewer must verify your own tax profile");
    if (!["VERIFY", "REJECT"].includes(outcome)) return fail(res, 400, "Choose verify or reject");
    if (outcome === "REJECT" && reason.length < 5) return fail(res, 400, "Provide a reason for rejection");
    const updated = await prisma.employeeTaxProfile.update({ where: { id }, data: { status: outcome === "VERIFY" ? TaxProfileStatus.VERIFIED : TaxProfileStatus.REJECTED, reviewReason: reason || null, verifiedById: req.user.id, verifiedAt: new Date() } });
    const employeeUser = await prisma.user.findUnique({ where: { employeeId: profile.employeeId }, select: { id: true } });
    if (employeeUser) await notify(employeeUser.id, outcome === "VERIFY" ? "Tax profile verified" : "Tax profile needs correction", outcome === "VERIFY" ? `Your tax profile for ${profile.taxYear} has been verified.` : `Your tax profile was returned for correction: ${reason}`, "TAX_PROFILE");
    await audit(req, `EMPLOYEE_TAX_PROFILE_${outcome}D`, "EMPLOYEE_TAX_PROFILE", id, { employeeId: profile.employeeId, reason });
    res.json(updated);
  } catch (e) { logger.error(e); fail(res, 400, "Could not review employee tax profile"); }
});

app.get("/api/work-queue/counts", auth, async (req, res) => {
  try {
    const role = req.user.role, perms = await effectivePermissions(req.user.id, role);
    const has = (...codes) => codes.some((code) => perms.includes(code));
    const counts = {}, tasks = [];
    tasks.push(prisma.notification.count({ where: { userId: req.user.id, isRead: false } }).then((n) => { counts.unreadNotifications = n; }));
    if (role === Role.EMPLOYEE && req.user.employeeId) {
      // Employee-owned requests are status indicators, never approval-queue tasks.
      if (has("LEAVE_VIEW", "LEAVE_REQUEST")) tasks.push(prisma.leaveRequest.count({ where: { employeeId: req.user.employeeId, status: LeaveStatus.PENDING } }).then((n) => { counts.myLeaveRequests = n; }));
      if (has("OVERTIME_VIEW", "OVERTIME_REQUEST")) tasks.push(prisma.overtimeRequest.count({ where: { employeeId: req.user.employeeId, status: OvertimeStatus.PENDING } }).then((n) => { counts.myOvertimeRequests = n; }));
      if (has("ATTENDANCE_VIEW")) tasks.push(prisma.attendanceRequest.count({ where: { status: AttendanceApprovalStatus.PENDING, attendance: { employeeId: req.user.employeeId } } }).then((n) => { counts.myAttendanceRequests = n; }));
      tasks.push(prisma.paymentRecord.count({ where: { status: { in: [PaymentStatus.VERIFIED, PaymentStatus.RECONCILED, PaymentStatus.DISPUTED] }, payrollRecord: { employeeId: req.user.employeeId } } }).then((n) => { counts.myPay = n; }));
    }
    if (has("ATTENDANCE_EDIT")) tasks.push(prisma.attendanceRequest.count({ where: { status: AttendanceApprovalStatus.PENDING } }).then((n) => { counts.attendance = n; }));
    if (has("LEAVE_APPROVE", "LEAVE_MANAGE")) tasks.push(prisma.leaveRequest.count({ where: { status: LeaveStatus.PENDING } }).then((n) => { counts.leave = n; }));
    if (has("OVERTIME_MANAGE")) tasks.push(prisma.overtimeRequest.count({ where: { status: OvertimeStatus.PENDING } }).then((n) => { counts.overtime = n; }));
    if ([Role.PAYROLL_MANAGER, Role.ADMIN].includes(role)) tasks.push(prisma.paymentRecord.count({ where: { status: { in: [PaymentStatus.PROCESSING, PaymentStatus.EVIDENCE_SUBMITTED] }, initiatedBy: { role: role === Role.ADMIN ? Role.PAYROLL_MANAGER : Role.ADMIN } } }).then((n) => { counts.payments = n; }));
    if (role === Role.ADMIN && has("ACCOUNT_LINK_REVIEW")) tasks.push(prisma.accountLinkRequest.count({ where: { status: AccountLinkStatus.PENDING } }).then((n) => { counts.accountLinks = n; }));
    if (role === Role.HR && has("PAYROLL_APPROVE")) tasks.push(prisma.payrollPeriod.count({ where: { status: PayrollStatus.PROCESSED } }).then((n) => { counts.payroll = n; }));
    if (role === Role.ADMIN && has("PAYROLL_APPROVE")) tasks.push(prisma.payrollPeriod.count({ where: { status: PayrollStatus.HR_APPROVED } }).then((n) => { counts.payroll = n; }));
    if (has("PAYMENT_INITIATE")) tasks.push(prisma.payrollPeriod.count({ where: { status: PayrollStatus.ADMIN_APPROVED } }).then((n) => { counts.payroll = n; }));
    if ([Role.HR, Role.ADMIN].includes(role) && has("EMPLOYEE_EDIT")) tasks.push(prisma.profileChangeRequest.count({ where: { status: "PENDING" } }).then((n) => { counts.profileChanges = n; }));
    if (has("SALARY_EDIT") && [Role.HR, Role.ADMIN].includes(role)) tasks.push(prisma.approvalRequest.count({ where: { type: ApprovalType.SALARY, entity: "SALARY_CHANGE", status: ApprovalStatus.PENDING } }).then((n) => { counts.salary = n; }));
    if (has("REPORT_VIEW_ASSIGNED")) tasks.push(prisma.report.count({ where: { assignedToId: req.user.id, status: { notIn: ["RESOLVED", "CLOSED"] } } }).then((n) => { counts.reports = n; }));
    await Promise.all(tasks);
    res.json(counts);
  } catch (e) { logger.error(e); fail(res, 500, "Could not load pending-work counts"); }
});

app.get("/api/notifications", auth, async (req, res) => {
  try {
    const rows = await prisma.notification.findMany({
      where: {
        userId: req.user.id,
      },
      orderBy: {
        createdAt: "desc",
      },
      take: 100,
    });

    res.json(rows);
  } catch {
    fail(res, 500, "Could not load notifications");
  }
});

app.patch("/api/notifications/read-all", auth, async (req, res) => {
  try {
    const result = await prisma.notification.updateMany({ where: { userId: req.user.id, isRead: false }, data: { isRead: true } });
    res.json({ updated: result.count });
  } catch { fail(res, 400, "Could not mark notifications as read"); }
});

app.patch("/api/notifications/:id/read", auth, async (req, res) => {
  try {
    const row = await prisma.notification.updateMany({
      where: {
        id: num(req.params.id),
        userId: req.user.id,
      },
      data: {
        isRead: true,
      },
    });

    res.json({
      updated: row.count,
    });
  } catch {
    fail(res, 400, "Could not update notification");
  }
});

app.get("/api/security/history", auth, async (req, res) => {
  try {
    res.json(
      await prisma.securityEvent.findMany({
        where: {
          userId: req.user.id,
        },
        orderBy: {
          createdAt: "desc",
        },
        take: 100,
      }),
    );
  } catch {
    fail(res, 500, "Could not load security history");
  }
});

app.get("/api/settings", auth, async (req, res) => {
  try {
    const p = await prisma.userPreference.findUnique({
      where: {
        userId: req.user.id,
      },
    });

    res.json(
      p || { theme: "system", accentColor: "#2563eb", fontScale: "normal", inAppNotifications: true, emailNotifications: false },
    );
  } catch {
    fail(res, 500, "Could not load settings");
  }
});

app.patch("/api/settings", auth, async (req, res) => {
  try {
    const existing = await prisma.userPreference.findUnique({ where: { userId: req.user.id } });
    const next = {
      theme: req.body.theme ?? existing?.theme ?? "system",
      accentColor: req.body.accentColor ?? existing?.accentColor ?? "#2563eb",
      fontScale: req.body.fontScale ?? existing?.fontScale ?? "normal",
      inAppNotifications: req.body.inAppNotifications ?? existing?.inAppNotifications ?? true,
      emailNotifications: req.body.emailNotifications ?? existing?.emailNotifications ?? false,
    };
    if (!validTheme(next.theme)) return fail(res, 400, "Theme must be system, light or dark");
    if (!/^#[0-9a-fA-F]{6}$/.test(String(next.accentColor))) return fail(res, 400, "Accent color must be a six-digit hex color");
    if (!["small", "normal", "large"].includes(next.fontScale)) return fail(res, 400, "Font size must be small, normal or large");
    if (typeof next.inAppNotifications !== "boolean" || typeof next.emailNotifications !== "boolean") return fail(res, 400, "Notification preferences must be boolean values");
    const p = await prisma.userPreference.upsert({ where: { userId: req.user.id }, update: next, create: { userId: req.user.id, ...next } });
    await audit(req, "USER_PREFERENCES_UPDATED", "USER_PREFERENCE", p.id, { theme: p.theme, accentColor: p.accentColor, fontScale: p.fontScale, inAppNotifications: p.inAppNotifications, emailNotifications: p.emailNotifications });
    res.json(p);
  } catch (e) { logger.error(e); fail(res, 400, "Could not save settings"); }
});

app.get("/api/settings/security", auth, async (req, res) => {
  res.json({
    passwordChange: true,
    passwordReset: true,
    securityHistory: true,
    accountStatus: req.user.isActive,
  });
});

app.get(
  "/api/audit/records",
  auth,
  permission("AUDIT_VIEW"),
  async (req, res) => {
    try {
    if (req.body.panNumber && !validateNepalPan(req.body.panNumber)) return fail(res, 400, "Nepal PAN must contain exactly 9 digits.");
    for (const field of ["previousTaxableIncome", "previousTaxWithheld"]) { const amountCheck = parseNonNegativeAmount(req.body[field] ?? 0); if (!amountCheck.valid) return fail(res, 400, `${field}: ${amountCheck.message}`); }

      if (req.user.role === Role.EMPLOYEE) return fail(res, 403, "Detailed audit categories are restricted to HR, Payroll Manager and Admin");
      const category = String(req.query.category || "");

      const q = String(req.query.q || "").trim();

      let where = {};

      if (category === "EMPLOYEE") {
        where = {
          entity: {
            in: [
              "EMPLOYEE",
              "ATTENDANCE",
              "LEAVE",
              "PERFORMANCE_GOAL",
              "PERFORMANCE_REVIEW",
            ],
          },
        };
      }

      if (category === "HR") {
        where = {
          entity: {
            in: ["EMPLOYEE", "LEAVE", "ATTENDANCE", "REPORT"],
          },
        };
      }

      if (category === "PAYROLL_MANAGER") {
        where = {
          entity: {
            in: [
              "SALARY",
              "PAYROLL",
              "PAYSLIP",
              "TAX_BRACKET",
              "STATUTORY_CONFIG",
              "STATUTORY_ENROLLMENT",
            ],
          },
        };
      }

      if (category === "ADMIN") {
        where = {
          entity: {
            in: [
              "USER",
              "ACCOUNT_LIMIT",
              "COMPANY",
              "PERMISSION",
              "SYSTEM",
              "SECURITY",
              "STATUTORY_CONFIG",
              "STATUTORY_ENROLLMENT",
            ],
          },
        };
      }

      if (q) {
        where.OR = [
          {
            action: {
              contains: q,
              mode: "insensitive",
            },
          },
          {
            entity: {
              contains: q,
              mode: "insensitive",
            },
          },
          {
            entityId: {
              contains: q,
              mode: "insensitive",
            },
          },
        ];
      }

      res.json(
        await prisma.auditLog.findMany({
          where,
          include: {
            user: {
              select: {
                email: true,
                role: true,
              },
            },
          },
          orderBy: {
            createdAt: "desc",
          },
          take: 500,
        }),
      );
    } catch {
      fail(res, 500, "Could not load records");
    }
  },
);

app.get("/api/audit/action-attempts", auth, permission("AUDIT_VIEW"), async (req, res) => {
  try {
    const where = {};
    if (req.user.role === Role.EMPLOYEE) return fail(res, 403, "Detailed action history is restricted");
    if (req.user.role === Role.HR) where.OR = ["employees", "attendance", "leave", "holidays", "reports"].map((part) => ({ path: { contains: part } }));
    if (req.user.role === Role.PAYROLL_MANAGER) where.OR = ["salary", "payroll", "payments", "tax", "statutory"].map((part) => ({ path: { contains: part } }));
    const outcome = String(req.query.outcome || "").toUpperCase();
    const method = String(req.query.method || "").toUpperCase();
    const q = String(req.query.q || "").trim().slice(0, 100);
    if (["SUCCESS", "DENIED", "REJECTED", "FAILED"].includes(outcome)) where.outcome = outcome;
    if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) where.method = method;
    if (q) where.AND = [{ OR: [{ path: { contains: q, mode: "insensitive" } }, { action: { contains: q, mode: "insensitive" } }] }];
    const rows = await prisma.actionAttempt.findMany({ where, include: { user: { select: { email: true, role: true } } }, orderBy: { createdAt: "desc" }, take: 300 });
    res.json(rows.map((row) => ({ ...row, id: row.id.toString() })));
  } catch (e) { logger.error(e); fail(res, 500, "Could not load action-attempt history"); }
});

app.get("/api/audit", auth, permission("AUDIT_VIEW"), async (req, res) => {
  try {
    let where = {};

    if (req.user.role === Role.HR) {
      where = {
        entity: {
          in: [
            "EMPLOYEE",
            "ATTENDANCE",
            "LEAVE",
            "LEAVE_TYPE",
            "SALARY",
            "PERFORMANCE_GOAL",
            "PERFORMANCE_REVIEW",
            "STATUTORY_ENROLLMENT",
          ],
        },
      };
    } else if (req.user.role === Role.PAYROLL_MANAGER) {
      where = {
        entity: {
          in: [
            "SALARY",
            "PAYROLL",
            "PAYSLIP",
            "TAX_BRACKET",
            "STATUTORY_CONFIG",
            "STATUTORY_ENROLLMENT",
          ],
        },
      };
    } else if (req.user.role === Role.EMPLOYEE) {
      where = { userId: req.user.id };
    } else if (req.user.role !== Role.ADMIN) {
      return fail(res, 403, "You do not have permission for this action");
    }

    res.json(
      await prisma.auditLog.findMany({
        where,
        include: {
          user: {
            select: {
              email: true,
              role: true,
            },
          },
        },
        orderBy: {
          createdAt: "desc",
        },
        take: 500,
      }),
    );
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not load audit logs");
  }
});

app.get(
  "/api/approvals",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const where =
        req.user.role === Role.ADMIN
          ? {
              status: ApprovalStatus.PENDING,
            }
          : {
              status: ApprovalStatus.PENDING,
              type: ApprovalType.PAYROLL,
            };

      res.json(
        await prisma.approvalRequest.findMany({
          where,
          include: {
            requestedBy: {
              select: {
                email: true,
                role: true,
              },
            },
            reviewer: {
              select: {
                email: true,
                role: true,
              },
            },
          },
          orderBy: {
            createdAt: "desc",
          },
        }),
      );
    } catch {
      fail(res, 500, "Could not load approvals");
    }
  },
);

app.post(
  "/api/employees/:id/photo",
  auth,
  anyPermission("EMPLOYEE_EDIT", "EMPLOYEE_VIEW"),
  upload.single("photo"),
  async (req, res) => {
    try {
      const id = num(req.params.id);
      const isOwnProfile = req.user.employeeId === id;
      if (!isOwnProfile && !(await hasPermission(req.user.id, req.user.role, "EMPLOYEE_EDIT"))) return fail(res, 403, "Own profile or employee edit permission required");
      if (!req.file) return fail(res, 400, "Valid image required");
      if (!hasAllowedFileSignature(req.file)) { fs.unlink(req.file.path, () => {}); return fail(res, 400, "The uploaded file content does not match a supported JPEG, PNG or WebP image."); }
      const old = await prisma.employee.findUnique({
        where: { id },
        select: { profilePhotoUrl: true },
      });
      if (old?.profilePhotoUrl?.startsWith("/uploads/"))
        fs.rm(path.join(root, old.profilePhotoUrl.slice(1)), () => {});
      const url = `/uploads/${req.file.filename}`;
      await prisma.employee.update({
        where: { id },
        data: { profilePhotoUrl: url },
      });
      await audit(req, "PHOTO_UPDATE", "EMPLOYEE", id, {});
      res.json({ profilePhotoUrl: url });
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not upload photo");
    }
  },
);

app.post(
  "/api/attendance/requests/:requestId/apply-again",
  auth,
  anyPermission("ATTENDANCE_VIEW", "ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      if (!req.user.employeeId) {
        return fail(res, 400, "Employee account is not linked");
      }

      const requestId = num(req.params.requestId);

      const previous = await prisma.attendanceRequest.findUnique({
        where: {
          id: requestId,
        },

        include: {
          attendance: true,
        },
      });

      if (!previous) {
        return fail(res, 404, "Attendance request not found");
      }

      if (previous.attendance.employeeId !== req.user.employeeId) {
        return fail(res, 403, "You can only re-apply for your own attendance");
      }

      if (previous.status !== AttendanceApprovalStatus.REJECTED) {
        return fail(
          res,
          400,
          "Only a rejected attendance request can be submitted again",
        );
      }

      /*
       * Only the latest rejected request can be
       * re-applied.
       */
      const latest = await prisma.attendanceRequest.findFirst({
        where: {
          attendanceId: previous.attendanceId,

          type: previous.type,
        },

        orderBy: {
          createdAt: "desc",
        },
      });

      if (!latest || latest.id !== previous.id) {
        return fail(res, 409, "This is not the latest attendance request");
      }

      /*
       * Do not allow another pending request.
       */
      const pending = await prisma.attendanceRequest.findFirst({
        where: {
          attendanceId: previous.attendanceId,

          type: previous.type,

          status: AttendanceApprovalStatus.PENDING,
        },
      });

      if (pending) {
        return fail(res, 400, "An attendance request is already pending");
      }

      const eventTime = new Date();

      const attendanceData =
        previous.type === "CHECK_IN"
          ? {
              checkIn: eventTime,

              checkInRecordedById: req.user.id,

              checkInStatus: AttendanceApprovalStatus.PENDING,

              checkInApprovedById: null,

              checkInApprovedAt: null,

              workedDurationMinutes: null,
            }
          : {
              checkOut: eventTime,

              checkOutRecordedById: req.user.id,

              checkOutStatus: AttendanceApprovalStatus.PENDING,

              checkOutApprovedById: null,

              checkOutApprovedAt: null,

              workedDurationMinutes: null,
            };

      const result = await prisma.$transaction(async (tx) => {
        const attendance = await tx.attendance.update({
          where: {
            id: previous.attendanceId,
          },

          data: attendanceData,
        });

        const request = await tx.attendanceRequest.create({
          data: {
            attendanceId: attendance.id,

            type: previous.type,

            eventTime,

            status: AttendanceApprovalStatus.PENDING,

            recordedById: req.user.id,
          },
        });

        return {
          attendance,
          request,
        };
      });

      await audit(req, "APPLY_AGAIN", "ATTENDANCE", result.attendance.id, {
        employeeId: result.attendance.employeeId,

        previousRequestId: previous.id,

        requestId: result.request.id,

        type: result.request.type,
      });

      const attendance = await prisma.attendance.findUnique({
        where: {
          id: result.attendance.id,
        },

        include: attendanceInclude,
      });

      return res.json(attendance);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not apply again");
    }
  },
);

app.get("/api/attendance/requests", auth, anyPermission("ATTENDANCE_VIEW", "ATTENDANCE_EDIT"), async (req, res) => {
  try {
    const where = {};

    if (req.user.role === Role.EMPLOYEE) {
      if (!req.user.employeeId) {
        return fail(res, 400, "Employee account is not linked");
      }

      where.attendance = {
        employeeId: req.user.employeeId,
      };
    }

    if (req.query.status) {
      where.status = String(req.query.status).toUpperCase();
    }

    if (req.query.type) {
      where.type = String(req.query.type).toUpperCase();
    }

    const requests = await prisma.attendanceRequest.findMany({
      where,

      include: {
        attendance: {
          include: {
            employee: true,
          },
        },

        recordedBy: {
          select: {
            id: true,
            email: true,
            role: true,
          },
        },

        reviewedBy: {
          select: {
            id: true,
            email: true,
            role: true,
          },
        },
      },

      orderBy: {
        createdAt: "desc",
      },

      take: 500,
    });

    return res.json(requests);
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not load attendance request history");
  }
});

app.post(
  "/api/leaves/:id/propose",
  auth,
  permission("LEAVE_APPROVE"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const result = await prisma.$transaction(async (tx) => {
        const row = await tx.leaveRequest.findUnique({
          where: { id },

          include: {
            employee: {
              include: {
                user: true,
              },
            },

            leaveType: true,
          },
        });

        if (!row) {
          throw new Error("Leave not found");
        }

        if (row.status !== "PENDING") {
          throw new Error("Only pending leave requests can be changed");
        }

        if (
          row.employee.user?.role === Role.HR &&
          req.user.role !== Role.ADMIN
        ) {
          throw new Error("HR leave requests must be reviewed by Admin");
        }

        if (row.employee.user?.id === req.user.id) {
          throw new Error("You cannot review your own leave");
        }

        const proposedLeaveTypeId =
          req.body.leaveTypeId !== undefined
            ? num(req.body.leaveTypeId)
            : row.leaveTypeId;

        const proposedLeaveType = await tx.leaveType.findUnique({
          where: {
            id: proposedLeaveTypeId,
          },
        });

        if (!proposedLeaveType || !proposedLeaveType.isActive) {
          throw new Error("Invalid or inactive leave type");
        }

        const proposedStart = req.body.startDate
          ? dateOnly(req.body.startDate)
          : row.startDate;

        const proposedEnd = req.body.endDate
          ? dateOnly(req.body.endDate)
          : row.endDate;

        if (proposedEnd < proposedStart) {
          throw new Error("End date cannot be before start date");
        }

        const today = dateOnly(`${nepalClockParts().date}T00:00:00`);
        const horizonMonth = new Date(today.getFullYear(), today.getMonth() + 6, 1);
        const horizonLastDay = new Date(horizonMonth.getFullYear(), horizonMonth.getMonth() + 1, 0).getDate();
        const latestAllowed = new Date(horizonMonth.getFullYear(), horizonMonth.getMonth(), Math.min(today.getDate(), horizonLastDay));
        if (proposedStart > latestAllowed || proposedEnd > latestAllowed) throw new Error("Leave can be requested no more than six months in advance.");
        const calculatedDays = await calculateLeaveWorkingDays(row.employeeId, proposedStart, proposedEnd);

        const proposedDays =
          req.body.days !== undefined ? Number(req.body.days) : calculatedDays;

        if (!Number.isFinite(proposedDays)) {
          throw new Error("Invalid leave days");
        }

        if (proposedDays < 1) {
          throw new Error("Leave days must be at least 1");
        }

        if (proposedDays !== calculatedDays) {
          throw new Error("Leave days must match the selected date range");
        }

        let proposedPayment;

        if (proposedLeaveType.paymentPolicy === "HR_DECIDES") {
          proposedPayment = req.body.payment;

          if (!["PAID", "UNPAID"].includes(proposedPayment)) {
            throw new Error("HR/Admin must select the proposed payment");
          }
        } else {
          proposedPayment =
            req.body.payment !== undefined ? req.body.payment : row.payment;
        }

        if (!["PAID", "UNPAID"].includes(proposedPayment)) {
          throw new Error("Invalid payment");
        }

        if (
          proposedLeaveType.paymentPolicy === "PAID_ONLY" &&
          proposedPayment !== "PAID"
        ) {
          throw new Error("This leave type only allows paid leave");
        }

        if (
          proposedLeaveType.paymentPolicy === "UNPAID_ONLY" &&
          proposedPayment !== "UNPAID"
        ) {
          throw new Error("This leave type only allows unpaid leave");
        }

        const proposedReason =
          req.body.reason !== undefined
            ? req.body.reason?.trim() || null
            : row.reason;

        if (proposedLeaveType.requiresReason && !proposedReason) {
          throw new Error("A reason is required for this leave type");
        }

        const adjustmentNote = req.body.adjustmentNote?.trim() || null;

        if (!adjustmentNote) {
          throw new Error("Adjustment note is required when proposing changes");
        }

        const revision = await tx.leaveRequestRevision.create({
          data: {
            leaveRequestId: row.id,
            action: "PROPOSED",
            leaveTypeId: proposedLeaveTypeId,
            startDate: proposedStart,
            endDate: proposedEnd,
            days: proposedDays,
            payment: proposedPayment,
            reason: proposedReason,
            adjustmentNote,
            proposedById: req.user.id,
          },
        });

        await tx.leaveRequest.update({
          where: {
            id: row.id,
          },

          data: {
            status: "PROPOSED",
          },
        });

        return revision;
      });

      await audit(req, "PROPOSE", "LEAVE", id, {
        revisionId: result.id,
      });

      const owner = await prisma.leaveRequest.findUnique({
        where: { id },

        select: {
          employee: {
            select: {
              user: {
                select: {
                  id: true,
                },
              },
            },
          },
        },
      });

      if (owner?.employee?.user?.id) {
        await notify(
          owner.employee.user.id,
          "Leave changes proposed",
          "HR/Admin has proposed changes to your leave request. Please review them.",
          "LEAVE",
        );
      }

      res.json(result);
    } catch (e) {
      logger.error(e);

      handleRouteError(res, e, "Could not propose leave changes", req);
    }
  },
);

app.post("/api/leaves/:id/proposal/accept", auth, permission("LEAVE_REQUEST"), async (req, res) => {
  try {
    const id = num(req.params.id);

    const result = await prisma.$transaction(async (tx) => {
      const row = await tx.leaveRequest.findUnique({
        where: { id },

        include: {
          employee: {
            include: {
              user: true,
            },
          },
        },
      });

      if (!row) {
        throw new Error("Leave not found");
      }

      if (row.status !== "PROPOSED") {
        throw new Error("This leave does not have a pending proposal");
      }

      if (row.employee.user?.id !== req.user.id) {
        throw new Error("Only the leave owner can accept the proposal");
      }

      const proposal = await tx.leaveRequestRevision.findFirst({
        where: {
          leaveRequestId: id,
          action: "PROPOSED",
        },

        orderBy: {
          createdAt: "desc",
        },
      });

      if (!proposal) {
        throw new Error("Leave proposal not found");
      }

      await tx.leaveRequestRevision.update({
        where: {
          id: proposal.id,
        },

        data: {
          action: "ACCEPTED",
          respondedById: req.user.id,
          respondedAt: new Date(),
        },
      });

      const updated = await tx.leaveRequest.update({
        where: { id },

        data: {
          leaveTypeId: proposal.leaveTypeId,
          startDate: proposal.startDate,
          endDate: proposal.endDate,
          days: proposal.days,
          payment: proposal.payment,
          reason: proposal.reason,
          status: "APPROVED",
          reviewedById: proposal.proposedById,
          reviewedAt: new Date(),
        },
      });

      if (proposal.payment === "PAID") {
        const year = proposal.startDate.getFullYear();

        await tx.leaveBalance.upsert({
          where: {
            employeeId_leaveTypeId_year: {
              employeeId: row.employeeId,
              leaveTypeId: proposal.leaveTypeId,
              year,
            },
          },

          update: {
            used: {
              increment: proposal.days,
            },
          },

          create: {
            employeeId: row.employeeId,
            leaveTypeId: proposal.leaveTypeId,
            year,
            used: proposal.days,
          },
        });
      }

      return updated;
    });

    await audit(req, "ACCEPT_PROPOSAL", "LEAVE", id, {});

    res.json(result);
  } catch (e) {
    logger.error(e);

    handleRouteError(res, e, "Could not accept leave proposal", req);
  }
});

app.post("/api/leaves/:id/proposal/decline", auth, permission("LEAVE_REQUEST"), async (req, res) => {
  try {
    const id = num(req.params.id);

    const result = await prisma.$transaction(async (tx) => {
      const row = await tx.leaveRequest.findUnique({
        where: { id },

        include: {
          employee: {
            include: {
              user: true,
            },
          },
        },
      });

      if (!row) {
        throw new Error("Leave not found");
      }

      if (row.status !== "PROPOSED") {
        throw new Error("This leave does not have a pending proposal");
      }

      if (row.employee.user?.id !== req.user.id) {
        throw new Error("Only the leave owner can decline the proposal");
      }

      const proposal = await tx.leaveRequestRevision.findFirst({
        where: {
          leaveRequestId: id,
          action: "PROPOSED",
        },

        orderBy: {
          createdAt: "desc",
        },
      });

      if (!proposal) {
        throw new Error("Leave proposal not found");
      }

      await tx.leaveRequestRevision.update({
        where: {
          id: proposal.id,
        },

        data: {
          action: "DECLINED",
          respondedById: req.user.id,
          respondedAt: new Date(),
        },
      });

      return tx.leaveRequest.update({
        where: { id },

        data: {
          status: "PENDING",
        },
      });
    });

    await audit(req, "DECLINE_PROPOSAL", "LEAVE", id, {});

    /*
     * Notify the proposer rather than
     * notifying the employee who declined it.
     */
    const proposal = await prisma.leaveRequestRevision.findFirst({
      where: {
        leaveRequestId: id,
        action: "DECLINED",
      },

      orderBy: {
        respondedAt: "desc",
      },

      select: {
        proposedById: true,
      },
    });

    if (proposal?.proposedById) {
      await notify(
        proposal.proposedById,
        "Leave proposal declined",
        "The employee declined the proposed changes. The leave request has returned to review.",
        "LEAVE",
      );
    }

    res.json(result);
  } catch (e) {
    logger.error(e);

    handleRouteError(res, e, "Could not decline leave proposal", req);
  }
});

app.get("/api/org/departments", auth, async (_req, res) => {
  try {
    res.json(await prisma.department.findMany({ orderBy: { name: "asc" } }));
  } catch {
    fail(res, 500, "Could not load departments");
  }
});

app.get("/api/org/designations", auth, async (_req, res) => {
  try {
    res.json(
      await prisma.designation.findMany({
        include: { department: true },
        orderBy: { title: "asc" },
      }),
    );
  } catch {
    fail(res, 500, "Could not load designations");
  }
});

app.post("/api/org/designations", auth, allow(Role.ADMIN, Role.HR), async (req, res) => {
  try {
    const title = String(req.body.title || "").trim();
    const departmentId = req.body.departmentId == null || req.body.departmentId === ""
      ? null
      : num(req.body.departmentId);
    if (!title) return fail(res, 400, "Designation title is required");
    if (departmentId != null) {
      const department = await prisma.department.findUnique({ where: { id: departmentId }, select: { id: true } });
      if (!department) return fail(res, 404, "Department not found");
    }
    const row = await prisma.designation.create({
      data: { title, departmentId },
      include: { department: true },
    });
    await audit(req, "CREATE", "DESIGNATION", row.id, { title, departmentId });
    res.status(201).json(row);
  } catch (e) {
    fail(res, 400, e.code === "P2002" ? "Designation already exists" : "Could not create designation");
  }
});

app.patch("/api/org/designations/:id", auth, allow(Role.ADMIN, Role.HR), async (req, res) => {
  try {
    const id = num(req.params.id);
    const data = {};
    if (req.body.title !== undefined) {
      data.title = String(req.body.title).trim();
      if (!data.title) return fail(res, 400, "Designation title is required");
    }
    if (req.body.departmentId !== undefined) {
      data.departmentId = req.body.departmentId == null || req.body.departmentId === "" ? null : num(req.body.departmentId);
    }
    const row = await prisma.designation.update({ where: { id }, data, include: { department: true } });
    await audit(req, "UPDATE", "DESIGNATION", id, data);
    res.json(row);
  } catch (e) {
    fail(res, 400, e.code === "P2002" ? "Designation already exists" : "Could not update designation");
  }
});

app.delete("/api/org/designations/:id", auth, allow(Role.ADMIN, Role.HR), async (req, res) => {
  try {
    const id = num(req.params.id);
    await prisma.designation.delete({ where: { id } });
    await audit(req, "DELETE", "DESIGNATION", id, {});
    res.json({ ok: true });
  } catch (e) {
    fail(res, 409, e.code === "P2003" || e.code === "P2014" ? "This designation is assigned to employees. Reassign those employees before deleting it." : "Could not delete designation.");
  }
});

app.get("/api/org/branches", auth, async (_req, res) => {
  try {
    res.json(await prisma.branch.findMany({ orderBy: { name: "asc" } }));
  } catch {
    fail(res, 500, "Could not load branches");
  }
});

app.post(
  "/api/org/branches",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const name = String(req.body.name || "").trim();
      if (!name) return fail(res, 400, "Branch name is required");
      const x = await prisma.branch.create({
        data: {
          name,
          address: req.body.address || null,
        },
      });
      await audit(req, "CREATE", "BRANCH", x.id, { name });
      res.status(201).json(x);
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "Branch already exists"
          : "Could not create branch",
      );
    }
  },
);

app.patch(
  "/api/org/branches/:id",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const id = num(req.params.id),
        data = {};
      if (req.body.name !== undefined) data.name = String(req.body.name).trim();
      if (req.body.address !== undefined)
        data.address = req.body.address || null;
      const x = await prisma.branch.update({ where: { id }, data });
      await audit(req, "UPDATE", "BRANCH", id, data);
      res.json(x);
    } catch {
      fail(res, 400, "Could not update branch");
    }
  },
);

app.delete(
  "/api/org/branches/:id",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const id = num(req.params.id);
      await prisma.branch.delete({ where: { id } });
      await audit(req, "DELETE", "BRANCH", id, {});
      res.json({ ok: true });
    } catch (e) {
      fail(res, 409, e.code === "P2003" || e.code === "P2014" ? "This branch still has employees assigned. Move them to another branch before deleting it." : "Could not delete branch.");
    }
  },
);

app.post(
  "/api/org/designations/bulk",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const input = Array.isArray(req.body.designations)
        ? req.body.designations
        : [];
      if (!input.length)
        return fail(res, 400, "At least one designation is required");
      const rows = input.map((x, i) => ({
        row: i + 1,
        title: String(x.title || "").trim(),
        departmentId:
          x.departmentId == null || x.departmentId === ""
            ? null
            : num(x.departmentId),
      }));
      const bad = rows.find((x) => !x.title || x.departmentId == null);
      if (bad)
        return fail(
          res,
          400,
          !bad.title
            ? `Designation name is required for row ${bad.row}`
            : `Department is required for row ${bad.row}`,
        );
      const seen = new Set();
      for (const x of rows) {
        const k = x.title.toLowerCase();
        if (seen.has(k))
          return fail(
            res,
            409,
            `Duplicate designation in this submission: ${x.title}`,
          );
        seen.add(k);
      }
      const deps = await prisma.department.findMany({
        where: { id: { in: [...new Set(rows.map((x) => x.departmentId))] } },
        select: { id: true },
      });
      const found = new Set(deps.map((x) => x.id));
      const miss = rows.find((x) => !found.has(x.departmentId));
      if (miss)
        return fail(res, 404, `Department not found for row ${miss.row}`);
      const existing = await prisma.designation.findMany({
        select: { title: true },
      });
      const em = new Set(existing.map((x) => x.title.toLowerCase()));
      for (const x of rows)
        if (em.has(x.title.toLowerCase()))
          return fail(res, 409, `Designation already exists: ${x.title}`);
      const created = await prisma.$transaction(async (tx) => {
        const out = [];
        for (const x of rows)
          out.push(
            await tx.designation.create({
              data: { title: x.title, departmentId: x.departmentId },
              include: { department: true },
            }),
          );
        return out;
      });
      for (const x of created)
        await audit(req, "CREATE", "DESIGNATION", x.id, {
          title: x.title,
          departmentId: x.departmentId,
        });
      res
        .status(201)
        .json({
          message: `${created.length} designation(s) created successfully`,
          count: created.length,
          designations: created,
        });
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "One or more designations already exist"
          : "Could not create designations",
      );
    }
  },
);

app.post(
  "/api/org/departments",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const name = String(req.body.name || "").trim(),
        code = String(req.body.code || "")
          .trim()
          .toUpperCase();
      if (!name || !code)
        return fail(res, 400, "Department name and code are required");
      const x = await prisma.department.create({
        data: { name, code, nextEmployeeNo: 1 },
      });
      await audit(req, "CREATE", "DEPARTMENT", x.id, { name, code });
      res.status(201).json(x);
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "Department name or code already exists"
          : "Could not create department",
      );
    }
  },
);

app.patch(
  "/api/org/departments/:id",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const id = num(req.params.id),
        data = {};
      if (req.body.name !== undefined) data.name = String(req.body.name).trim();
      if (req.body.code !== undefined)
        data.code = String(req.body.code).trim().toUpperCase();
      const x = await prisma.department.update({ where: { id }, data });
      await audit(req, "UPDATE", "DEPARTMENT", id, data);
      res.json(x);
    } catch {
      fail(res, 400, "Could not update department");
    }
  },
);

app.delete(
  "/api/org/departments/:id",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const id = num(req.params.id);
      await prisma.department.delete({ where: { id } });
      await audit(req, "DELETE", "DEPARTMENT", id, {});
      res.json({ ok: true });
    } catch (e) {
      fail(res, 409, e.code === "P2003" || e.code === "P2014" ? "This department still has employees or designations assigned. Reassign them before deleting it." : "Could not delete department.");
    }
  },
);
}
