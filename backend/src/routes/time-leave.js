import { handleRouteError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
// Route registrations extracted from the original server entry point.
// Keep route behavior and registration order unchanged.
export function registerTimeLeave(app, context) {
  const {
  LeavePayment,
  LeaveStatus,
  OvertimeStatus,
  Role,
  anyPermission,
  audit,
  auth,
  calculateLeaveWorkingDays,
  changedFields,
  dateOnly,
  fail,
  nepalClockParts,
  notify,
  num,
  permission,
  prisma,
  validateDateRange
  } = context;

app.get("/api/overtime", auth, anyPermission("OVERTIME_VIEW", "OVERTIME_REQUEST", "OVERTIME_MANAGE"), async (req, res) => {
  try {
    const where = {};

    if (req.user.role === Role.EMPLOYEE) {
      where.employeeId = req.user.employeeId || -1;
    } else if (req.query.employeeId) {
      where.employeeId = num(req.query.employeeId);
    }

    if (req.query.status) {
      where.status = String(req.query.status);
    }

    res.json(
      await prisma.overtimeRequest.findMany({
        where,
        include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, branchId: true, department: { select: { name: true } } } } },
        orderBy: { overtimeDate: "desc" },
        take: 500,
      }),
    );
  } catch {
    fail(res, 500, "Could not load overtime");
  }
});

app.post(
  "/api/overtime",
  auth,
  permission("OVERTIME_REQUEST"),
  async (req, res) => {
    try {
      let employeeId = req.user.employeeId;

      if (req.user.role !== Role.EMPLOYEE && req.body.employeeId) {
        employeeId = num(req.body.employeeId);
      }

      if (!employeeId || !req.body.overtimeDate || !req.body.durationHours) {
        return fail(
          res,
          400,
          "Employee, overtime date and duration are required",
        );
      }

      const duration = Number(req.body.durationHours);

      if (!Number.isFinite(duration) || duration <= 0) {
        return fail(res, 400, "Duration must be greater than zero");
      }

      const x = await prisma.overtimeRequest.create({
        data: {
          employeeId,
          overtimeDate: dateOnly(req.body.overtimeDate),
          durationHours: duration,
          reason: String(req.body.reason || "").trim() || null,
          status: OvertimeStatus.PENDING,
          requestedAt: new Date(),
        },
      });

      await audit(req, "OVERTIME_REQUESTED", "OVERTIME", x.id, {
        employeeId,
        durationHours: duration,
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

      for (const manager of managers) {
        await notify(
          manager.id,
          "Overtime request",
          `A new overtime request was submitted for employee ${employeeId}.`,
          "ATTENDANCE",
        );
      }

      res.status(201).json(x);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not create overtime request");
    }
  },
);

app.post(
  "/api/overtime/:id/approve",
  auth,
  permission("OVERTIME_MANAGE"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const request = await prisma.overtimeRequest.findUnique({
        where: {
          id,
        },
      });

      if (!request) {
        return fail(res, 404, "Overtime request not found");
      }

      if (request.status !== OvertimeStatus.PENDING) {
        return fail(res, 400, "Only pending overtime requests can be approved");
      }

      const changed = await prisma.overtimeRequest.updateMany({
        where: { id, status: OvertimeStatus.PENDING },
        data: {
          status: OvertimeStatus.APPROVED,
          approvedById: req.user.id,
          approvedAt: new Date(),
        },
      });
      if (changed.count !== 1) {
        return fail(res, 409, "This overtime request has already been reviewed");
      }
      const x = await prisma.overtimeRequest.findUnique({ where: { id } });

      await audit(req, "OVERTIME_APPROVED", "OVERTIME", id, {});

      res.json(x);
    } catch {
      fail(res, 400, "Could not approve overtime");
    }
  },
);

app.post(
  "/api/overtime/:id/reject",
  auth,
  permission("OVERTIME_MANAGE"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const request = await prisma.overtimeRequest.findUnique({ where: { id } });
      if (!request) return fail(res, 404, "Overtime request not found");
      if (request.status !== OvertimeStatus.PENDING) {
        return fail(res, 400, "Only pending overtime requests can be rejected");
      }

      const changed = await prisma.overtimeRequest.updateMany({
        where: { id, status: OvertimeStatus.PENDING },
        data: {
          status: OvertimeStatus.REJECTED,
          approvedById: req.user.id,
          approvedAt: new Date(),
          rejectedReason: String(req.body.reason || "").trim() || null,
        },
      });
      if (changed.count !== 1) {
        return fail(res, 409, "This overtime request has already been reviewed");
      }
      const x = await prisma.overtimeRequest.findUnique({ where: { id } });

      await audit(req, "OVERTIME_REJECTED", "OVERTIME", id, {
        reason: req.body.reason || null,
      });

      res.json(x);
    } catch {
      fail(res, 400, "Could not reject overtime");
    }
  },
);

