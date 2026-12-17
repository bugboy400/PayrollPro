import { handleRouteError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
// Route registrations extracted from the original server entry point.
// Keep route behavior and registration order unchanged.
export function registerPeople(app, context) {
  const {
  AccountLinkStatus,
  AttendanceApprovalStatus,
  AttendanceStatus,
  OvertimeStatus,
  PasswordTokenType,
  Role,
  allow,
  anyPermission,
  applicableWorkSchedule,
  attendanceInclude,
  audit,
  auth,
  changedFields,
  crypto,
  dateOnly,
  employeeInclude,
  fail,
  generateEmployeeCode,
  hasPermission,
  hashToken,
  isEmployee,
  nepalClockParts,
  normalizeEmail,
  normalizeNepalPhone,
  notify,
  num,
  parseStrictDate,
  passwordHash,
  permission,
  prisma,
  randomToken,
  sendSecurityEmail,
  validateEmail,
  validateEmployeeCode
  } = context;

app.get("/api/dashboard", auth, async (req, res) => {
  try {
    const role = req.user.role;
    const now = new Date();
    const year = now.getFullYear();
    const employeeUser = role === Role.EMPLOYEE
      ? await prisma.user.findUnique({
          where: { id: req.user.id },
          select: { employeeId: true },
        })
      : null;

    // Employee dashboards are strictly scoped to the signed-in employee.
    if (role === Role.EMPLOYEE) {
      const employeeId = employeeUser?.employeeId;
      if (!employeeId) {
        return res.json({
          role,
          employee: { leaveUsed: 0, leaveBalance: 0, lastPayroll: null },
        });
      }

      const canViewOwnReports = await hasPermission(req.user.id, role, "REPORT_VIEW_OWN") || await hasPermission(req.user.id, role, "REPORT_CREATE");
      const [balance, lastPayroll, openReports] = await Promise.all([
        prisma.leaveBalance.aggregate({
          where: { employeeId, year },
          _sum: { opening: true, accrued: true, used: true, adjustment: true },
        }),
        prisma.payrollRecord.findFirst({
          where: { employeeId },
          orderBy: [{ period: { year: "desc" } }, { period: { month: "desc" } }],
          include: { period: true, payslip: true },
        }),
        canViewOwnReports ? prisma.report.count({
          where: {
            reporterId: req.user.id,
            status: { notIn: ["RESOLVED", "CLOSED"] },
          },
        }) : null,
      ]);

      const sums = balance._sum || {};
      const leaveUsed = num(sums.used);
      const leaveBalance = num(sums.opening) + num(sums.accrued) + num(sums.adjustment) - leaveUsed;
      return res.json({
        role,
        employee: {
          leaveUsed,
          leaveBalance,
          lastPayroll,
          openReports,
        },
      });
    }

    // Resolve capabilities before calculating organization metrics. Dashboard
    // summaries must obey the same grants/revocations as the underlying modules.
    const hasAnyDashboardPermission = async (...codes) => {
      for (const code of codes) {
        if (await hasPermission(req.user.id, role, code)) return true;
      }
      return false;
    };
    const [canViewEmployees, canViewLeave, canViewPayroll, canViewAttendance, canViewOvertime] = await Promise.all([
      role === Role.ADMIN || hasAnyDashboardPermission("EMPLOYEE_VIEW"),
      role === Role.ADMIN || hasAnyDashboardPermission("LEAVE_VIEW", "LEAVE_MANAGE", "LEAVE_APPROVE"),
      role === Role.ADMIN || hasAnyDashboardPermission("PAYROLL_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"),
      role === Role.ADMIN || hasAnyDashboardPermission("ATTENDANCE_VIEW", "ATTENDANCE_EDIT"),
      role === Role.ADMIN || hasAnyDashboardPermission("OVERTIME_VIEW", "OVERTIME_MANAGE"),
    ]);

    const [employees, activeEmployees, pendingLeaves, latestPeriod] = await Promise.all([
      canViewEmployees ? prisma.employee.count() : null,
      canViewEmployees ? prisma.employee.count({ where: { status: "ACTIVE" } }) : null,
      canViewLeave ? prisma.leaveRequest.count({ where: { status: "PENDING" } }) : null,
      canViewPayroll ? prisma.payrollPeriod.findFirst({
        orderBy: [{ year: "desc" }, { month: "desc" }],
        include: { _count: { select: { records: true } } },
      }) : null,
    ]);

    const [pendingPayroll, pendingAttendance, pendingOvertime, pendingApprovals] = await Promise.all([
      canViewPayroll ? prisma.payrollPeriod.count({ where: { status: { notIn: ["PAID", "LOCKED"] } } }) : null,
      canViewAttendance ? prisma.attendanceRequest.count({ where: { status: "PENDING" } }) : null,
      canViewOvertime ? prisma.overtimeRequest.count({ where: { status: "PENDING" } }) : null,
      role === Role.ADMIN ? prisma.approvalRequest.count({ where: { status: "PENDING" } }) : null,
    ]);

    const canViewAllReports = role === Role.ADMIN || await hasPermission(req.user.id, role, "REPORT_VIEW_ALL");
    const canViewAssignedReports = canViewAllReports || await hasPermission(req.user.id, role, "REPORT_VIEW_ASSIGNED");
    const canViewOwnReports = canViewAssignedReports || await hasPermission(req.user.id, role, "REPORT_VIEW_OWN");
    let openReports = 0;
    if (canViewAllReports) {
      openReports = await prisma.report.count({ where: { status: { notIn: ["RESOLVED", "CLOSED"] } } });
    } else if (canViewAssignedReports) {
      openReports = await prisma.report.count({
        where: { assignedToId: req.user.id, status: { notIn: ["RESOLVED", "CLOSED"] } },
      });
    } else if (canViewOwnReports) {
      openReports = await prisma.report.count({
        where: { reporterId: req.user.id, status: { notIn: ["RESOLVED", "CLOSED"] } },
      });
    }

    let accountMetrics = null;
    if (role === Role.ADMIN) {
      const [users, activeUsers, hrUsers, payrollManagers] = await Promise.all([
        prisma.user.count(),
        prisma.user.count({ where: { isActive: true } }),
        prisma.user.count({ where: { role: Role.HR, isActive: true } }),
        prisma.user.count({ where: { role: Role.PAYROLL_MANAGER, isActive: true } }),
      ]);
      accountMetrics = { users, activeUsers, hrUsers, payrollManagers };
    }

    const response = {
      role,
      employees,
      active: activeEmployees,
      activeEmployees,
      leavePending: pendingLeaves,
      pendingLeaves,
      pendingPayroll,
      pendingAttendance,
      pendingOvertime,
      pendingApprovals,
      openReports,
      period: latestPeriod,
      accounts: accountMetrics,
      organization: { employees, activeEmployees, ...(accountMetrics || {}) },
      workflow: {
        pendingLeaves,
        pendingPayroll,
        pendingAttendance,
        pendingOvertime,
        pendingApprovals,
        openReports,
      },
      payroll: { latestPeriod, pendingPeriods: pendingPayroll },
    };
    return res.json(response);
  } catch (e) {
    logger.error("Dashboard failed:", e);
    return fail(res, 500, "Dashboard failed");
  }
});

app.get("/api/departments", auth, async (_req, res) => {
  try {
    res.json(
      await prisma.department.findMany({
        orderBy: {
          name: "asc",
        },
      }),
    );
  } catch {
    fail(res, 500, "Could not load departments");
  }
});

app.post(
  "/api/departments",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const name = String(req.body.name || "").trim();

      const code = String(req.body.code || "")
        .trim()
        .toUpperCase();

      if (!name || !code) {
        return fail(res, 400, "Department name and code are required");
      }

      const department = await prisma.department.create({
        data: {
          name,
          code,
          nextEmployeeNo: 1,
        },
      });

      await audit(req, "CREATE", "DEPARTMENT", department.id, {
        name,
        code,
      });

      res.status(201).json(department);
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
  "/api/departments/:id",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const data = {};

      if (req.body.name !== undefined) {
        data.name = String(req.body.name).trim();
      }

      if (req.body.code !== undefined) {
        data.code = String(req.body.code).trim().toUpperCase();
      }

      if (!Object.keys(data).length) {
        return fail(res, 400, "No changes supplied");
      }

      const department = await prisma.department.update({
        where: {
          id: num(req.params.id),
        },
        data,
      });

      await audit(req, "UPDATE", "DEPARTMENT", department.id, {
        fields: Object.keys(data),
      });

      res.json(department);
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "Department name or code already exists"
          : "Could not update department",
      );
    }
  },
);