app.get("/api/leave-types", auth, anyPermission("LEAVE_VIEW", "LEAVE_REQUEST", "LEAVE_MANAGE", "LEAVE_APPROVE"), async (_req, res) => {
  try {
    res.json(
      await prisma.leaveType.findMany({
        orderBy: { name: "asc" },
      }),
    );
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not load leave types");
  }
});

app.post(
  "/api/leave-types",
  auth,
  permission("LEAVE_MANAGE"),
  async (req, res) => {
    try {
      const name = String(req.body.name || "").trim();
      if (!name) return fail(res, 400, "Name is required");

      const data = {
        name,
        description: req.body.description || null,
        payment:
          req.body.payment === "UNPAID"
            ? LeavePayment.UNPAID
            : LeavePayment.PAID,
        paymentPolicy: req.body.paymentPolicy || "EMPLOYEE_CHOICE",
        accrualType: req.body.accrualType || "ANNUAL",
        annualEntitlement: num(
          req.body.annualEntitlement ?? req.body.daysPerYear ?? 0,
        ),
        carryForward: num(req.body.carryForward ?? 0),
        requiresReason:
          req.body.requiresReason === undefined
            ? true
            : Boolean(req.body.requiresReason),
        isActive:
          req.body.isActive === undefined ? true : Boolean(req.body.isActive),
      };

      // code is unique; only set if provided (schema defaults cuid())
      if (req.body.code && String(req.body.code).trim()) {
        data.code = String(req.body.code).trim().toUpperCase();
      }

      const x = await prisma.leaveType.create({ data });
      await audit(req, "CREATE", "LEAVE_TYPE", x.id, { name: x.name });
      res.status(201).json(x);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not create leave type");
    }
  },
);

app.patch(
  "/api/leave-types/:id",
  auth,
  permission("LEAVE_MANAGE"),
  async (req, res) => {
    try {
      const data = {};
      for (const key of [
        "name",
        "description",
        "payment",
        "paymentPolicy",
        "accrualType",
        "requiresReason",
        "isActive",
        "code",
      ]) {
        if (req.body[key] !== undefined) data[key] = req.body[key];
      }
      if (req.body.annualEntitlement !== undefined) {
        data.annualEntitlement = num(req.body.annualEntitlement);
      }
      if (req.body.daysPerYear !== undefined) {
        data.annualEntitlement = num(req.body.daysPerYear);
      }
      if (req.body.carryForward !== undefined) {
        data.carryForward = num(req.body.carryForward);
      }

      const x = await prisma.leaveType.update({
        where: { id: num(req.params.id) },
        data,
      });
      await audit(req, "UPDATE", "LEAVE_TYPE", x.id, {
        fields: Object.keys(data),
      });
      res.json(x);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not update leave type");
    }
  },
);

app.get("/api/leaves", auth, anyPermission("LEAVE_VIEW", "LEAVE_REQUEST", "LEAVE_MANAGE", "LEAVE_APPROVE"), async (req, res) => {
  try {
    const where = {};

    if (req.user.role === Role.EMPLOYEE) {
      where.employeeId = req.user.employeeId || -1;
    } else if (req.query.employeeId) {
      where.employeeId = num(req.query.employeeId);
    }

    if (req.query.status) {
      where.status = String(req.query.status);
    }

    res.json(
      await prisma.leaveRequest.findMany({
        where,
        include: {
          employee: true,
          leaveType: true,
        },
        orderBy: {
          createdAt: "desc",
        },
        take: 500,
      }),
    );
  } catch {
    fail(res, 500, "Could not load leave requests");
  }
});

app.post("/api/leaves", auth, permission("LEAVE_REQUEST"), async (req, res) => {
  try {
    let employeeId = req.user.employeeId;

    if (req.user.role !== Role.EMPLOYEE && req.body.employeeId) {
      employeeId = num(req.body.employeeId);
    }

    if (!req.body.leaveTypeId || !req.body.startDate || !req.body.endDate) {
      return fail(
        res,
        400,
        "Employee, leave type, start date and end date are required",
      );
    }

    const rangeCheck = validateDateRange(req.body.startDate, req.body.endDate, "Leave period");
    if (!rangeCheck.valid) return fail(res, 400, rangeCheck.message);
    const startDate = dateOnly(req.body.startDate);
    const endDate = dateOnly(req.body.endDate);
    {
      const today = dateOnly(`${nepalClockParts().date}T00:00:00`);
      const targetMonth = new Date(today.getFullYear(), today.getMonth() + 6, 1);
      const lastDayOfTargetMonth = new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0).getDate();
      const latestAllowed = new Date(targetMonth.getFullYear(), targetMonth.getMonth(), Math.min(today.getDate(), lastDayOfTargetMonth));
      if (startDate > latestAllowed || endDate > latestAllowed) return fail(res, 400, "Leave can be requested no more than six months in advance.");
    }

    if (endDate < startDate) {
      return fail(res, 400, "End date cannot be before start date");
    }
    if (!employeeId) {
      return fail(res, 400, "Your account is not linked to an employee profile. Ask HR to complete your employee setup before applying for leave.");
    }

    const leaveType = await prisma.leaveType.findUnique({
      where: { id: num(req.body.leaveTypeId) },
    });
    if (!leaveType || !leaveType.isActive) {
      return fail(res, 400, "Select an active leave type configured by HR");
    }
    const days = await calculateLeaveWorkingDays(employeeId, startDate, endDate);
    if (days <= 0) return fail(res, 400, "The selected leave period contains no scheduled working days.");
    const requestedPayment = leaveType.paymentPolicy === "UNPAID_ONLY" ? LeavePayment.UNPAID : leaveType.paymentPolicy === "PAID_ONLY" ? LeavePayment.PAID : leaveType.paymentPolicy === "EMPLOYEE_CHOICE" ? (req.body.payment === "UNPAID" ? LeavePayment.UNPAID : LeavePayment.PAID) : leaveType.payment;
    const overlapping = await prisma.leaveRequest.findFirst({ where: { employeeId, status: { in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] }, startDate: { lte: endDate }, endDate: { gte: startDate } }, select: { id: true } });
    if (overlapping) return fail(res, 409, "You already have a pending or approved leave request overlapping these dates.");
    if (requestedPayment === LeavePayment.PAID) {
      const balanceYear = startDate.getFullYear();
      const balance = await prisma.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId: leaveType.id, year: balanceYear } } });
      if (!balance) return fail(res, 409, "No approved leave balance is configured for this leave type and year. Contact HR before submitting paid leave.");
      const pendingOnly = await prisma.leaveRequest.aggregate({ where: { employeeId, leaveTypeId: leaveType.id, status: LeaveStatus.PENDING, startDate: { gte: new Date(balanceYear, 0, 1), lt: new Date(balanceYear + 1, 0, 1) } }, _sum: { days: true } });
      // Approved paid leave is already represented in LeaveBalance.used. Only pending requests reserve additional balance.
      const available = Number(balance.opening) + Number(balance.accrued) + Number(balance.adjustment) - Number(balance.used) - Number(pendingOnly._sum.days || 0);
      if (days > available + 0.0001) return fail(res, 400, `Requested leave (${days} days) exceeds the available balance (${Math.max(0, available).toFixed(2)} days). Ask HR about an authorized exception or unpaid leave.`);
    }

    const leave = await prisma.leaveRequest.create({
        data: {
            employeeId,
            leaveTypeId: num(req.body.leaveTypeId),
            startDate,
            endDate,
            days,
            reason: req.body.reason || null,
            payment: requestedPayment,
            status: LeaveStatus.PENDING,
          },
    });

    await audit(req, "LEAVE_REQUESTED", "LEAVE", leave.id, {
      employeeId,
      days,
    });

    res.status(201).json(leave);
  } catch (e) {
    logger.error(e);
    fail(res, 400, "Could not create leave request");
  }
});