app.get("/api/branches", auth, async (_req, res) => {
  try {
    res.json(
      await prisma.branch.findMany({
        orderBy: {
          name: "asc",
        },
      }),
    );
  } catch {
    fail(res, 500, "Could not load branches");
  }
});

app.post(
  "/api/branches",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const name = String(req.body.name || "").trim();

      if (!name) {
        return fail(res, 400, "Branch name is required");
      }

      const x = await prisma.branch.create({
        data: {
          name,
        },
      });

      await audit(req, "CREATE", "BRANCH", x.id, {
        name,
      });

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
  "/api/branches/:id",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const name = String(req.body.name || "").trim();

      if (!name) {
        return fail(res, 400, "Branch name is required");
      }

      const x = await prisma.branch.update({
        where: {
          id: num(req.params.id),
        },
        data: {
          name,
        },
      });

      await audit(req, "UPDATE", "BRANCH", x.id, {
        name,
      });

      res.json(x);
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "Branch already exists"
          : "Could not update branch",
      );
    }
  },
);

app.get("/api/designations", auth, async (_req, res) => {
  try {
    res.json(
      await prisma.designation.findMany({
        orderBy: {
          title: "asc",
        },
      }),
    );
  } catch {
    fail(res, 500, "Could not load designations");
  }
});

app.post(
  "/api/designations",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const title = String(req.body.title || "").trim();

      if (!title) {
        return fail(res, 400, "Designation title is required");
      }

      const x = await prisma.designation.create({
        data: {
          title,
        },
      });

      await audit(req, "CREATE", "DESIGNATION", x.id, {
        title,
      });

      res.status(201).json(x);
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "Designation already exists"
          : "Could not create designation",
      );
    }
  },
);

app.patch(
  "/api/designations/:id",
  auth,
  allow(Role.ADMIN, Role.HR),
  async (req, res) => {
    try {
      const title = String(req.body.title || "").trim();

      if (!title) {
        return fail(res, 400, "Designation title is required");
      }

      const x = await prisma.designation.update({
        where: {
          id: num(req.params.id),
        },
        data: {
          title,
        },
      });

      await audit(req, "UPDATE", "DESIGNATION", x.id, {
        title,
      });

      res.json(x);
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "Designation already exists"
          : "Could not update designation",
      );
    }
  },
);

app.get("/api/employees", auth, anyPermission("EMPLOYEE_VIEW", "EMPLOYEE_CREATE", "EMPLOYEE_EDIT"), async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();

    const departmentId = req.query.departmentId
      ? num(req.query.departmentId)
      : undefined;

    const status = req.query.status ? String(req.query.status) : undefined;

    const where = {};

    if (q) {
      where.OR = [
        {
          employeeCode: {
            contains: q,
            mode: "insensitive",
          },
        },
        {
          firstName: {
            contains: q,
            mode: "insensitive",
          },
        },
        {
          lastName: {
            contains: q,
            mode: "insensitive",
          },
        },
        {
          email: {
            contains: q,
            mode: "insensitive",
          },
        },
      ];
    }

    if (departmentId) {
      where.departmentId = departmentId;
    }

    if (status) {
      where.status = status;
    }

    // Employee permissions never expand directory reads beyond the signed-in employee.
    if (req.user.role === Role.EMPLOYEE) {
      where.id = req.user.employeeId || -1;
    }

    res.json(
      await prisma.employee.findMany({
        where,
        include: employeeInclude,
        orderBy: [
          {
            firstName: "asc",
          },
          {
            lastName: "asc",
          },
        ],
        take: 1000,
      }),
    );
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not load employees");
  }
});

app.get("/api/employees/:id", auth, anyPermission("EMPLOYEE_VIEW", "EMPLOYEE_EDIT"), async (req, res) => {
  try {
    const id = num(req.params.id);

    if (req.user.role === Role.EMPLOYEE && !isEmployee(req, id)) {
      return fail(res, 403, "Own employee record only");
    }

    const employee = await prisma.employee.findUnique({
      where: {
        id,
      },
      include: employeeInclude,
    });

    if (!employee) {
      return fail(res, 404, "Employee not found");
    }

    const canViewMembershipIds = req.user.role === Role.ADMIN || await hasPermission(req.user.id, req.user.role, "PAYROLL_CONFIG_VIEW");
    const statutoryEnrollments = await prisma.statutoryEnrollment.findMany({
      where: { employeeId: id },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
    });
    res.json({
      ...employee,
      statutoryEnrollments: statutoryEnrollments.map((row) => ({ ...row, externalId: canViewMembershipIds ? row.externalId : null })),
    });
  } catch {
    fail(res, 500, "Could not load employee");
  }
});