app.post(
  "/api/leaves/:id/approve",
  auth,
  permission("LEAVE_APPROVE"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const leave = await prisma.leaveRequest.findUnique({
        where: { id },
        include: { leaveType: true, employee: { include: { user: true } } },
      });

      if (!leave) return fail(res, 404, "Leave request not found");
      if (leave.status !== LeaveStatus.PENDING) {
        return fail(res, 400, "Only pending leave can be approved");
      }
      if (leave.employee.user?.id === req.user.id) {
        return fail(res, 403, "You cannot review your own leave request");
      }
      if (leave.employee.user?.role === Role.HR && req.user.role !== Role.ADMIN) {
        return fail(res, 403, "HR leave requests must be reviewed by an Admin");
      }

      const x = await prisma.$transaction(async (tx) => {
        const updated = await tx.leaveRequest.update({
          where: { id },
          data: {
            status: LeaveStatus.APPROVED,
            reviewedById: req.user.id,
            reviewedAt: new Date(),
          },
          include: { leaveType: true, employee: true },
        });

        // Deduct paid leave exactly once at approval. Pending requests reserve balance at submission.
        if (updated.payment !== LeavePayment.UNPAID) {
          const year = updated.startDate.getFullYear();
          const existingBalance = await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId: updated.employeeId, leaveTypeId: updated.leaveTypeId, year } } });
          if (existingBalance) {
            const pendingOther = await tx.leaveRequest.aggregate({ where: { employeeId: updated.employeeId, leaveTypeId: updated.leaveTypeId, id: { not: id }, status: LeaveStatus.PENDING, startDate: { gte: new Date(year, 0, 1), lt: new Date(year + 1, 0, 1) } }, _sum: { days: true } });
            const remaining = Number(existingBalance.opening) + Number(existingBalance.accrued) + Number(existingBalance.adjustment) - Number(existingBalance.used) - Number(pendingOther._sum.days || 0);
            if (Number(updated.days) > remaining + 0.0001) throw new Error("Leave balance is no longer sufficient. Review pending requests and the current balance.");
          }
          await tx.leaveBalance.upsert({
            where: {
              employeeId_leaveTypeId_year: {
                employeeId: updated.employeeId,
                leaveTypeId: updated.leaveTypeId,
                year,
              },
            },
            update: {
              used: { increment: Number(updated.days) },
            },
            create: {
              employeeId: updated.employeeId,
              leaveTypeId: updated.leaveTypeId,
              year,
              opening: Number(updated.leaveType.annualEntitlement || 0),
              accrued: 0,
              used: Number(updated.days),
              adjustment: 0,
            },
          });
        }

        return updated;
      });

      await audit(req, "LEAVE_APPROVED", "LEAVE", id, {});
      res.json(x);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not approve leave");
    }
  },
);

app.post(
  "/api/leaves/:id/reject",
  auth,
  permission("LEAVE_APPROVE"),
  async (req, res) => {
    try {
      const id = num(req.params.id);

      const leave = await prisma.leaveRequest.findUnique({
        where: { id },
        include: { employee: { include: { user: true } } },
      });
      if (!leave) return fail(res, 404, "Leave request not found");
      if (leave.status !== LeaveStatus.PENDING) {
        return fail(res, 400, "Only pending leave requests can be rejected");
      }
      if (leave.employee.user?.id === req.user.id) {
        return fail(res, 403, "You cannot review your own leave request");
      }
      if (leave.employee.user?.role === Role.HR && req.user.role !== Role.ADMIN) {
        return fail(res, 403, "HR leave requests must be reviewed by an Admin");
      }

      const x = await prisma.leaveRequest.update({
        where: { id },
        data: {
          status: LeaveStatus.REJECTED,
          reviewedById: req.user.id,
          reviewedAt: new Date(),
          rejectionReason:
            String(req.body.rejectionReason || req.body.reason || "").trim() ||
            null,
        },
      });

      await audit(req, "LEAVE_REJECTED", "LEAVE", id, {
        reason: req.body.rejectionReason || req.body.reason || null,
      });

      res.json(x);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not reject leave");
    }
  },
);

app.get("/api/leave-balances/me", auth, anyPermission("LEAVE_VIEW", "LEAVE_REQUEST", "LEAVE_MANAGE", "LEAVE_APPROVE"), async (req, res) => {
  try {
    if (!req.user.employeeId) {
      return res.json([]);
    }

    res.json(
      await prisma.leaveBalance.findMany({
        where: {
          employeeId: req.user.employeeId,
        },
        include: {
          leaveType: true,
        },
        orderBy: {
          year: "desc",
        },
      }),
    );
  } catch {
    fail(res, 500, "Could not load leave balances");
  }
});