app.post(
  "/api/employees",
  auth,
  permission("EMPLOYEE_CREATE"),
  async (req, res) => {
    try {
      const {
        firstName,
        middleName,
        lastName,
        email,
        phone,
        departmentId,
        designationId,
        branchId,
        address,
        gender,
        dateOfBirth,
        joiningDate,
        joinDate,
        basicSalary,
        housingAllowance,
        transportAllowance,
        otherAllowance,
        overtimeRate,
      } = req.body;

      const emailCheck = validateEmail(email);
      if (!emailCheck.valid) return fail(res, 400, emailCheck.message);
      if (phone && !normalizeNepalPhone(phone)) return fail(res, 400, "Enter a valid Nepal mobile number, e.g. 98XXXXXXXX or +97798XXXXXXXX.");
      if (dateOfBirth) { const dob = parseStrictDate(dateOfBirth, "Date of birth"); if (!dob.valid) return fail(res, 400, dob.message); }
      const joining = parseStrictDate(joiningDate || joinDate || new Date(), "Joining date");
      if (!joining.valid) return fail(res, 400, joining.message);
      if (dateOfBirth && new Date(dateOfBirth) >= new Date(joiningDate || joinDate || new Date())) return fail(res, 400, "Date of birth must be before the joining date.");
      if (!firstName || !lastName || !email || !departmentId) {
        return fail(
          res,
          400,
          "First name, last name, email and department are required",
        );
      }

      if (String(firstName).length > 80 || String(lastName).length > 80 || String(middleName || "").length > 80 || String(address || "").length > 500) return fail(res, 400, "Name fields must be 80 characters or fewer and address must be 500 characters or fewer.");
      const result = await prisma.$transaction(async (tx) => {
        const normalizedEmail = normalizeEmail(email);

        const existing = await tx.employee.findFirst({ where: { email: { equals: normalizedEmail, mode: "insensitive" } } });

        if (existing) {
          throw new Error("Employee email already exists");
        }

        const employeeCode = await generateEmployeeCode(
          tx,
          num(departmentId),
          firstName,
          lastName,
        );
        if (!validateEmployeeCode(employeeCode)) throw new Error("Generated employee ID does not match the configured department-code/sequence/initials format. Check the department code.");

        const existingAccount = await tx.user.findFirst({ where: { email: { equals: normalizedEmail, mode: "insensitive" } } });
        if (existingAccount?.employeeId) {
          throw new Error("This login account is already linked to another employee profile. Resolve that existing link before creating another employee record.");
        }
        if (existingAccount) {
          const pendingLink = await tx.accountLinkRequest.findFirst({ where: { requesterId: existingAccount.id, status: AccountLinkStatus.PENDING } });
          if (pendingLink) throw new Error("This login already has an employee account-link request awaiting review.");
        }

        const employee = await tx.employee.create({
          data: {
            employeeCode,
            firstName: String(firstName).trim(),
            middleName: middleName ? String(middleName).trim() : null,
            lastName: String(lastName).trim(),
            email: normalizedEmail,
            phone: phone ? normalizeNepalPhone(phone) : null,
            departmentId: num(departmentId),
            designationId: designationId ? num(designationId) : null,
            branchId: branchId ? num(branchId) : null,
            address: address || null,
            gender: gender || null,
            dateOfBirth: dateOfBirth ? dateOnly(dateOfBirth) : null,
            joiningDate: dateOnly(joiningDate || joinDate || new Date()),
            status: "ACTIVE",
          },
        });

        const initialBasic = Number(basicSalary || 0);
        const salaryData = {
          basicSalary: initialBasic,
          housingAllowance: Number(housingAllowance || 0),
          transportAllowance: Number(transportAllowance || 0),
          otherAllowance: Number(otherAllowance || 0),
          overtimeRate: Number(overtimeRate || 0),
        };
        if (Object.values(salaryData).some((value) => !Number.isFinite(value) || value < 0 || value > 999999999999)) {
          throw new Error("Salary amounts must be valid non-negative numbers within the supported limit");
        }
        if (Object.values(salaryData).some((value) => value > 0) && initialBasic <= 0) throw new Error("Basic salary must be greater than zero when a salary structure is supplied.");
        if (initialBasic > 0) {
          await tx.salaryStructure.create({
            data: { employeeId: employee.id, ...salaryData, effectiveFrom: dateOnly(joiningDate || joinDate || new Date()) },
          });
        }

        if (existingAccount) {
          const accountLinkRequest = await tx.accountLinkRequest.create({
            data: { requesterId: existingAccount.id, employeeCode: employee.employeeCode, reason: "Employee profile created for an existing unlinked login; Admin verification required." },
          });
          return { employee, linkedUser: existingAccount, rawActivationToken: null, accountLinkRequest };
        }

        const rawActivationToken = randomToken();
        const generatedPasswordHash = await passwordHash(crypto.randomBytes(24).toString("hex"));
        const linkedUser = await tx.user.create({
          data: { email: normalizedEmail, passwordHash: generatedPasswordHash, role: Role.EMPLOYEE, employeeId: employee.id, mustChangePassword: true },
        });
        await tx.passwordResetToken.create({
          data: { userId: linkedUser.id, tokenHash: hashToken(rawActivationToken), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), type: PasswordTokenType.ACTIVATION },
        });
        return { employee, linkedUser, rawActivationToken, accountLinkRequest: null };
      });

      const employee = result.employee;
      await audit(req, "CREATE", "EMPLOYEE", employee.id, {
        employeeCode: employee.employeeCode,
        departmentId: employee.departmentId,
        linkedUserId: result.accountLinkRequest ? null : result.linkedUser.id,
        accountLinkPending: Boolean(result.accountLinkRequest),
      });
      if (result.accountLinkRequest) {
        await notify(result.linkedUser.id, "Employee profile ready for account linking", `An employee profile (${employee.employeeCode}) has been created using your login email. An Admin must verify and approve the link.`, "ACCOUNT_LINK");
        const admins = await prisma.user.findMany({ where: { role: Role.ADMIN, isActive: true }, select: { id: true } });
        await Promise.all(admins.map((a) => notify(a.id, "Account linking review required", `Verify the existing login and employee profile ${employee.employeeCode}.`, "ACCOUNT_LINK")));
      } else {
        await audit(req, "ACCOUNT_CREATED", "USER", result.linkedUser.id, { role: Role.EMPLOYEE, accountType: "EMPLOYEE_LINKED", employeeId: employee.id });
        await notify(result.linkedUser.id, "Employee account created", "Your employee profile is ready. Use the secure activation link to set your password.", "SECURITY");
        const activationUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${result.rawActivationToken}`;
        await sendSecurityEmail({ to: employee.email, subject: "Activate your PayrollPro employee account", html: `<p>Your PayrollPro employee profile has been created.</p><p><strong>Employee ID:</strong> ${employee.employeeCode}</p><p><a href="${activationUrl}">Activate your account and set your password</a></p><p>This link expires in 24 hours.</p>` }).catch((emailError) => logger.error("Employee activation email failed:", emailError));
      }

      const completeEmployee = await prisma.employee.findUnique({
        where: { id: employee.id },
        include: employeeInclude,
      });
      res.status(201).json({
        ...completeEmployee,
        account: result.accountLinkRequest
          ? { email: result.linkedUser.email, role: result.linkedUser.role, linked: false, linkRequestId: result.accountLinkRequest.id, linkStatus: "PENDING_ADMIN_REVIEW" }
          : { email: result.linkedUser.email, role: result.linkedUser.role, linked: true, activationToken: process.env.NODE_ENV === "production" ? undefined : result.rawActivationToken },
      });
    } catch (e) {
      logger.error(e);

      handleRouteError(res, e, "Could not create employee", req);
    }
  },
);

app.post(
  "/api/employees/:id/create-account",
  auth,
  allow(Role.ADMIN, Role.HR),
  permission("EMPLOYEE_EDIT"),
  async (req, res) => {
    try {
      const employeeId = num(req.params.id);
      const employee = await prisma.employee.findUnique({
        where: { id: employeeId },
        include: { user: true },
      });
      if (!employee) return fail(res, 404, "Employee not found");
      if (employee.user) return fail(res, 409, "This employee already has a linked user account");

      let user = await prisma.user.findUnique({ where: { email: employee.email } });
      let activationToken;
      let accountCreated = false;
      if (user) {
        if (user.role !== Role.EMPLOYEE || (user.employeeId && user.employeeId !== employee.id)) {
          return fail(res, 409, "An incompatible account already uses this employee email");
        }
        user = await prisma.user.update({
          where: { id: user.id },
          data: { employeeId: employee.id },
        });
      } else {
        activationToken = randomToken();
        user = await prisma.$transaction(async (tx) => {
          const createdUser = await tx.user.create({
            data: {
              email: employee.email,
              passwordHash: await passwordHash(crypto.randomBytes(24).toString("hex")),
              role: Role.EMPLOYEE,
              employeeId: employee.id,
              mustChangePassword: true,
            },
          });
          await tx.passwordResetToken.create({
            data: {
              userId: createdUser.id,
              tokenHash: hashToken(activationToken),
              expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
              type: PasswordTokenType.ACTIVATION,
            },
          });
          return createdUser;
        });
        accountCreated = true;
      }

      await audit(req, accountCreated ? "ACCOUNT_CREATED" : "EMPLOYEE_ACCOUNT_LINKED", "USER", user.id, {
        role: Role.EMPLOYEE,
        employeeId: employee.id,
      });
      await notify(user.id, "Employee account linked", "Your PayrollPro login is now linked to your employee profile.", "SECURITY");
      if (activationToken) {
        const activationUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${activationToken}`;
        await sendSecurityEmail({
          to: employee.email,
          subject: "Activate your PayrollPro employee account",
          html: `<p>Your PayrollPro employee profile is ready.</p><p><strong>Employee ID:</strong> ${employee.employeeCode}</p><p><a href="${activationUrl}">Activate your account and set your password</a></p><p>This link expires in 24 hours.</p>`,
        }).catch((emailError) => logger.error("Employee activation email failed:", emailError));
      }
      res.status(accountCreated ? 201 : 200).json({
        message: accountCreated ? "Employee login account created" : "Existing employee login linked",
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        account: { email: user.email, role: user.role, activationToken: process.env.NODE_ENV === "production" ? undefined : activationToken },
      });
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not create or link employee account");
    }
  },
);