app.get("/api/holidays", auth, anyPermission("HOLIDAY_VIEW", "HOLIDAY_MANAGE"), async (req, res) =>
  res.json(
    await prisma.holiday.findMany({
      where: {
        AND: [
          ...(req.query.year ? [{ holidayDate: { lt: new Date(num(req.query.year) + 1, 0, 1) } }, { OR: [{ endDate: null, holidayDate: { gte: new Date(num(req.query.year), 0, 1) } }, { endDate: { gte: new Date(num(req.query.year), 0, 1) } }] }] : []),
          ...(req.query.branchId ? [{ OR: [{ branchId: null }, { branchId: num(req.query.branchId) }] }] : []),
        ],
      },
      include: { branch: { select: { id: true, name: true } } },
      orderBy: { holidayDate: "asc" },
    }),
  ),
);

app.post(
  "/api/holidays",
  auth,
  permission("HOLIDAY_MANAGE"),
  async (req, res) => {
    try {
      const startDate = dateOnly(req.body.holidayDate);
      const endDate = req.body.endDate ? dateOnly(req.body.endDate) : null;
      if (endDate && endDate < startDate) return fail(res, 400, "Holiday end date cannot be before its start date");
      const x = await prisma.holiday.create({
        data: {
          name: req.body.name,
          holidayDate: startDate,
          endDate,
          type: req.body.type || "PUBLIC",
          isPaid: req.body.isPaid !== false,
          description: req.body.description || null,
          branchId: req.body.branchId ? num(req.body.branchId) : null,
        },
      });

      await audit(req, "CREATE", "HOLIDAY", x.id, { name: x.name, startDate: x.holidayDate, endDate: x.endDate });

      res.status(201).json(x);
    } catch (e) {
      logger.error(e);
      fail(res, 400, "Could not create holiday");
    }
  },
);

app.patch(
  "/api/holidays/:id",
  auth,
  permission("HOLIDAY_MANAGE"),
  async (req, res) => {
    try {
      const data = {};

      if (req.body.name !== undefined) {
        data.name = req.body.name;
      }

      if (req.body.holidayDate !== undefined) {
        data.holidayDate = dateOnly(req.body.holidayDate);
      }
      if (req.body.endDate !== undefined) data.endDate = req.body.endDate ? dateOnly(req.body.endDate) : null;

      if (req.body.type !== undefined) {
        data.type = req.body.type;
      }

      if (req.body.isPaid !== undefined) {
        data.isPaid = Boolean(req.body.isPaid);
      }
      if (req.body.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
      if (req.body.branchId !== undefined) data.branchId = req.body.branchId ? num(req.body.branchId) : null;

      if (req.body.description !== undefined) {
        data.description = req.body.description || null;
      }

      const currentHoliday = await prisma.holiday.findUnique({ where: { id: num(req.params.id) }, select: { holidayDate: true, endDate: true } });
      const proposedStart = data.holidayDate || currentHoliday?.holidayDate;
      const proposedEnd = data.endDate === undefined ? currentHoliday?.endDate : data.endDate;
      if (proposedEnd && proposedEnd < proposedStart) return fail(res, 400, "Holiday end date cannot be before its start date");
      const x = await prisma.holiday.update({
        where: { id: num(req.params.id) },
        data,
      });
      await audit(req, "UPDATE", "HOLIDAY", x.id, { fields: Object.keys(data), startDate: x.holidayDate, endDate: x.endDate });

      res.json(x);
    } catch {
      fail(res, 400, "Could not update holiday");
    }
  },
);

app.delete("/api/holidays/:id", auth, permission("HOLIDAY_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const holiday = await prisma.holiday.update({ where: { id }, data: { isActive: false } });
    await audit(req, "ARCHIVE", "HOLIDAY", id, { name: holiday.name, holidayDate: holiday.holidayDate, endDate: holiday.endDate });
    res.json({ message: "Holiday archived", holiday });
  } catch {
    fail(res, 400, "Could not archive holiday");
  }
});

app.get("/api/work-schedules", auth, anyPermission("HOLIDAY_VIEW", "HOLIDAY_MANAGE"), async (_req, res) => {
  try {
    const rows = await prisma.workSchedule.findMany({ include: { branch: true }, orderBy: [{ branchId: "asc" }, { effectiveFrom: "desc" }] });
    res.json(rows);
  } catch (error) {
    logger.error("Work schedule list:", error);
    fail(res, 500, "Could not load work schedules");
  }
});