app.get("/api/profile-change-requests/me", auth, async (req, res) => {
  try {
    if (!req.user.employeeId) return res.json([]);
    const rows = await prisma.profileChangeRequest.findMany({ where: { requesterId: req.user.id }, orderBy: { createdAt: "desc" }, take: 50 });
    res.json(rows);
  } catch { fail(res, 500, "Could not load profile-change requests"); }
});

app.post("/api/profile-change-requests", auth, async (req, res) => {
  try {
    const employeeId = req.user.employeeId;
    if (!employeeId) return fail(res, 403, "Your account is not linked to an employee profile");
    const allowed = ["firstName", "middleName", "lastName", "phone", "address", "gender", "maritalStatus", "dateOfBirth"];
    const changes = {};
    for (const key of allowed) {
      if (req.body?.[key] === undefined) continue;
      const value = req.body[key];
      if (["firstName", "lastName"].includes(key) && !String(value || "").trim()) return fail(res, 400, `${key} is required`);
      if (key === "dateOfBirth") {
        if (value) { const check = parseStrictDate(value, "Date of birth"); if (!check.valid) return fail(res, 400, check.message); }
        changes[key] = value ? dateOnly(value).toISOString() : null;
      } else if (key === "phone") {
        if (value && !normalizeNepalPhone(value)) return fail(res, 400, "Enter a valid Nepal mobile number, e.g. 98XXXXXXXX or +97798XXXXXXXX.");
        changes[key] = value ? normalizeNepalPhone(value) : null;
      } else changes[key] = value === "" ? null : value;
    }
    if (!Object.keys(changes).length) return fail(res, 400, "Provide at least one profile field to change");
    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    const pending = await prisma.profileChangeRequest.findFirst({ where: { requesterId: req.user.id, status: "PENDING" } });
    if (pending) return fail(res, 409, "You already have a pending profile-change request");
    const diff = Object.fromEntries(Object.entries(changes).filter(([k,v]) => String(employee[k] ?? "") !== String(v ?? "")));
    if (!Object.keys(diff).length) return fail(res, 400, "The submitted details match your current profile");
    const row = await prisma.profileChangeRequest.create({ data: { employeeId, requesterId: req.user.id, changes: diff, reason: String(req.body.reason || "").trim() || null } });
    await audit(req, "PROFILE_CHANGE_SUBMITTED", "PROFILE_CHANGE_REQUEST", row.id, { fields: Object.keys(diff) });
    const reviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.HR] } }, select: { id: true } });
    await Promise.all(reviewers.map((u) => notify(u.id, "Profile change awaiting review", `A profile-change request for ${employee.employeeCode} needs review.`, "PROFILE")));
    res.status(201).json(row);
  } catch (e) { logger.error(e); fail(res, 400, "Could not submit profile-change request"); }
});

app.get("/api/profile-change-requests", auth, async (req, res) => {
  try {
    if (![Role.ADMIN, Role.HR].includes(req.user.role) || !(await hasPermission(req.user.id, req.user.role, "EMPLOYEE_EDIT"))) return fail(res, 403, "HR/Admin employee-edit permission required");
    const rows = await prisma.profileChangeRequest.findMany({ where: { status: req.query.status ? String(req.query.status).toUpperCase() : "PENDING" }, include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, branchId: true } }, requester: { select: { id: true, email: true } } }, orderBy: { createdAt: "asc" }, take: 200 });
    res.json(rows);
  } catch { fail(res, 500, "Could not load profile-change queue"); }
});

app.patch("/api/profile-change-requests/:id/review", auth, async (req, res) => {
  try {
    if (![Role.ADMIN, Role.HR].includes(req.user.role) || !(await hasPermission(req.user.id, req.user.role, "EMPLOYEE_EDIT"))) return fail(res, 403, "HR/Admin employee-edit permission required");
    const id = num(req.params.id), decision = String(req.body.decision || "").toUpperCase();
    if (!["APPROVE", "REJECT"].includes(decision)) return fail(res, 400, "Decision must be APPROVE or REJECT");
    const reason = String(req.body.reason || "").trim();
    if (decision === "REJECT" && reason.length < 5) return fail(res, 400, "Provide a rejection reason of at least 5 characters");
    const result = await prisma.$transaction(async (tx) => {
      const request = await tx.profileChangeRequest.findUnique({ where: { id } });
      if (!request || request.status !== "PENDING") throw new Error("REQUEST_NOT_PENDING");
      if (request.requesterId === req.user.id) throw new Error("SELF_REVIEW_NOT_ALLOWED");
      const updated = await tx.profileChangeRequest.update({ where: { id }, data: { status: decision === "APPROVE" ? "APPROVED" : "REJECTED", reviewerId: req.user.id, reviewReason: reason || null, reviewedAt: new Date() } });
      if (decision === "APPROVE") {
        const changes = { ...request.changes };
        if (changes.dateOfBirth) changes.dateOfBirth = new Date(changes.dateOfBirth);
        await tx.employee.update({ where: { id: request.employeeId }, data: changes });
      }
      return updated;
    });
    await audit(req, `PROFILE_CHANGE_${decision}D`, "PROFILE_CHANGE_REQUEST", id, { reason });
    const outcomeLabel = decision === "APPROVE" ? "approved" : "rejected";
    await notify(result.requesterId, `Profile change ${outcomeLabel}`, `Your profile-change request was ${outcomeLabel}.${reason ? ` Reason: ${reason}` : ""}`, "PROFILE");
    res.json(result);
  } catch (e) {
    if (e.message === "REQUEST_NOT_PENDING") return fail(res, 409, "This request has already been reviewed");
    if (e.message === "SELF_REVIEW_NOT_ALLOWED") return fail(res, 403, "You cannot review your own profile-change request");
    logger.error(e); fail(res, 400, "Could not review profile-change request");
  }
});