app.post("/api/work-schedules", auth, permission("HOLIDAY_MANAGE"), async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const workingWeekdays = [...new Set((Array.isArray(req.body.workingWeekdays) ? req.body.workingWeekdays : []).map(Number))].sort();
    if (!name) return fail(res, 400, "Schedule name is required");
    const startTime = String(req.body.startTime || "09:00");
    const endTime = String(req.body.endTime || "17:00");
    const validTime = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (!validTime(startTime) || !validTime(endTime) || startTime >= endTime) return fail(res, 400, "Enter a valid same-day working window, with end time after start time.");
    const checkInEarlyMinutes = Number(req.body.checkInEarlyMinutes ?? 60);
    const checkInLateMinutes = Number(req.body.checkInLateMinutes ?? 120);
    if (![checkInEarlyMinutes, checkInLateMinutes].every((n) => Number.isInteger(n) && n >= 0 && n <= 360)) return fail(res, 400, "Check-in window allowances must be between 0 and 360 minutes.");
    if (!workingWeekdays.length || workingWeekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) return fail(res, 400, "Select at least one valid working weekday (Sunday=0 through Saturday=6)");
    const branchId = req.body.branchId == null || req.body.branchId === "" ? null : num(req.body.branchId);
    if (branchId !== null && !await prisma.branch.findUnique({ where: { id: branchId }, select: { id: true } })) return fail(res, 404, "Branch not found");
    const effectiveFrom = dateOnly(req.body.effectiveFrom || new Date());
    const effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
    if (effectiveTo && effectiveTo <= effectiveFrom) return fail(res, 400, "Effective end date must be after start date");
    const overlap = await prisma.workSchedule.findFirst({ where: { branchId, isActive: true, effectiveFrom: { lt: effectiveTo || new Date("9999-12-31T00:00:00.000Z") }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: effectiveFrom } }] } });
    if (overlap) return fail(res, 409, "An active schedule already overlaps this period for the selected branch scope. End or archive it before adding another.");
    const row = await prisma.workSchedule.create({ data: { name, branchId, workingWeekdays, startTime, endTime, checkInEarlyMinutes, checkInLateMinutes, effectiveFrom, effectiveTo, createdById: req.user.id }, include: { branch: true } });
    await audit(req, "WORK_SCHEDULE_CREATED", "WORK_SCHEDULE", row.id, { name, branchId, workingWeekdays, effectiveFrom, effectiveTo });
    res.status(201).json(row);
  } catch (error) {
    logger.error("Work schedule create:", error);
    handleRouteError(res, error, "Could not create work schedule", req);
  }
});

app.patch("/api/work-schedules/:id", auth, permission("HOLIDAY_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const current = await prisma.workSchedule.findUnique({ where: { id } });
    if (!current) return fail(res, 404, "Work schedule not found");
    const data = {};
    if (req.body.isActive !== undefined) {
      if (typeof req.body.isActive !== "boolean") return fail(res, 400, "isActive must be true or false");
      data.isActive = req.body.isActive;
    }
    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return fail(res, 400, "Schedule name cannot be empty");
      data.name = name;
    }
    if (req.body.workingWeekdays !== undefined) {
      const days = [...new Set((Array.isArray(req.body.workingWeekdays) ? req.body.workingWeekdays : []).map(Number))].sort();
      if (!days.length || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) return fail(res, 400, "Select at least one valid working weekday");
      data.workingWeekdays = days;
    }
    if (req.body.startTime !== undefined || req.body.endTime !== undefined) {
      const startTime = String(req.body.startTime ?? current.startTime ?? "09:00"), endTime = String(req.body.endTime ?? current.endTime ?? "17:00");
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime) || startTime >= endTime) return fail(res, 400, "Enter a valid same-day working window, with end time after start time.");
      data.startTime = startTime; data.endTime = endTime;
    }
    for (const field of ["checkInEarlyMinutes", "checkInLateMinutes"]) if (req.body[field] !== undefined) { const value = Number(req.body[field]); if (!Number.isInteger(value) || value < 0 || value > 360) return fail(res, 400, `${field} must be between 0 and 360 minutes`); data[field] = value; }
    if (req.body.effectiveTo !== undefined) {
      data.effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
      if (data.effectiveTo && data.effectiveTo <= current.effectiveFrom) return fail(res, 400, "Effective end date must be after start date");
    }
    const row = await prisma.workSchedule.update({ where: { id }, data, include: { branch: true } });
    await audit(req, "WORK_SCHEDULE_UPDATED", "WORK_SCHEDULE", id, { changes: changedFields(current, row, Object.keys(data)) });
    res.json(row);
  } catch (error) {
    logger.error("Work schedule update:", error);
    fail(res, 400, "Could not update work schedule");
  }
});
}