app.patch(
  "/api/employees/:id",
  auth,
  (req, res, next) => {
    const targetId = num(req.params.id);
    if (req.user?.employeeId && req.user.employeeId === targetId) return next();
    return permission("EMPLOYEE_EDIT")(req, res, next);
  },
  async (req, res) => {
    try {
      const id = num(req.params.id);

      if (req.user.role === Role.EMPLOYEE && !isEmployee(req, id)) {
        return fail(res, 403, "Own employee record only");
      }
      const before = await prisma.employee.findUnique({
        where: {
          id,
        },
      });

      if (!before) {
        return fail(res, 404, "Employee not found");
      }

      const isOwnProfile = req.user.employeeId === id;
      if (isOwnProfile) {
        return fail(res, 403, "Submit a profile-change request for HR/Admin review instead of editing your own profile directly");
      }
      const allowed = isOwnProfile
        ? ["firstName", "middleName", "lastName", "phone", "address", "gender", "maritalStatus", "dateOfBirth"]
        : [
            "firstName", "middleName", "lastName", "email", "phone",
            "departmentId", "designationId", "branchId", "address", "gender",
            "dateOfBirth", "joiningDate", "status", "terminationDate", "separationType", "separationReason",
          ];

      const data = {};
      if (req.body.email !== undefined) {
        const check = validateEmail(req.body.email); if (!check.valid) return fail(res, 400, check.message);
        const duplicate = await prisma.employee.findFirst({ where: { id: { not: id }, email: { equals: check.value, mode: "insensitive" } }, select: { id: true } });
        const duplicateUser = await prisma.user.findFirst({ where: { email: { equals: check.value, mode: "insensitive" }, employeeId: { not: id } }, select: { id: true, employeeId: true } });
        if (duplicate || (duplicateUser && duplicateUser.employeeId !== id)) return fail(res, 409, "This email address is already used by another employee or login account.");
      }
      if (req.body.phone !== undefined && req.body.phone && !normalizeNepalPhone(req.body.phone)) return fail(res, 400, "Enter a valid Nepal mobile number, e.g. 98XXXXXXXX or +97798XXXXXXXX.");
      for (const field of ["dateOfBirth", "joiningDate", "terminationDate"]) { if (req.body[field]) { const label = field === "dateOfBirth" ? "Date of birth" : field === "joiningDate" ? "Joining date" : "Last working date"; const check = parseStrictDate(req.body[field], label); if (!check.valid) return fail(res, 400, check.message); } }

      if (String(req.body.status || before.status).toUpperCase() === "TERMINATED") {
        if (!req.body.terminationDate && !before.terminationDate) return fail(res, 400, "Enter the employee's last working date before marking the employee terminated.");
        if (!String(req.body.separationType || before.separationType || "").trim()) return fail(res, 400, "Select a separation type before terminating the employee.");
        if (String(req.body.separationReason ?? before.separationReason ?? "").trim().length < 8) return fail(res, 400, "Provide a separation reason of at least 8 characters.");
      }

      for (const key of allowed) {
        if (req.body[key] === undefined) {
          continue;
        }

        if (["departmentId", "designationId", "branchId"].includes(key)) {
          data[key] =
            req.body[key] === null || req.body[key] === ""
              ? null
              : num(req.body[key]);
        } else if (["dateOfBirth", "joiningDate", "terminationDate"].includes(key)) {
          data[key] =
            req.body[key] === null || req.body[key] === ""
              ? null
              : dateOnly(req.body[key]);
        } else if (key === "email") {
          data[key] = normalizeEmail(req.body[key]);
        } else if (key === "phone") {
          data[key] = req.body[key] ? normalizeNepalPhone(req.body[key]) : null;
        } else {
          data[key] = req.body[key];
        }
      }

      let activationToken = null;
      const employee = await prisma.$transaction(async (tx) => {
        const updatedEmployee = await tx.employee.update({ where: { id }, data, include: employeeInclude });
        if (["TERMINATED", "INACTIVE"].includes(String(data.status || "").toUpperCase())) {
          const separatedUser = await tx.user.findUnique({ where: { employeeId: id }, select: { id: true } });
          if (separatedUser) {
            await tx.user.update({ where: { id: separatedUser.id }, data: { isActive: false } });
            await tx.session.updateMany({ where: { userId: separatedUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
            await tx.passwordResetToken.updateMany({ where: { userId: separatedUser.id, usedAt: null }, data: { usedAt: new Date() } });
          }
        }
        if (data.email && data.email !== before.email) {
          const linkedUser = await tx.user.findUnique({ where: { employeeId: id } });
          if (linkedUser) {
            activationToken = randomToken();
            await tx.user.update({ where: { id: linkedUser.id }, data: { email: data.email, isActive: false, activatedAt: null, mustChangePassword: true } });
            await tx.session.updateMany({ where: { userId: linkedUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
            await tx.passwordResetToken.updateMany({ where: { userId: linkedUser.id, type: PasswordTokenType.ACTIVATION, usedAt: null }, data: { usedAt: new Date() } });
            await tx.passwordResetToken.create({ data: { userId: linkedUser.id, tokenHash: hashToken(activationToken), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), type: PasswordTokenType.ACTIVATION } });
          }
        }
        return updatedEmployee;
      });

      if (activationToken) {
        const activationUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${activationToken}`;
        await sendSecurityEmail({ to: employee.email, subject: "Verify your updated PayrollPro email", html: `<p>Your employee account email was changed by an authorized administrator.</p><p><a href="${activationUrl}">Verify this email and reactivate your account</a></p><p>This link expires in 24 hours.</p>` }).catch((mailError) => logger.error("Updated employee email verification failed:", mailError));
      }

      await audit(req, "UPDATE", "EMPLOYEE", id, {
        changes: changedFields(before, employee, allowed),
        emailVerificationReset: Boolean(activationToken),
      });

      res.json(employee);
    } catch (e) {
      fail(
        res,
        400,
        e.code === "P2002"
          ? "Employee email already exists"
          : "Could not update employee",
      );
    }
  },
);

app.patch(
  "/api/employees/:id/status",
  auth,
  allow(Role.ADMIN, Role.HR),
  permission("EMPLOYEE_EDIT"),
  async (req, res) => {
    try {
      const id = num(req.params.id);
      const status = String(req.body.status || "").toUpperCase();

      if (!status) {
        return fail(res, 400, "Status is required");
      }

      if (!["ACTIVE", "INACTIVE", "TERMINATED", "ON_LEAVE"].includes(status)) return fail(res, 400, "Choose a valid employment status.");
      const before = await prisma.employee.findUnique({ where: { id }, include: { user: { select: { id: true, isActive: true } } } });
      if (!before) return fail(res, 404, "Employee not found.");
      const separationType = String(req.body.separationType || before.separationType || "").trim();
      const separationReason = String(req.body.separationReason || before.separationReason || "").trim();
      let terminationDate = before.terminationDate;
      if (req.body.terminationDate !== undefined) {
        const parsed = req.body.terminationDate ? parseStrictDate(req.body.terminationDate, "Last working date") : { valid: false, message: "Last working date is required for separation." };
        if (!parsed.valid) return fail(res, 400, parsed.message || "Enter a valid last working date.");
        terminationDate = dateOnly(req.body.terminationDate);
      }
      if (status === "TERMINATED" && (!terminationDate || !separationType || separationReason.length < 8)) return fail(res, 400, "For termination, provide the last working date, separation type and a reason of at least 8 characters.");
      const employee = await prisma.$transaction(async (tx) => {
        const updated = await tx.employee.update({ where: { id }, data: { status, ...(status === "TERMINATED" ? { terminationDate, separationType, separationReason } : {}) }, include: employeeInclude });
        if (["TERMINATED", "INACTIVE"].includes(status) && before.user) {
          await tx.user.update({ where: { id: before.user.id }, data: { isActive: false } });
          await tx.session.updateMany({ where: { userId: before.user.id, revokedAt: null }, data: { revokedAt: new Date() } });
          await tx.passwordResetToken.updateMany({ where: { userId: before.user.id, usedAt: null }, data: { usedAt: new Date() } });
        }
        return updated;
      });

      await audit(req, status === "TERMINATED" ? "EMPLOYEE_SEPARATED" : "STATUS_CHANGED", "EMPLOYEE", id, {
        previousStatus: before.status, status, terminationDate: terminationDate?.toISOString?.() || null,
        separationType: status === "TERMINATED" ? separationType : null,
        separationReason: status === "TERMINATED" ? separationReason : null,
        linkedLoginDeactivated: Boolean(before.user && ["TERMINATED", "INACTIVE"].includes(status)),
      });

      res.json(employee);
    } catch {
      fail(res, 400, "Could not update employee status");
    }
  },
);

app.post(
  "/api/attendance/:id/approve-check-in",
  auth,
  permission("ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const x = await prisma.attendance.update({
        where: {
          id,
        },
        data: {
          checkInStatus: AttendanceApprovalStatus.APPROVED,
          checkInApprovedById: req.user.id,
          checkInApprovedAt: new Date(),
        },
        include: attendanceInclude,
      });

      await audit(req, "ATTENDANCE_CHECK_IN_APPROVED", "ATTENDANCE", id, {});

      res.json(x);
    } catch {
      fail(res, 400, "Could not approve check-in");
    }
  },
);

app.post(
  "/api/attendance/:id/approve-check-out",
  auth,
  permission("ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const x = await prisma.attendance.update({
        where: {
          id,
        },
        data: {
          checkOutStatus: AttendanceApprovalStatus.APPROVED,
          checkOutApprovedById: req.user.id,
          checkOutApprovedAt: new Date(),
        },
        include: attendanceInclude,
      });

      await audit(req, "ATTENDANCE_CHECK_OUT_APPROVED", "ATTENDANCE", id, {});

      res.json(x);
    } catch {
      fail(res, 400, "Could not approve check-out");
    }
  },
);

app.get("/api/attendance", auth, anyPermission("ATTENDANCE_VIEW", "ATTENDANCE_EDIT"), async (req, res) => {
  try {
    const where = {};

    if (req.query.employeeId) {
      where.employeeId = num(req.query.employeeId);
    }

    if (req.query.from || req.query.to) {
      where.workDate = {};
      if (req.query.from) where.workDate.gte = dateOnly(req.query.from);
      if (req.query.to) {
        const end = dateOnly(req.query.to);
        end.setDate(end.getDate() + 1);
        where.workDate.lt = end;
      }
    } else if (req.query.date) {
      const d = dateOnly(req.query.date);
      const next = dateOnly(req.query.date);
      next.setDate(next.getDate() + 1);
      where.workDate = { gte: d, lt: next };
    }

    if (req.user.role === Role.EMPLOYEE) {
      if (!req.user.employeeId) return res.json([]);
      where.employeeId = req.user.employeeId;
    }

    const rows = await prisma.attendance.findMany({ where, include: attendanceInclude, orderBy: [{ workDate: "desc" }, { employeeId: "asc" }], take: 1000 });
    if (req.user.role === Role.EMPLOYEE && req.user.employeeId) {
      const clock = nepalClockParts();
      const today = dateOnly(`${clock.date}T00:00:00`);
      const current = rows.find((row) => dateOnly(row.workDate).getTime() === today.getTime());
      if (current?.checkIn && !current.checkOut && current.checkInStatus === AttendanceApprovalStatus.APPROVED) {
        const schedule = await applicableWorkSchedule(req.user.employeeId, today);
        const [eh, em] = String(schedule?.endTime || "17:00").split(":").map(Number);
        const approvedOvertime = await prisma.overtimeRequest.aggregate({ where: { employeeId: req.user.employeeId, overtimeDate: { gte: today, lt: new Date(today.getTime() + 86400000) }, status: OvertimeStatus.APPROVED }, _sum: { durationHours: true } });
        const expectedEnd = eh * 60 + em + Math.round(Number(approvedOvertime._sum.durationHours || 0) * 60);
        if (clock.hour * 60 + clock.minute > expectedEnd) {
          current.checkOutRequired = true;
          const title = "Check-out required";
          const alreadySent = await prisma.notification.findFirst({ where: { userId: req.user.id, title, message: { contains: clock.date }, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } }, select: { id: true } });
          if (!alreadySent) await notify(req.user.id, title, `Your attendance for ${clock.date} is still checked in after your scheduled work hours. Please check out or contact HR if you are working approved overtime.`, "ATTENDANCE");
        }
      }
    }
    res.json(rows);
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not load attendance");
  }
});

app.get("/api/attendance/me", auth, anyPermission("ATTENDANCE_VIEW", "ATTENDANCE_EDIT"), async (req, res) => {
  try {
    if (!req.user.employeeId) return res.json([]);
    res.json(
      await prisma.attendance.findMany({
        where: { employeeId: req.user.employeeId },
        include: attendanceInclude,
        orderBy: { workDate: "desc" },
        take: 500,
      }),
    );
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not load your attendance");
  }
});

app.get(
  "/api/attendance/pending",
  auth,
  permission("ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      const where = { status: AttendanceApprovalStatus.PENDING };
      if (req.query.type) {
        const type = String(req.query.type).toUpperCase();
        if (type !== "CHECK_IN" && type !== "CHECK_OUT") {
          return fail(res, 400, "Invalid attendance request type");
        }
        where.type = type;
      }

      const requests = await prisma.attendanceRequest.findMany({
        where,
        include: {
          attendance: { include: { employee: true } },
          recordedBy: { select: { id: true, email: true, role: true } },
          reviewedBy: { select: { id: true, email: true, role: true } },
        },
        orderBy: { createdAt: "asc" },
        take: 500,
      });

      res.json(requests);
    } catch (e) {
      logger.error(e);
      fail(res, 500, "Could not load pending attendance approvals");
    }
  },
);

app.post(
  "/api/attendance/check-in",
  auth,
  anyPermission("ATTENDANCE_VIEW", "ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      if (!req.user.employeeId) {
        return fail(res, 400, "Employee account is not linked");
      }

      const clock = nepalClockParts();
      const workDate = dateOnly(`${clock.date}T00:00:00`);
      const schedule = await applicableWorkSchedule(req.user.employeeId, workDate);
      const minuteOfDay = clock.hour * 60 + clock.minute;
      const [startHour, startMinute] = String(schedule?.startTime || "09:00").split(":").map(Number);
      const shiftStart = startHour * 60 + startMinute;
      const checkInStart = Math.max(0, shiftStart - Number(schedule.checkInEarlyMinutes ?? 60));
      const checkInEnd = Math.min(1439, shiftStart + Number(schedule.checkInLateMinutes ?? 120));
      const formatMinute = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
      if (!schedule?.workingWeekdays?.includes(clock.weekday)) return fail(res, 400, "Today is not a scheduled working day. Contact HR if you have an approved exception.");
      const companyHoliday = await prisma.holiday.findFirst({ where: { isActive: true, type: { in: ["PUBLIC", "COMPANY"] }, holidayDate: { lte: workDate }, OR: [{ branchId: null }, { branchId: schedule.employeeBranchId }], AND: [{ OR: [{ endDate: null, holidayDate: { gte: workDate } }, { endDate: { gte: workDate } }] }] }, select: { id: true, name: true } });
      if (companyHoliday) return fail(res, 400, `Attendance check-in is not available on the ${companyHoliday.name} holiday unless HR records an approved exception.`);
      if (minuteOfDay < checkInStart || minuteOfDay > checkInEnd) return fail(res, 400, `Check-in is available from ${formatMinute(checkInStart)} until ${formatMinute(checkInEnd)} Nepal time for this schedule.`);

      const existing = await prisma.attendance.findUnique({
        where: {
          employeeId_workDate: {
            employeeId: req.user.employeeId,
            workDate,
          },
        },
        include: {
          requests: {
            where: { type: "CHECK_IN" },
            orderBy: { createdAt: "desc" },
            take: 1,
          },
        },
      });

      if (existing?.checkInStatus === AttendanceApprovalStatus.APPROVED) {
        return fail(res, 400, "Your check-in is already approved");
      }

      if (
        existing?.requests?.[0]?.status === AttendanceApprovalStatus.PENDING
      ) {
        return fail(res, 400, "A check-in request is already pending");
      }

      const checkIn = new Date();
      let attendance;

      if (existing) {
        attendance = await prisma.attendance.update({
          where: { id: existing.id },
          data: {
            checkIn,
            checkInRecordedById: req.user.id,
            checkInStatus: AttendanceApprovalStatus.PENDING,
            checkInApprovedById: null,
            checkInApprovedAt: null,
            workedDurationMinutes: null,
            status: AttendanceStatus.PRESENT,
          },
        });
      } else {
        attendance = await prisma.attendance.create({
          data: {
            employeeId: req.user.employeeId,
            workDate,
            checkIn,
            checkInRecordedById: req.user.id,
            checkInStatus: AttendanceApprovalStatus.PENDING,
            status: AttendanceStatus.PRESENT,
          },
        });
      }

      if (!attendance?.id) {
        return fail(res, 400, "Could not create attendance row");
      }

      const request = await prisma.attendanceRequest.create({
        data: {
          attendanceId: attendance.id,
          type: "CHECK_IN",
          eventTime: checkIn,
          status: AttendanceApprovalStatus.PENDING,
          recordedById: req.user.id,
        },
      });

      await audit(req, "CHECK_IN", "ATTENDANCE", attendance.id, {
        employeeId: attendance.employeeId,
        requestId: request.id,
        workDate: attendance.workDate,
      });

      const result = await prisma.attendance.findUnique({
        where: { id: attendance.id },
        include: attendanceInclude,
      });

      return res.json(result);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not check in");
    }
  },
);

app.post(
  "/api/attendance/check-out",
  auth,
  anyPermission("ATTENDANCE_VIEW", "ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      if (!req.user.employeeId) {
        return fail(res, 400, "Employee account is not linked");
      }

      const workDate = dateOnly(new Date());

      const row = await prisma.attendance.findUnique({
        where: {
          employeeId_workDate: {
            employeeId: req.user.employeeId,
            workDate,
          },
        },
        include: {
          requests: {
            where: { type: "CHECK_OUT" },
            orderBy: { createdAt: "desc" },
            take: 1,
          },
        },
      });

      if (!row?.checkIn) {
        return fail(res, 400, "You must check in first");
      }
      if (new Date() <= new Date(row.checkIn)) return fail(res, 400, "Check-out must be later than check-in.");

      if (row.checkInStatus !== AttendanceApprovalStatus.APPROVED) {
        return fail(
          res,
          400,
          "Your check-in must be approved before you can check out",
        );
      }

      if (row.checkOutStatus === AttendanceApprovalStatus.APPROVED) {
        return fail(res, 400, "Your check-out is already approved");
      }

      if (row.requests?.[0]?.status === AttendanceApprovalStatus.PENDING) {
        return fail(res, 400, "A check-out request is already pending");
      }

      const checkOut = new Date();

      const attendance = await prisma.attendance.update({
        where: { id: row.id },
        data: {
          checkOut,
          checkOutRecordedById: req.user.id,
          checkOutStatus: AttendanceApprovalStatus.PENDING,
          checkOutApprovedById: null,
          checkOutApprovedAt: null,
          workedDurationMinutes: null,
        },
      });

      const request = await prisma.attendanceRequest.create({
        data: {
          attendanceId: attendance.id,
          type: "CHECK_OUT",
          eventTime: checkOut,
          status: AttendanceApprovalStatus.PENDING,
          recordedById: req.user.id,
        },
      });

      await audit(req, "CHECK_OUT", "ATTENDANCE", attendance.id, {
        employeeId: attendance.employeeId,
        requestId: request.id,
        workDate: attendance.workDate,
      });

      const result = await prisma.attendance.findUnique({
        where: { id: attendance.id },
        include: attendanceInclude,
      });

      return res.json(result);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not check out");
    }
  },
);

app.post(
  "/api/attendance",
  auth,
  permission("ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      const employeeId = num(req.body.employeeId);
      if (!employeeId || !req.body.workDate) {
        return fail(res, 400, "Employee and work date are required");
      }

      const workDate = dateOnly(req.body.workDate);
      const hasIn = Boolean(req.body.checkIn);
      const hasOut = Boolean(req.body.checkOut);

      const data = {
        employeeId,
        workDate,
        checkIn: hasIn ? new Date(req.body.checkIn) : null,
        checkInRecordedById: hasIn ? req.user.id : null,
        checkInStatus: hasIn ? AttendanceApprovalStatus.APPROVED : null,
        checkInApprovedById: hasIn ? req.user.id : null,
        checkInApprovedAt: hasIn ? new Date() : null,
        checkOut: hasOut ? new Date(req.body.checkOut) : null,
        checkOutRecordedById: hasOut ? req.user.id : null,
        checkOutStatus: hasOut ? AttendanceApprovalStatus.APPROVED : null,
        checkOutApprovedById: hasOut ? req.user.id : null,
        checkOutApprovedAt: hasOut ? new Date() : null,
        status: req.body.status || AttendanceStatus.PRESENT,
        remarks: req.body.remarks || null,
      };

      const attendance = await prisma.attendance.upsert({
        where: { employeeId_workDate: { employeeId, workDate } },
        update: data,
        create: data,
        include: attendanceInclude,
      });

      await audit(req, "ATTENDANCE_MANUAL", "ATTENDANCE", attendance.id, {
        employeeId,
        workDate,
      });

      res.status(201).json(attendance);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not save attendance");
    }
  },
);

app.post(
  "/api/attendance/requests/:requestId/approve",
  auth,
  permission("ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      const requestId = num(req.params.requestId);

      const request = await prisma.attendanceRequest.findUnique({
        where: { id: requestId },
        include: { attendance: true },
      });

      if (!request) return fail(res, 404, "Attendance request not found");
      if (request.status !== AttendanceApprovalStatus.PENDING) {
        return fail(
          res,
          400,
          `Attendance request is already ${String(request.status).toLowerCase()}`,
        );
      }

      const attendance = request.attendance;
      const now = new Date();

      const updated = await prisma.$transaction(async (tx) => {
        await tx.attendanceRequest.update({
          where: { id: request.id },
          data: {
            status: AttendanceApprovalStatus.APPROVED,
            reviewedById: req.user.id,
            reviewedAt: now,
          },
        });

        if (request.type === "CHECK_IN") {
          return tx.attendance.update({
            where: { id: attendance.id },
            data: {
              checkInStatus: AttendanceApprovalStatus.APPROVED,
              checkInApprovedById: req.user.id,
              checkInApprovedAt: now,
            },
            include: attendanceInclude,
          });
        }

        const worked =
          attendance.checkIn && request.eventTime
            ? Math.max(
                0,
                Math.floor(
                  (new Date(request.eventTime).getTime() -
                    new Date(attendance.checkIn).getTime()) /
                    60000,
                ),
              )
            : null;

        return tx.attendance.update({
          where: { id: attendance.id },
          data: {
            checkOutStatus: AttendanceApprovalStatus.APPROVED,
            checkOutApprovedById: req.user.id,
            checkOutApprovedAt: now,
            workedDurationMinutes:
              attendance.checkInStatus === AttendanceApprovalStatus.APPROVED
                ? worked
                : null,
          },
          include: attendanceInclude,
        });
      });

      await audit(
        req,
        "ATTENDANCE_REQUEST_APPROVED",
        "ATTENDANCE_REQUEST",
        requestId,
        { type: request.type, attendanceId: attendance.id },
      );

      res.json(updated);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not approve attendance request");
    }
  },
);

app.post(
  "/api/attendance/requests/:requestId/reject",
  auth,
  permission("ATTENDANCE_EDIT"),
  async (req, res) => {
    try {
      const requestId = num(req.params.requestId);
      const rejectedReason = String(req.body?.rejectedReason || "").trim();
      if (!rejectedReason) {
        return fail(res, 400, "Rejection reason is required");
      }

      const request = await prisma.attendanceRequest.findUnique({
        where: { id: requestId },
        include: { attendance: true },
      });

      if (!request) return fail(res, 404, "Attendance request not found");
      if (request.status !== AttendanceApprovalStatus.PENDING) {
        return fail(
          res,
          400,
          `Attendance request is already ${String(request.status).toLowerCase()}`,
        );
      }

      const now = new Date();

      const updated = await prisma.$transaction(async (tx) => {
        await tx.attendanceRequest.update({
          where: { id: request.id },
          data: {
            status: AttendanceApprovalStatus.REJECTED,
            reviewedById: req.user.id,
            reviewedAt: now,
            rejectedReason,
          },
        });

        if (request.type === "CHECK_IN") {
          return tx.attendance.update({
            where: { id: request.attendanceId },
            data: {
              checkInStatus: AttendanceApprovalStatus.REJECTED,
              checkInApprovedById: null,
              checkInApprovedAt: null,
            },
            include: attendanceInclude,
          });
        }

        return tx.attendance.update({
          where: { id: request.attendanceId },
          data: {
            checkOutStatus: AttendanceApprovalStatus.REJECTED,
            checkOutApprovedById: null,
            checkOutApprovedAt: null,
            workedDurationMinutes: null,
          },
          include: attendanceInclude,
        });
      });

      await audit(
        req,
        "ATTENDANCE_REQUEST_REJECTED",
        "ATTENDANCE_REQUEST",
        requestId,
        { type: request.type, rejectedReason },
      );

      res.json(updated);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not reject attendance request");
    }
  },
);
}
