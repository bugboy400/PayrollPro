import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import PDFDocument from "pdfkit";
import { calculatePayroll, validateProgressiveTaxBrackets, selectTaxBracketsForEmployee, taxEligibilityGroupsConflict } from "./services/payroll.js";
import { expandHolidayDates, holidaysForBranch } from "./lib/holiday-calendar.js";
import { resolvePermissionCodes } from "./lib/permissions.js";
import { isMakerCheckerConflict } from "./lib/maker-checker.js";
import { createActionAttemptMiddleware } from "./lib/action-attempt-middleware.js";
import { getPayrollRecalculationBlock } from "./lib/payroll-recalculation-guard.js";
import { partitionRegularPayrollEmployees, validatePayrollEmployeeSelection } from "./lib/payroll-eligibility.js";
import { calculatePaymentBalance, canReversePayment, canReconcilePayment, canVerifyPayment, isPaymentSettledForPayroll, disputeOutcomeStatus, emailRetryPlan } from "./lib/payment-lifecycle.js";
import { canAuthorizePaymentReversal, canEditPaymentReference, validatePaymentVerificationChecks } from "./lib/payment-controls.js";
import { buildPayrollRecordWhere, buildReportWhere } from "./lib/data-scope.js";
import { applyPayrollDeductionLines, adjustmentImpact } from "./lib/deductions.js";
import { getFiscalYearLabel } from "./lib/fiscal-year.js";
import { buildStatutoryOverlapWhere } from "./lib/statutory-overlap.js";
import { resolveStatutoryApplicability } from "./lib/statutory-applicability.js";
import { validateStatutoryChangeWindow } from "./lib/statutory-review-cycle.js";
import { buildXlsx } from "./lib/xlsx.js";
import { normalizeEmail, validateEmail, normalizeNepalPhone, validateNepalPan, parseNonNegativeAmount, parseStrictDate, validateDateRange, validatePercentage, validateEmployeeCode, validateBankAccountNumber, findOversizedText, formatNepalNumber, trimRequestStrings } from "./lib/validation.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import {
  hashToken,
  randomToken,
  passwordHash,
  sanitizeAudit,
  changedFields,
} from "./enterprise.js";
import { sendSecurityEmail, sendNotificationEmail, verifySmtpConnection } from "./mail.js";
import { fileURLToPath } from "url";
import prismaPkg from "@prisma/client";

const {
  PrismaClient,
  Role,
  AttendanceStatus,
  AttendanceApprovalStatus,
  OvertimeStatus,
  LeaveStatus,
  PayrollStatus,
  ApprovalType,
  ApprovalStatus,
  LeavePayment,
  PasswordTokenType,
  StatutoryScheme,
  StatutoryEnrollmentStatus,
  StatutoryBaseType,
  StatutoryRuleStatus,
  PaymentStatus,
  PaymentMethod,
  AccountLinkStatus,
  TaxProfileStatus,
} = prismaPkg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const uploadDir = path.join(root, "uploads");
const privatePaymentDir = path.join(root, "private-uploads", "payment-evidence");

fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(privatePaymentDir, { recursive: true });

const prisma = new PrismaClient();
const app = express();

const JWT_SECRET =
  process.env.JWT_SECRET ||
  (process.env.NODE_ENV === "production"
    ? ""
    : "local-development-secret-change-me");

if (process.env.NODE_ENV === "production" && JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must be at least 32 characters in production");
}

const port = Number(process.env.PORT || 5000);
const clientUrl = process.env.CLIENT_URL || "http://localhost:5173";

app.use(
  helmet({
    crossOriginResourcePolicy: {
      policy: "cross-origin",
    },
  }),
);

app.use(cors({ origin: clientUrl }));

app.use(express.json({ limit: "2mb" }));
// Normalize whitespace at the API boundary. Output escaping remains the responsibility of React/PDF renderers.
app.use((req, res, next) => {
  if (req.body && typeof req.body === "object") {
    req.body = trimRequestStrings(req.body);
    const oversized = findOversizedText(req.body);
    if (oversized) return fail(res, 400, `Text field ${oversized} exceeds the 10,000-character request limit.`);
  }
  next();
});
app.use(morgan(process.env.NODE_ENV === "production" ? "combined" : "dev"));

function apiRateLimitIdentity(req) {
  const authorization = String(req.headers.authorization || "");
  if (authorization.startsWith("Bearer ")) {
    try {
      const payload = jwt.verify(authorization.slice(7), JWT_SECRET);
      if (Number.isInteger(Number(payload?.id)) && Number(payload.id) > 0) {
        return `user:${Number(payload.id)}`;
      }
    } catch {
      // Invalid/expired tokens remain subject to the anonymous IP limit.
    }
  }
  return `ip:${ipKeyGenerator(req.ip || "127.0.0.1")}`;
}

// Authenticated traffic is bucketed by user, not by the shared office/NAT IP.
// Read-heavy screens receive a larger allowance; mutations remain more restricted.
// Unauthenticated requests retain an IP-based ceiling to protect public endpoints.
app.use("/api", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: (req) => {
    const authenticated = apiRateLimitIdentity(req).startsWith("user:");
    if (!authenticated) return 300;
    return ["GET", "HEAD", "OPTIONS"].includes(req.method) ? 1800 : 300;
  },
  keyGenerator: apiRateLimitIdentity,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => req.method === "OPTIONS",
  handler: (_req, res) => fail(res, 429, "Request limit reached for this account or network. Please wait briefly and try again."),
}));

// Rate limiting runs before mutation-attempt persistence so rejected traffic
// cannot turn a request burst into an avoidable database-write burst.
// Accepted API mutations are still audited before reaching their route handlers.
app.use(createActionAttemptMiddleware({ prisma, clientIp, logger: console }));

app.use("/uploads", express.static(uploadDir));


const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (_, file, cb) =>
    cb(
      null,
      `${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}${path.extname(file.originalname).toLowerCase()}`,
    ),
});

const upload = multer({
  storage,
  limits: {
    fileSize: 2 * 1024 * 1024,
  },
  fileFilter: (_, file, cb) => {
    if (!file.originalname || file.originalname.length > 180 || /[\/\\]/.test(file.originalname)) return cb(new Error("File name is invalid or too long"));
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG and WebP images are allowed"));
    }

    cb(null, true);
  },
});

const paymentEvidenceUpload = multer({
  storage: multer.diskStorage({
    destination: privatePaymentDir,
    filename: (_, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    if (!file.originalname || file.originalname.length > 180 || /[\/\\]/.test(file.originalname)) return cb(new Error("Evidence file name is invalid or too long"));
    if (!["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return cb(new Error("Evidence must be a PDF, JPEG, PNG or WebP file"));
    cb(null, true);
  },
});

function hasAllowedFileSignature(file) {
  if (!file?.path) return false;
  const fd = fs.openSync(file.path, "r");
  try {
    const buffer = Buffer.alloc(12);
    const read = fs.readSync(fd, buffer, 0, 12, 0);
    const head = buffer.subarray(0, read);
    if (file.mimetype === "application/pdf") return head.subarray(0, 5).toString() === "%PDF-";
    if (file.mimetype === "image/png") return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (file.mimetype === "image/jpeg") return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    if (file.mimetype === "image/webp") return head.length >= 12 && head.subarray(0, 4).toString() === "RIFF" && head.subarray(8, 12).toString() === "WEBP";
    return false;
  } finally { fs.closeSync(fd); }
}

const safeUser = {
  id: true,
  email: true,
  role: true,
  isActive: true,
  mustChangePassword: true,
  activatedAt: true,
  employee: {
    include: {
      department: true,
      designation: true,
      branch: true,
    },
  },
};

const employeeInclude = {
  department: true,
  designation: true,
  branch: true,
  salary: true,
  user: {
    select: {
      id: true,
      email: true,
      role: true,
      isActive: true,
    },
  },
};

const attendanceInclude = {
  employee: true,
  checkInRecordedBy: {
    select: {
      id: true,
      email: true,
      role: true,
    },
  },
  checkInApprovedBy: {
    select: {
      id: true,
      email: true,
      role: true,
    },
  },
  checkOutRecordedBy: {
    select: {
      id: true,
      email: true,
      role: true,
    },
  },
  checkOutApprovedBy: {
    select: {
      id: true,
      email: true,
      role: true,
    },
  },
};

async function sign(user, sessionId) {
  return jwt.sign(
    {
      id: user.id,
      role: user.role,
      sid: sessionId,
    },
    JWT_SECRET,
    {
      expiresIn: "12h",
    },
  );
}

function fail(res, status, message) {
  return res.status(status).json({
    error: message,
  });
}

function num(v) {
  return Number(v || 0);
}

function dateOnly(v) {
  const d = new Date(v);

  if (Number.isNaN(d.getTime())) {
    throw new Error("Invalid date");
  }

  d.setHours(0, 0, 0, 0);
  return d;
}

function nepalClockParts(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kathmandu", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(value);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")), minute: Number(get("minute")), weekday };
}

async function applicableWorkSchedule(employeeId, workDate) {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { branchId: true } });
  if (!employee) return null;
  const schedules = await prisma.workSchedule.findMany({ where: { isActive: true, OR: [{ branchId: employee.branchId }, { branchId: null }], effectiveFrom: { lte: workDate }, AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: workDate } }] }] }, orderBy: [{ branchId: "desc" }, { effectiveFrom: "desc" }] });
  const selected = schedules.find((row) => row.branchId === employee.branchId && row.branchId !== null) || schedules.find((row) => row.branchId === null);
  return { ...(selected || { workingWeekdays: [1, 2, 3, 4, 5], startTime: "09:00", endTime: "17:00", checkInEarlyMinutes: 60, checkInLateMinutes: 120 }), employeeBranchId: employee.branchId };
}

async function calculateLeaveWorkingDays(employeeId, startDate, endDate) {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { branchId: true } });
  if (!employee) throw new Error("Employee not found for leave calculation");
  const [schedules, holidays] = await Promise.all([
    prisma.workSchedule.findMany({ where: { isActive: true, OR: [{ branchId: employee.branchId }, { branchId: null }], effectiveFrom: { lte: endDate }, AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: startDate } }] }] }, orderBy: { effectiveFrom: "desc" } }),
    prisma.holiday.findMany({ where: { isActive: true, holidayDate: { lte: endDate }, OR: [{ branchId: null }, { branchId: employee.branchId }], AND: [{ OR: [{ endDate: null, holidayDate: { gte: startDate } }, { endDate: { gte: startDate } }] }] }, select: { holidayDate: true, endDate: true } }),
  ]);
  const isHoliday = (day) => holidays.some((holiday) => day >= dateOnly(holiday.holidayDate) && day <= dateOnly(holiday.endDate || holiday.holidayDate));
  let count = 0;
  for (let day = new Date(startDate); day <= endDate; day.setDate(day.getDate() + 1)) {
    if (isHoliday(day)) continue;
    const schedule = schedules.find((row) => row.branchId === employee.branchId && row.branchId !== null && dateOnly(row.effectiveFrom) <= day && (!row.effectiveTo || dateOnly(row.effectiveTo) >= day)) || schedules.find((row) => row.branchId === null && dateOnly(row.effectiveFrom) <= day && (!row.effectiveTo || dateOnly(row.effectiveTo) >= day));
    const weekdays = schedule?.workingWeekdays || [1, 2, 3, 4, 5];
    if (weekdays.includes(day.getDay())) count++;
  }
  return count;
}

function clientIp(req) {
  return (
    req.ip || req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || null
  );
}

async function audit(req, action, entity, entityId = null, metadata = {}) {
  req.auditRecorded = true;

  metadata = sanitizeAudit(metadata);

  await prisma.auditLog.create({
    data: {
      userId: req.user?.id ?? null,
      action,
      entity,
      entityId: entityId == null ? null : String(entityId),
      ipAddress: clientIp(req),
      metadata,
    },
  });
}

async function security(req, userId, action, metadata = {}) {
  await prisma.securityEvent.create({
    data: {
      userId,
      action,
      metadata,
      ipAddress: clientIp(req),
    },
  });
}

async function notify(userId, title, message, type = "INFO") {
  if (!userId) return;
  try {
    const preference = await prisma.userPreference.findUnique({ where: { userId }, select: { inAppNotifications: true, emailNotifications: true } });
    const inAppEnabled = preference?.inAppNotifications !== false;
    const emailEnabled = preference?.emailNotifications === true;
    if (!inAppEnabled && !emailEnabled) return;
    await prisma.notification.create({ data: {
      userId, title, message, type,
      emailDeliveryStatus: emailEnabled ? "PENDING" : "NOT_QUEUED",
      nextEmailAttemptAt: emailEnabled ? new Date() : null,
    } });
  } catch (error) {
    // Notification delivery is non-blocking; business mutations are not rolled back by email outages.
    console.error("Notification could not be queued:", error.message);
  }
}

let notificationWorkerRunning = false;
async function deliverPendingNotificationEmails() {
  if (notificationWorkerRunning || !process.env.SMTP_HOST) return;
  notificationWorkerRunning = true;
  const workerId = crypto.randomUUID();
  const now = new Date();
  const staleClaimBefore = new Date(now.getTime() - 30 * 60_000);
  try {
    // Claim rows with a compare-and-set update. Multiple server processes may
    // select the same candidate, but only one can change it from PENDING/RETRY
    // (or an expired SENDING lease) to this worker's claim token.
    const candidates = await prisma.notification.findMany({
      where: {
        emailAttempts: { lt: 8 },
        user: { isActive: true, preference: { is: { emailNotifications: true } } },
        OR: [
          { emailDeliveryStatus: { in: ["PENDING", "RETRY"] }, nextEmailAttemptAt: { lte: now } },
          { emailDeliveryStatus: "SENDING", emailClaimedAt: { lt: staleClaimBefore } },
        ],
      },
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: 25,
    });
    if (!candidates.length) return;
    const ids = candidates.map((row) => row.id);
    await prisma.notification.updateMany({
      where: {
        id: { in: ids },
        emailAttempts: { lt: 8 },
        OR: [
          { emailDeliveryStatus: { in: ["PENDING", "RETRY"] }, nextEmailAttemptAt: { lte: now } },
          { emailDeliveryStatus: "SENDING", emailClaimedAt: { lt: staleClaimBefore } },
        ],
      },
      data: { emailDeliveryStatus: "SENDING", emailClaimedAt: now, emailClaimedBy: workerId },
    });
    const claimed = await prisma.notification.findMany({
      where: { emailDeliveryStatus: "SENDING", emailClaimedBy: workerId },
      include: { user: { select: { email: true } } },
      orderBy: { createdAt: "asc" },
    });
    for (const item of claimed) {
      try {
        await sendNotificationEmail({ to: item.user.email, title: item.title, message: item.message, notificationId: item.id });
        await prisma.notification.updateMany({
          where: { id: item.id, emailDeliveryStatus: "SENDING", emailClaimedBy: workerId },
          data: { emailDeliveryStatus: "SENT", emailSentAt: new Date(), emailAttempts: { increment: 1 }, nextEmailAttemptAt: null, lastEmailError: null, emailClaimedAt: null, emailClaimedBy: null },
        });
      } catch (error) {
        const attempts = item.emailAttempts + 1;
        const retry = emailRetryPlan(attempts);
        await prisma.notification.updateMany({
          where: { id: item.id, emailDeliveryStatus: "SENDING", emailClaimedBy: workerId },
          data: { emailDeliveryStatus: retry.status, emailAttempts: attempts, nextEmailAttemptAt: retry.nextAttemptAt, lastEmailError: String(error.message || "Email delivery failed").slice(0, 500), emailClaimedAt: null, emailClaimedBy: null },
        });
      }
    }
  } catch (error) {
    console.error("Notification email worker failed:", error.message);
  } finally { notificationWorkerRunning = false; }
}

const notificationWorkerTimer = setInterval(deliverPendingNotificationEmails, 30_000);
notificationWorkerTimer.unref?.();
void deliverPendingNotificationEmails();

async function auth(req, res, next) {
  const h = req.headers.authorization || "";

  if (!h.startsWith("Bearer ")) {
    return fail(res, 401, "Authentication required");
  }

  try {
    req.user = jwt.verify(h.slice(7), JWT_SECRET);

    const u = await prisma.user.findUnique({
      where: {
        id: req.user.id,
      },
      select: {
        id: true,
        role: true,
        isActive: true,
        employeeId: true,
      },
    });

    if (!u || !u.isActive) {
      return fail(res, 401, "Account inactive");
    }

    if (req.user.sid) {
      const session = await prisma.session.findFirst({
        where: {
          id: Number(req.user.sid),
          userId: u.id,
          revokedAt: null,
          expiresAt: {
            gt: new Date(),
          },
        },
      });

      if (!session) {
        return fail(res, 401, "Session expired or revoked");
      }
    }

    req.user = u;

    if (!req._auditHook) {
      req._auditHook = true;

      res.on("finish", () => {
        if (
          !req.auditRecorded &&
          ["POST", "PATCH", "PUT", "DELETE"].includes(req.method) &&
          res.statusCode < 500
        ) {
          prisma.auditLog
            .create({
              data: {
                userId: u.id,
                action: `${req.method}_${req.path}`.slice(0, 190),
                entity: "SYSTEM_REQUEST",
                entityId: null,
                ipAddress: clientIp(req),
                metadata: {
                  status: res.statusCode,
                },
              },
            })
            .catch(() => {});
        }
      });
    }

    next();
  } catch {
    return fail(res, 401, "Invalid or expired token");
  }
}

function allow(...roles) {
  return (req, res, next) =>
    roles.includes(req.user.role)
      ? next()
      : fail(res, 403, "You do not have permission for this action");
}

function isEmployee(req, employeeId) {
  return (
    req.user.role === Role.EMPLOYEE &&
    req.user.employeeId === Number(employeeId)
  );
}

function validTheme(theme) {
  return ["system", "light", "dark"].includes(theme);
}

function calculateWorkedDurationMinutes(row) {
  if (
    !row?.checkIn ||
    !row?.checkOut ||
    row.checkInStatus !== AttendanceApprovalStatus.APPROVED ||
    row.checkOutStatus !== AttendanceApprovalStatus.APPROVED
  ) {
    return null;
  }

  const diff = Math.floor(
    (new Date(row.checkOut).getTime() - new Date(row.checkIn).getTime()) /
      60000,
  );

  return Math.max(0, diff);
}

function validStatutoryScheme(value) {
  return ["SSF", "EPF"].includes(String(value || "").toUpperCase());
}

function validStatutoryBaseType(value) {
  return ["BASIC", "GROSS", "BASIC_PLUS_ALLOWANCES", "CUSTOM"].includes(
    String(value || "").toUpperCase(),
  );
}

function validEnrollmentStatus(value) {
  return [
    "PENDING",
    "APPLICABLE",
    "NOT_APPLICABLE",
    "EXEMPT",
    "SUSPENDED",
    "ENDED",
  ].includes(String(value || "").toUpperCase());
}

function decimal(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function validateRate(value, field) {
  const n = Number(value);

  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`${field} must be between 0 and 100`);
  }

  return n;
}

async function getEffectiveStatutoryRules(year, month, schemes = [StatutoryScheme.SSF, StatutoryScheme.EPF]) {
  const periodStart = new Date(year, month - 1, 1);
  const periodEnd = new Date(year, month, 0);

  const rules = await prisma.statutoryConfig.findMany({
    where: {
      scheme: { in: schemes },
      status: StatutoryRuleStatus.ACTIVE,
      authority: { not: null },
      sourceUrl: { not: null },
      effectiveFrom: {
        lte: periodStart,
      },
      OR: [
        { effectiveTo: null },
        { effectiveTo: { gte: periodEnd } },
      ],
    },
    orderBy: [
      {
        scheme: "asc",
      },
      {
        effectiveFrom: "desc",
      },
      {
        version: "desc",
      },
    ],
  });

  const byScheme = new Map();

  for (const rule of rules) {
    if (!byScheme.has(rule.scheme)) {
      byScheme.set(rule.scheme, []);
    }

    byScheme.get(rule.scheme).push(rule);
  }

  for (const [scheme, items] of byScheme.entries()) {
    if (items.length > 1) {
      throw new Error(
        `Multiple active ${scheme} statutory rules overlap the payroll period`,
      );
    }
  }

  return [...byScheme.values()].map((items) => items[0]);
}

async function getEmployeeStatutoryRules(employeeId, year, month, policy = {}) {
  const enabledSchemes = [
    ...(policy.enableSSF === false ? [] : [StatutoryScheme.SSF]),
    ...(policy.enableEPF === false ? [] : [StatutoryScheme.EPF]),
  ];
  if (!enabledSchemes.length) return [];
  const periodStart = new Date(year, month - 1, 1);
  const periodLastDay = new Date(year, month, 0);
  const enrollments = await prisma.statutoryEnrollment.findMany({
    where: {
      employeeId,
      scheme: { in: enabledSchemes },
      effectiveFrom: { lte: periodStart },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: periodLastDay } }],
    },
    orderBy: { effectiveFrom: "desc" },
  });
  const { applicable } = resolveStatutoryApplicability({ employeeId, enabledSchemes, enrollments });
  if (!applicable.length) return [];
  const schemesToCalculate = applicable.map((row) => row.scheme);
  const activeRules = await getEffectiveStatutoryRules(year, month, schemesToCalculate);
  return applicable.map((enrollment) => {
    const rule = activeRules.find((item) => item.scheme === enrollment.scheme);
    if (!rule) throw new Error(`Employee ${employeeId} is applicable for ${enrollment.scheme}, but no active statutory rule exists for the payroll period`);
    return { ...rule, enrollmentId: enrollment.id };
  });
}

async function getPayrollPreflight(year, month) {
  const errors = [];
  const company = await prisma.companyProfile.findUnique({ where: { id: 1 } });
  if (!company) return { ready: false, errors: ["Company payroll configuration is missing. Complete Payroll Setup first."], summary: {} };
  const enabledSchemes = [
    ...(company.enableSSF === false ? [] : [StatutoryScheme.SSF]),
    ...(company.enableEPF === false ? [] : [StatutoryScheme.EPF]),
  ];
  const workforce = await prisma.employee.findMany({
    where: { status: "ACTIVE" },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, salary: true, status: true, user: { select: { id: true, isActive: true } } },
    orderBy: { employeeCode: "asc" },
  });
  // A disabled login is a security/access state, not an employment termination.
  // It blocks automatic regular payroll inclusion until HR resolves the account.
  const { eligible: employees, blocked: blockedAccountEmployees } = partitionRegularPayrollEmployees(workforce);
  if (!employees.length) errors.push("No employees with an eligible login-account status are available for regular payroll. Review inactive accounts or use the controlled final-settlement process where applicable.");
  const missingSalary = employees.filter((employee) => !employee.salary);
  for (const employee of missingSalary) errors.push(`${employee.employeeCode}: salary structure is missing.`);

  if (company.enableIncomeTax !== false) {
    const fiscalStartMonth = Number(company.taxYearStartMonth || 7);
    const fiscalStartYear = month >= fiscalStartMonth ? year : year - 1;
    const fiscalYearLabel = getFiscalYearLabel(fiscalStartYear, company.currency || "NPR");
    const brackets = await prisma.taxBracket.findMany({
      where: { isActive: true, isVerified: true, fiscalYear: fiscalYearLabel, effectiveFrom: { lte: new Date(year, month - 1, 1) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(year, month, 0) } }] },
    });
    if (!brackets.length) errors.push(`No active, verified income-tax schedule is effective for ${fiscalYearLabel}.`);
    else {
      const groups = new Map();
      for (const bracket of brackets) {
        const key = [bracket.taxCategory || "GENERAL", bracket.genderCriteria || "ANY", bracket.maritalStatusCriteria || "ANY", bracket.scheduleVersion || 1].join(":");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(bracket);
      }
      for (const [key, group] of groups) {
        const validation = validateProgressiveTaxBrackets(group);
        if (!validation.valid) errors.push(`Income-tax schedule ${key} is incomplete: ${validation.reason}`);
      }
    }
  }

  let currentEnrollments = [];
  if (enabledSchemes.length) {
    const employeeIds = workforce.map((employee) => employee.id);
    const periodStart = new Date(year, month - 1, 1);
    const periodEnd = new Date(year, month, 0);
    const enrollments = employeeIds.length ? await prisma.statutoryEnrollment.findMany({ where: { employeeId: { in: employeeIds }, scheme: { in: enabledSchemes }, effectiveFrom: { lte: periodStart }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: periodEnd } }] }, orderBy: { effectiveFrom: "desc" } }) : [];
    currentEnrollments = enrollments;
    const applicableSchemes = new Set();
    for (const employee of employees) {
      try {
        const applicable = resolveStatutoryApplicability({ employeeId: employee.id, enabledSchemes, enrollments: enrollments.filter((row) => row.employeeId === employee.id) }).applicable;
        for (const assignment of applicable) applicableSchemes.add(assignment.scheme);
      } catch (error) {
        errors.push(`${employee.employeeCode}: ${error.message}`);
      }
    }
    let rulesByScheme = new Set();
    if (applicableSchemes.size) {
      try {
        const rules = await getEffectiveStatutoryRules(year, month, [...applicableSchemes]);
        rulesByScheme = new Set(rules.map((rule) => rule.scheme));
      } catch (error) {
        errors.push(`Statutory rule configuration: ${error.message}`);
      }
    }
    for (const employee of employees) {
      const applicable = enrollments.filter((row) => row.employeeId === employee.id && row.status === "APPLICABLE" && ["VERIFIED", "APPROVED"].includes(row.reviewStatus));
      for (const assignment of applicable) if (!rulesByScheme.has(assignment.scheme)) errors.push(`${employee.employeeCode}: verified ${assignment.scheme} applicability exists, but no active ${assignment.scheme} rule is effective for this period.`);
    }
  }
  const [deductionAssignments, employerContributionRules] = await Promise.all([
    company.enableOtherDeductions === false || !employees.length ? Promise.resolve([]) : prisma.employeeDeductionAssignment.findMany({
      where: { employeeId: { in: employees.map((employee) => employee.id) }, status: "ACTIVE", reviewStatus: "APPROVED", effectiveFrom: { lte: new Date(year, month, 0, 23, 59, 59, 999) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(year, month - 1, 1) } }] },
      include: { rule: { select: { code: true, name: true, frequency: true } } },
    }),
    company.enableOtherEmployerContributions === false ? Promise.resolve([]) : prisma.otherEmployerContributionRule.findMany({ where: { isActive: true, isVerified: true, effectiveFrom: { lte: new Date(year, month - 1, 1) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(year, month, 0) } }] }, select: { name: true, calculation: true, rate: true, fixedAmount: true } }),
  ]);
  const employeeConfigurations = workforce.map((employee) => {
    const current = currentEnrollments.filter((row) => row.employeeId === employee.id);
    const activeDeductions = deductionAssignments.filter((row) => row.employeeId === employee.id);
    const applicable = current.filter((row) => row.status === "APPLICABLE" && ["VERIFIED", "APPROVED"].includes(row.reviewStatus));
    const accountStatus = !employee.user ? "NO_LOGIN" : employee.user.isActive ? "ACTIVE" : "INACTIVE";
    const payrollEligible = accountStatus !== "INACTIVE";
    return {
      employeeId: employee.id,
      employeeCode: employee.employeeCode,
      employeeName: `${employee.firstName} ${employee.lastName}`.trim(),
      employmentStatus: employee.status,
      accountStatus,
      payrollEligible,
      exclusionReason: payrollEligible ? null : "Login account is inactive. HR must review/reactivate access or handle any final settlement separately.",
      salaryConfigured: Boolean(employee.salary),
      tax: company.enableIncomeTax === false ? "Disabled by company policy" : "Company verified schedule applies",
      statutory: applicable.length ? applicable.map((row) => `${row.scheme}: APPLICABLE · VERIFIED`) : current.map((row) => `${row.scheme}: ${row.status} · ${row.reviewStatus}`),
      deductions: activeDeductions.map((row) => `${row.rule?.name || row.rule?.code || "Deduction"} (${row.rule?.frequency || "configured"})`),
    };
  });
  return {
    ready: errors.length === 0,
    errors,
    summary: {
      year, month, activeEmployees: workforce.length,
      payrollEligibleEmployees: employees.length,
      blockedInactiveAccounts: blockedAccountEmployees.length,
      eligibleEmployeeIds: employees.map((employee) => employee.id),
      employeesWithSalary: employees.length - missingSalary.length,
      incomeTaxEnabled: company.enableIncomeTax !== false,
      statutorySchemesEnabled: enabledSchemes,
      otherDeductionsEnabled: company.enableOtherDeductions !== false,
      employerContributionsEnabled: company.enableOtherEmployerContributions !== false,
      employeeConfigurations,
      employerContributionRules: employerContributionRules.map((row) => row.name),
      approvedDeductionAssignments: deductionAssignments.length,
    },
  };
}

async function checkStatutoryReviewCycle(employeeId, effectiveFrom) {
  const [company, currentAssignment] = await Promise.all([
    prisma.companyProfile.findUnique({ where: { id: 1 }, select: { statutoryReviewCycleMonths: true } }),
    prisma.statutoryEnrollment.findFirst({
      where: { employeeId, status: StatutoryEnrollmentStatus.APPLICABLE, reviewStatus: "VERIFIED", effectiveFrom: { lte: effectiveFrom }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveFrom } }] },
      orderBy: { effectiveFrom: "desc" },
    }),
  ]);
  const cycleMonths = Number(company?.statutoryReviewCycleMonths || 6);
  const decision = validateStatutoryChangeWindow({ effectiveFrom, currentAssignment, cycleMonths });
  if (!decision.allowed) {
    const date = decision.nextReviewDate.toISOString().slice(0, 10);
    throw new Error(`The normal ${cycleMonths}-month administrative review cycle has not elapsed. A planned scheme change can take effect on or after ${date}. If the current assignment is incorrect, submit a correction request through Configuration Changes for independent review.`);
  }
}

async function writeStatutoryAudit({
  action,
  scheme = null,
  statutoryConfigId = null,
  enrollmentId = null,
  employeeId = null,
  payrollRecordId = null,
  performedById = null,
  oldValues = null,
  newValues = null,
  reason = null,
  req = null,
}) {
  try {
    await prisma.statutoryAuditLog.create({
      data: {
        action,
        scheme,
        statutoryConfigId,
        enrollmentId,
        employeeId,
        payrollRecordId,
        performedById,
        oldValues,
        newValues,
        reason,
        ipAddress: req ? clientIp(req) : null,
        userAgent: req ? req.headers["user-agent"] || null : null,
      },
    });
  } catch (e) {
    console.error("Statutory audit failed:", e.message);
  }
}

app.get("/api/health", (_, res) =>
  res.json({
    ok: true,
    service: "PayrollPro API",
    time: new Date().toISOString(),
  }),
);

/* =========================================================
   ENTERPRISE PERMISSIONS
========================================================= */

const PERMISSIONS = [
  ["EMPLOYEE_VIEW", "View employees"],
  ["EMPLOYEE_CREATE", "Create employees"],
  ["EMPLOYEE_EDIT", "Edit employees"],
  ["SALARY_VIEW", "View salary"],
  ["SALARY_EDIT", "Edit salary"],
  ["PAYROLL_CONFIG_VIEW", "View payroll configuration, tax and statutory schemes"],
  ["PAYROLL_CONFIG_MANAGE", "Manage payroll service switches"],
  ["TAX_RULES_MANAGE", "Create and edit income tax rules"],
  ["TAX_RULES_REVIEW", "Independently verify income tax rules"],
  ["STATUTORY_RULES_MANAGE", "Create and edit SSF and EPF rules"],
  ["STATUTORY_RULES_REVIEW", "Independently review and activate SSF and EPF rules"],
  ["SCHEME_ASSIGNMENTS_MANAGE", "Create and edit employee statutory scheme assignments"],
  ["SCHEME_ASSIGNMENTS_REVIEW", "Independently verify employee statutory scheme assignments"],
  ["EMPLOYER_CONTRIBUTIONS_MANAGE", "Create and edit other employer contributions"],
  ["EMPLOYER_CONTRIBUTIONS_REVIEW", "Independently verify and activate employer contributions"],
  ["TAX_DECLARATIONS_REVIEW", "Review employee tax declarations"],
  ["CONTRIBUTION_DEPOSITS_MANAGE", "Manage statutory contribution deposits"],
  ["ATTENDANCE_VIEW", "View attendance"],
  ["ATTENDANCE_EDIT", "Edit attendance"],
  ["OVERTIME_VIEW", "View overtime"],
  ["OVERTIME_REQUEST", "Submit overtime requests"],
  ["OVERTIME_MANAGE", "Approve and manage overtime"],
  ["LEAVE_VIEW", "View leave"],
  ["LEAVE_REQUEST", "Submit leave requests"],
  ["LEAVE_MANAGE", "Manage leave"],
  ["LEAVE_APPROVE", "Approve leave"],
  ["PAYROLL_VIEW", "View payroll"],
  ["PAYROLL_PROCESS", "Process payroll"],
  ["PAYROLL_APPROVE", "Approve payroll"],
  ["PAYROLL_PAY", "Initiate payments for approved payroll"],
  ["PAYROLL_LOCK", "Lock paid payroll periods"],
  ["PAYSLIP_VIEW", "View payslips"],
  ["PAYMENT_VIEW", "View payment records"],
  ["PAYMENT_INITIATE", "Initiate employee payments"],
  ["PAYMENT_VERIFY", "Verify payment evidence"],
  ["PAYMENT_RECONCILE", "Reconcile payments"],
  ["HOLIDAY_VIEW", "View holidays"],
  ["HOLIDAY_MANAGE", "Manage holidays"],
  ["ANALYTICS_VIEW", "View reports and analytics"],
  ["REPORT_CREATE", "Create reports"],
  ["REPORT_VIEW_OWN", "View own reports"],
  ["REPORT_VIEW_ASSIGNED", "View assigned reports"],
  ["REPORT_VIEW_ALL", "View all reports"],
  ["REPORT_ASSIGN", "Assign reports"],
  ["REPORT_UPDATE", "Update reports"],
  ["REPORT_COMMENT", "Comment on reports"],
  ["REPORT_RESOLVE", "Resolve reports"],
  ["REPORT_CLOSE", "Close reports"],
  ["REPORT_EXPORT", "Export reports"],
  ["USER_VIEW", "View users"],
  ["USER_CREATE", "Create users"],
  ["USER_EDIT", "Edit users"],
  ["USER_DEACTIVATE", "Activate/deactivate users"],
  ["PERMISSION_VIEW", "View permissions"],
  ["PERMISSION_GRANT", "Grant permissions"],
  ["PERMISSION_REVOKE", "Revoke permissions"],
  ["AUDIT_VIEW", "View audit records"],
  ["COMPANY_SETTINGS_MANAGE", "Manage company profile"],
  ["SECURITY_SETTINGS_MANAGE", "Manage security settings"],
  ["ACCOUNT_LINK_REVIEW", "Review employee account link requests"],
];

const ADMIN_ONLY_PERMISSION_CODES = new Set([
  "USER_VIEW", "USER_CREATE", "USER_EDIT", "USER_DEACTIVATE",
  "PERMISSION_VIEW", "PERMISSION_GRANT", "PERMISSION_REVOKE",
  "COMPANY_SETTINGS_MANAGE", "SECURITY_SETTINGS_MANAGE", "ACCOUNT_LINK_REVIEW",
]);

async function permissionState(userId, role) {
  const [defaults, overrides] = await Promise.all([
    prisma.rolePermission.findMany({ where: { role }, include: { permission: true } }),
    prisma.userPermission.findMany({ where: { userId }, include: { permission: true } }),
  ]);
  const defaultCodes = defaults.map((x) => x.permission.code);
  const overrideMap = Object.fromEntries(overrides.map((x) => [x.permission.code, x.granted]));
  const permissions = resolvePermissionCodes({
    defaultCodes,
    overrides: overrides.map((x) => ({ code: x.permission.code, granted: x.granted })),
    adminOnlyCodes: ADMIN_ONLY_PERMISSION_CODES,
    isAdmin: role === Role.ADMIN,
    allCodes: PERMISSIONS.map(([code]) => code),
  });
  return { defaults: defaultCodes, overrides: overrideMap, permissions };
}

async function effectivePermissions(userId, role) {
  if (role === Role.ADMIN) return PERMISSIONS.map(([code]) => code);
  return (await permissionState(userId, role)).permissions;
}

async function hasPermission(userId, role, code) {
  if (role === Role.ADMIN) return true;
  return (await effectivePermissions(userId, role)).includes(code);
}

async function requirePermission(req, res, next) {
  const code = req.permissionCode;
  const perms = await effectivePermissions(req.user.id, req.user.role);

  if (req.user.role === Role.ADMIN || perms.includes(code)) {
    return next();
  }

  return fail(res, 403, "Permission required: " + code);
}

function permission(code) {
  return (req, res, next) => {
    req.permissionCode = code;

    requirePermission(req, res, next).catch(() =>
      fail(res, 500, "Permission check failed"),
    );
  };
}

function anyPermission(...codes) {
  return async (req, res, next) => {
    try {
      if (req.user?.role === Role.ADMIN) return next();
      const current = await effectivePermissions(req.user.id, req.user.role);
      if (codes.some((code) => current.includes(code))) return next();
      return fail(res, 403, `One of these permissions is required: ${codes.join(", ")}`);
    } catch (error) {
      console.error("Permission check failed:", error);
      return fail(res, 500, "Permission check failed");
    }
  };
}

/* =========================================================
   INITIAL SETUP
========================================================= */

app.get("/api/setup/status", async (_req, res) => {
  try {
    const users = await prisma.user.count();

    res.json({
      initialized: users > 0,
    });
  } catch {
    fail(res, 500, "Could not read setup status");
  }
});

app.post("/api/setup", async (req, res) => {
  try {
    if (await prisma.user.count()) {
      return fail(res, 409, "System is already initialized");
    }

    const {
      email,
      password,
      companyName,
      legalName,
      address,
      phone,
      website,
      pan,
      vat,
      registrationNumber,
    } = req.body;

    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) return fail(res, 400, emailCheck.message);
    if (!email || !password || password.length < 12 || !companyName) {
      return fail(
        res,
        400,
        "Company name, valid email and a password of at least 12 characters are required",
      );
    }

    const hash = await passwordHash(password);

    const result = await prisma.$transaction(async (tx) => {
      const admin = await tx.user.create({
        data: {
          email: normalizeEmail(email),
          passwordHash: hash,
          role: Role.ADMIN,
          isActive: true,
          activatedAt: new Date(),
        },
      });

      await tx.companyProfile.upsert({
        where: {
          id: 1,
        },
        update: {
          companyName,
          legalName,
          address,
          phone,
          website,
          pan,
          vat,
          registrationNumber,
        },
        create: {
          id: 1,
          companyName,
          legalName,
          address,
          phone,
          website,
          pan,
          vat,
          registrationNumber,
        },
      });

      await tx.accountLimit.upsert({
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

      return admin;
    });

    await audit(req, "SYSTEM_INITIALIZED", "SYSTEM", result.id, {
      companyName,
    });

    res.status(201).json({
      message: "PayrollPro initialized successfully",
      adminId: result.id,
    });
  } catch (e) {
    console.error(e);

    fail(
      res,
      400,
      e.code === "P2002"
        ? "Email already exists"
        : "Could not initialize PayrollPro",
    );
  }
});

/* =========================================================
   COMPANY
========================================================= */

app.get("/api/company", auth, async (_req, res) => {
  const c = await prisma.companyProfile.findUnique({
    where: {
      id: 1,
    },
  });

  res.json(c || {});
});

app.patch("/api/company", auth, anyPermission("COMPANY_SETTINGS_MANAGE", "PAYROLL_CONFIG_MANAGE"), async (req, res) => {
  try {
    const allowed = [
      "companyName",
      "legalName",
      "logoUrl",
      "address",
      "phone",
      "email",
      "website",
      "pan",
      "vat",
      "registrationNumber",
      "currency",
      "timezone",
      "fiscalYear",
      "taxYearStartMonth",
      "statutoryReviewCycleMonths",
      "salaryBasis",
      "payFrequency",
      "enableOvertime",
      "enableIncomeTax",
      "enableSSF",
      "enableEPF",
      "enableOtherDeductions",
      "enableOtherEmployerContributions",
      "payslipFooter",
      "payslipSignature",
    ];

    const data = {};
    const serviceFlags = ["salaryBasis", "payFrequency", "enableOvertime", "enableIncomeTax", "enableSSF", "enableEPF", "enableOtherDeductions", "enableOtherEmployerContributions", "statutoryReviewCycleMonths"];
    const canManageCompanyProfile = await hasPermission(req.user.id, req.user.role, "COMPANY_SETTINGS_MANAGE");
    if (!canManageCompanyProfile && Object.keys(req.body).some((key) => !serviceFlags.includes(key))) return fail(res, 403, "Payroll configuration permission only allows payroll service switches; company profile details require company-settings permission");

    for (const k of allowed) {
      if (req.body[k] !== undefined) data[k] = req.body[k] === null ? "" : req.body[k];
    }
    if (data.email !== undefined && data.email !== "") { const check = validateEmail(data.email); if (!check.valid) return fail(res, 400, check.message); data.email = check.value; }
    if (data.phone !== undefined && data.phone !== "") { const normalized = normalizeNepalPhone(data.phone); if (!normalized) return fail(res, 400, "Enter a valid Nepal mobile number, e.g. 98XXXXXXXX or +97798XXXXXXXX."); data.phone = normalized; }
    if (data.pan !== undefined && data.pan !== "" && !validateNepalPan(data.pan)) return fail(res, 400, "Nepal PAN must contain exactly 9 digits.");
    if (data.vat !== undefined && data.vat !== "" && !validateNepalPan(data.vat)) return fail(res, 400, "VAT/PAN registration number must contain exactly 9 digits; verify the registration type before saving.");

    if (data.taxYearStartMonth !== undefined) {
      const month = Number(data.taxYearStartMonth);
      if (!Number.isInteger(month) || month < 1 || month > 12) return fail(res, 400, "Tax year start month must be between 1 and 12");
      data.taxYearStartMonth = month;
    }
    if (data.statutoryReviewCycleMonths !== undefined) {
      const months = Number(data.statutoryReviewCycleMonths);
      if (!Number.isInteger(months) || months < 1 || months > 24) return fail(res, 400, "Statutory administrative review cycle must be between 1 and 24 months.");
      data.statutoryReviewCycleMonths = months;
    }
    if (data.salaryBasis !== undefined) {
      data.salaryBasis = String(data.salaryBasis).toUpperCase();
      if (!["MONTHLY", "ANNUAL"].includes(data.salaryBasis)) return fail(res, 400, "Salary basis must be MONTHLY or ANNUAL");
    }
    if (data.payFrequency !== undefined) {
      data.payFrequency = String(data.payFrequency).toUpperCase();
      if (data.payFrequency !== "MONTHLY") return fail(res, 400, "Only MONTHLY pay frequency is currently supported");
    }
    for (const key of ["enableOvertime", "enableIncomeTax", "enableSSF", "enableEPF", "enableOtherDeductions", "enableOtherEmployerContributions"]) {
      if (data[key] !== undefined && typeof data[key] !== "boolean") return fail(res, 400, `${key} must be true or false`);
    }

    const before = await prisma.companyProfile.findUnique({
      where: {
        id: 1,
      },
    });

    const after = await prisma.companyProfile.upsert({
      where: {
        id: 1,
      },
      update: data,
      create: {
        id: 1,
        companyName: data.companyName || "Company",
        ...data,
      },
    });

    await audit(req, "COMPANY_PROFILE_UPDATED", "COMPANY", 1, {
      changes: changedFields(before, after, allowed),
    });

    res.json(after);
  } catch {
    fail(res, 400, "Could not update company profile");
  }
});

app.post(
  "/api/company/logo",
  auth,
  allow(Role.ADMIN),
  upload.single("logo"),
  async (req, res) => {
    try {
      if (!req.file) {
        return fail(res, 400, "Valid image required");
      }
      if (!hasAllowedFileSignature(req.file)) { fs.unlink(req.file.path, () => {}); return fail(res, 400, "The uploaded file content does not match a supported JPEG, PNG or WebP image."); }

      const url = `/uploads/${req.file.filename}`;

      await prisma.companyProfile.upsert({
        where: {
          id: 1,
        },
        update: {
          logoUrl: url,
        },
        create: {
          id: 1,
          companyName: "Company",
          logoUrl: url,
        },
      });

      await audit(req, "COMPANY_LOGO_UPDATED", "COMPANY", 1, {});

      res.json({
        logoUrl: url,
      });
    } catch {
      fail(res, 400, "Could not upload company logo");
    }
  },
);

/* =========================================================
   ACCOUNT LIMITS / PERMISSIONS
========================================================= */

app.get(
  "/api/admin/account-limits",
  auth,
  allow(Role.ADMIN),
  async (_req, res) => {
    const l = await prisma.accountLimit.upsert({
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

    const counts = await Promise.all([
      prisma.user.count({
        where: {
          role: Role.ADMIN,
          isActive: true,
        },
      }),
      prisma.user.count({
        where: {
          role: Role.HR,
          isActive: true,
        },
      }),
      prisma.user.count({
        where: {
          role: Role.PAYROLL_MANAGER,
          isActive: true,
        },
      }),
    ]);

    res.json({
      limits: l,
      active: {
        ADMIN: counts[0],
        HR: counts[1],
        PAYROLL_MANAGER: counts[2],
      },
    });
  },
);

app.patch(
  "/api/admin/account-limits",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const current = await prisma.accountLimit.upsert({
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

      const data = {};

      if (req.body.maxAdmins !== undefined) {
        data.maxAdmins = Math.max(1, Number(req.body.maxAdmins));
      }

      if (req.body.maxHr !== undefined) {
        data.maxHr = Math.max(1, Number(req.body.maxHr));
      }

      if (req.body.maxPayrollManagers !== undefined) {
        data.maxPayrollManagers = Math.max(
          1,
          Number(req.body.maxPayrollManagers),
        );
      }

      const active = await Promise.all([
        prisma.user.count({
          where: {
            role: Role.ADMIN,
            isActive: true,
          },
        }),
        prisma.user.count({
          where: {
            role: Role.HR,
            isActive: true,
          },
        }),
        prisma.user.count({
          where: {
            role: Role.PAYROLL_MANAGER,
            isActive: true,
          },
        }),
      ]);

      if (
        data.maxAdmins < active[0] ||
        data.maxHr < active[1] ||
        data.maxPayrollManagers < active[2]
      ) {
        return fail(
          res,
          400,
          "A limit cannot be lower than the current active account count",
        );
      }

      const x = await prisma.accountLimit.update({
        where: {
          id: current.id,
        },
        data,
      });

      await audit(req, "ACCOUNT_LIMITS_UPDATED", "ACCOUNT_LIMIT", 1, {
        from: current,
        to: x,
      });

      res.json(x);
    } catch {
      fail(res, 400, "Could not update account limits");
    }
  },
);

// A signed-in user must be able to load their own effective permissions.
// This endpoint intentionally does not require PERMISSION_VIEW; that permission
// remains reserved for the administrator permission-management screen.
app.get("/api/me/permissions", auth, async (req, res) => {
  try {
    const state = await permissionState(req.user.id, req.user.role);
    res.set("Cache-Control", "no-store");
    return res.json({ userId: req.user.id, ...state });
  } catch (error) {
    console.error("Could not resolve current-user permissions:", error);
    return fail(res, 500, "Could not load your permissions");
  }
});

app.get(
  "/api/permissions",
  auth,
  permission("PERMISSION_VIEW"),
  async (_req, res) =>
    res.json(
      await prisma.permission.findMany({
        orderBy: {
          code: "asc",
        },
      }),
    ),
);

app.get("/api/users/:id/permissions", auth, async (req, res) => {
  const id = num(req.params.id);
  // Users may read their own effective permissions. Only ADMIN may inspect another user.
  if (req.user.role !== Role.ADMIN && Number(req.user.id) !== id) {
    return fail(res, 403, "You may only view your own permissions");
  }
  const target = await prisma.user.findUnique({ where: { id }, select: { role: true } });
  if (!target) return fail(res, 404, "User not found");
  const state = await permissionState(id, target.role);
  res.json({ userId: id, ...state });
});

app.put(
  "/api/users/:id/permissions",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const id = num(req.params.id);
      const target = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true } });
      if (!target) return fail(res, 404, "User not found");
      if (target.role === Role.ADMIN) return fail(res, 400, "Administrator permissions cannot be edited");

      const requested = Array.isArray(req.body.overrides) ? req.body.overrides : null;
      if (!requested) return fail(res, 400, "An overrides array is required");
      const allPermissions = await prisma.permission.findMany();
      const byCode = new Map(allPermissions.map((p) => [p.code, p]));
      const normalized = new Map();
      for (const item of requested) {
        if (!item || typeof item.code !== "string" || ![true, false, null].includes(item.granted)) {
          return fail(res, 400, "Each override must contain a permission code and granted true, false, or null");
        }
        if (!byCode.has(item.code)) return fail(res, 400, `Unknown permission: ${item.code}`);
        if (ADMIN_ONLY_PERMISSION_CODES.has(item.code)) {
          if (item.granted === true) return fail(res, 403, `This permission is reserved for administrators: ${item.code}`);
          continue;
        }
        normalized.set(item.code, item.granted);
      }

      const before = await permissionState(id, target.role);
      await prisma.$transaction(async (tx) => {
        const restrictedIds = allPermissions.filter((p) => ADMIN_ONLY_PERMISSION_CODES.has(p.code)).map((p) => p.id);
        if (restrictedIds.length) {
          await tx.userPermission.deleteMany({ where: { userId: id, permissionId: { in: restrictedIds } } });
        }
        for (const [code, granted] of normalized.entries()) {
          const permissionRow = byCode.get(code);
          if (granted === null) {
            await tx.userPermission.deleteMany({ where: { userId: id, permissionId: permissionRow.id } });
          } else {
            await tx.userPermission.upsert({
              where: { userId_permissionId: { userId: id, permissionId: permissionRow.id } },
              update: { granted, grantedById: req.user.id, createdAt: new Date() },
              create: { userId: id, permissionId: permissionRow.id, granted, grantedById: req.user.id },
            });
          }
        }
      });

      const after = await permissionState(id, target.role);
      const beforeSet = new Set(before.permissions);
      const afterSet = new Set(after.permissions);
      const grantedCodes = [...afterSet].filter((code) => !beforeSet.has(code));
      const revokedCodes = [...beforeSet].filter((code) => !afterSet.has(code));
      const changed = [...new Set([...grantedCodes, ...revokedCodes])];

      await audit(req, "PERMISSIONS_UPDATED", "USER", id, {
        granted: grantedCodes, revoked: revokedCodes,
        overrides: [...normalized.entries()].map(([code, granted]) => ({ code, state: granted === null ? "DEFAULT" : granted ? "GRANTED" : "REVOKED" })),
      });
      await security(req, req.user.id, "USER_PERMISSIONS_CHANGED", { targetUserId: id, granted: grantedCodes, revoked: revokedCodes });

      for (const code of grantedCodes) {
        const label = byCode.get(code)?.name || code;
        await notify(id, "Permission granted", `An administrator granted you permission: ${label} (${code}). This access remains active until changed.`, "SECURITY");
      }
      for (const code of revokedCodes) {
        const label = byCode.get(code)?.name || code;
        await notify(id, "Permission revoked", `An administrator revoked your permission: ${label} (${code}). This restriction remains active until changed.`, "SECURITY");
      }
      if (!changed.length && normalized.size) {
        await notify(id, "Permission settings updated", "An administrator updated your permission settings. Your effective access did not change.", "SECURITY");
      }
      res.json({ userId: id, ...after, granted: grantedCodes, revoked: revokedCodes });
    } catch (e) {
      console.error("Permission update failed:", e);
      fail(res, 400, "Could not update permissions");
    }
  },
);

/* =========================================================
   AUTH
========================================================= */

const loginAttemptLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  keyGenerator: (req) => `login:${ipKeyGenerator(req.ip || "127.0.0.1")}:${normalizeEmail(req.body?.email || "unknown").slice(0, 254)}`,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (_req, res) => fail(res, 429, "Too many sign-in attempts for this account from this network. Wait 15 minutes before trying again."),
});

app.post("/api/auth/login", loginAttemptLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return fail(res, 400, "Email and password are required");
    }
    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) return fail(res, 400, emailCheck.message);

    const user = await prisma.user.findUnique({
      where: {
        email: normalizeEmail(email),
      },
      include: {
        employee: {
          include: {
            department: true,
            designation: true,
            branch: true,
          },
        },
      },
    });

    if (
      !user ||
      !user.isActive ||
      !(await bcrypt.compare(password, user.passwordHash))
    ) {
      return fail(res, 401, "Invalid credentials");
    }
    if (!user.activatedAt) return fail(res, 403, "Email verification is required. Open the activation link sent to your email address, then set your password before signing in.");

    const rawSession = randomToken();

    const session = await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(rawSession),
        expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
        ipAddress: clientIp(req),
        userAgent: req.headers["user-agent"] || null,
      },
    });

    const token = await sign(user, session.id);
    req.user = { id: user.id, role: user.role };

    await prisma.user.update({
      where: {
        id: user.id,
      },
      data: {
        lastLoginAt: new Date(),
        activatedAt: user.activatedAt || new Date(),
      },
    });

    await audit(req, "LOGIN", "USER", user.id, {
      email: user.email,
    });

    await security(req, user.id, "LOGIN", {
      email: user.email,
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        employee: user.employee,
        permissions: await effectivePermissions(user.id, user.role),
      },
    });
  } catch (e) {
    console.error(e);
    fail(res, 500, "Login failed");
  }
});

app.post("/api/auth/logout", auth, async (req, res) => {
  try {
    if (req.user.sid) {
      await prisma.session.updateMany({
        where: {
          id: Number(req.user.sid),
          userId: req.user.id,
        },
        data: {
          revokedAt: new Date(),
        },
      });
    }

    await audit(req, "LOGOUT", "USER", req.user.id, {});

    await security(req, req.user.id, "LOGOUT");

    res.json({
      message: "Signed out",
    });
  } catch {
    res.json({
      message: "Signed out",
    });
  }
});

app.get("/api/auth/me", auth, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: {
      id: req.user.id,
    },
    select: safeUser,
  });

  if (!user) {
    return fail(res, 404, "User not found");
  }

  res.json(user);
});

app.post("/api/auth/change-password", auth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!newPassword || newPassword.length < 8) {
      return fail(res, 400, "New password must be at least 8 characters");
    }

    const since =
      req.user.role === Role.EMPLOYEE
        ? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
        : new Date(Date.now() - 24 * 60 * 60 * 1000);

    const changes = await prisma.auditLog.count({
      where: {
        userId: req.user.id,
        action: "PASSWORD_CHANGED",
        createdAt: {
          gte: since,
        },
      },
    });

    const limit = req.user.role === Role.EMPLOYEE ? 1 : 3;

    if (changes >= limit) {
      return fail(
        res,
        429,
        `Password change limit reached (${limit}). Use Forgot Password or request the required approval.`,
      );
    }

    const u = await prisma.user.findUnique({
      where: {
        id: req.user.id,
      },
    });

    if (!(await bcrypt.compare(currentPassword, u.passwordHash))) {
      return fail(res, 400, "Current password is incorrect");
    }

    await prisma.user.update({
      where: {
        id: u.id,
      },
      data: {
        passwordHash: await bcrypt.hash(newPassword, 12),
        mustChangePassword: false,
      },
    });

    await audit(req, "PASSWORD_CHANGED", "USER", u.id, {});

    await security(req, u.id, "PASSWORD_CHANGED");

    await notify(
      u.id,
      "Password changed",
      "Your PayrollPro password was changed successfully.",
      "SECURITY",
    );

    res.json({
      message: "Password changed",
    });
  } catch (e) {
    console.error(e);
    fail(res, 500, "Could not change password");
  }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);

    if (!email) {
      return fail(res, 400, "Email is required");
    }

    const user = await prisma.user.findUnique({
      where: {
        email,
      },
    });

    const response = {
      message: "If the account exists, a password reset has been initiated.",
    };

    if (!user) {
      return res.json(response);
    }

    await prisma.passwordResetToken.deleteMany({
      where: {
        userId: user.id,
        usedAt: null,
      },
    });

    const raw = crypto.randomBytes(32).toString("hex");

    const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        type: PasswordTokenType.PASSWORD_RESET,
      },
    });

    await security(req, user.id, "PASSWORD_RESET_REQUESTED");

    await audit(req, "PASSWORD_RESET_REQUESTED", "USER", user.id, {});

    await notify(
      user.id,
      "Password reset requested",
      "A password reset was requested for your account.",
      "SECURITY",
    );

    const resetUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${raw}`;

    await sendSecurityEmail({
      to: user.email,
      subject: "PayrollPro password reset",
      html: `
          <p>A password reset was requested for your PayrollPro account.</p>
          <p><a href="${resetUrl}">Reset your password</a></p>
          <p>This link expires in 15 minutes and can only be used once.</p>
        `,
    }).catch(() => {});

    if (process.env.NODE_ENV !== "production") {
      response.devResetToken = raw;
    }

    res.json(response);
  } catch (e) {
    console.error(e);
    fail(res, 500, "Unable to process password reset request");
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const raw = String(req.body.token || "");

    const newPassword = String(req.body.newPassword || "");

    if (raw.length < 32 || newPassword.length < 8) {
      return fail(res, 400, "A valid reset token and password are required");
    }

    const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");

    const result = await prisma.$transaction(async (tx) => {
      const token = await tx.passwordResetToken.findUnique({
        where: {
          tokenHash,
        },
      });

      if (!token || token.usedAt || token.expiresAt <= new Date()) {
        throw new Error("Reset token is invalid or expired");
      }

      const hash = await bcrypt.hash(newPassword, 12);

      await tx.user.update({
        where: {
          id: token.userId,
        },
        data: {
          passwordHash: hash,
          mustChangePassword: false,
          ...(token.type === PasswordTokenType.ACTIVATION
            ? {
                isActive: true,
                activatedAt: new Date(),
                employee: {
                  update: {
                    status: "ACTIVE",
                  },
                },
              }
            : {}),
        },
      });

      await tx.passwordResetToken.update({
        where: {
          id: token.id,
        },
        data: {
          usedAt: new Date(),
        },
      });

      await tx.session.updateMany({
        where: {
          userId: token.userId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
        },
      });

      return token.userId;
    });

    await security(req, result, "PASSWORD_RESET_COMPLETED");

    await audit(req, "PASSWORD_RESET_COMPLETED", "USER", result, {});

    await notify(
      result,
      "Password reset completed",
      "Your PayrollPro password was reset successfully.",
      "SECURITY",
    );

    res.json({
      message: "Password reset successfully",
    });
  } catch (e) {
    fail(
      res,
      400,
      e.message === "Reset token is invalid or expired"
        ? e.message
        : "Unable to reset password",
    );
  }
});

/* =========================================================
   DASHBOARD
========================================================= */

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
    console.error("Dashboard failed:", e);
    return fail(res, 500, "Dashboard failed");
  }
});

/* =========================================================
   DEPARTMENTS
========================================================= */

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

/* =========================================================
   BRANCHES
========================================================= */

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

/* =========================================================
   DESIGNATIONS
========================================================= */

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

/* =========================================================
   EMPLOYEES
========================================================= */

function initialsFromName(firstName, lastName) {
  const a = String(firstName || "")
    .trim()
    .charAt(0)
    .toUpperCase();

  const b = String(lastName || "")
    .trim()
    .charAt(0)
    .toUpperCase();

  return `${a}${b}`;
}

async function generateEmployeeCode(tx, departmentId, firstName, lastName) {
  const department = await tx.department.findUnique({
    where: {
      id: departmentId,
    },
  });

  if (!department) {
    throw new Error("Department not found");
  }

  const number = department.nextEmployeeNo;

  const initials = initialsFromName(firstName, lastName);

  const base = `${department.code}-${String(number).padStart(
    4,
    "0",
  )}-${initials}`;

  let candidate = base;
  let suffix = 2;

  while (
    await tx.employee.findUnique({
      where: {
        employeeCode: candidate,
      },
      select: {
        id: true,
      },
    })
  ) {
    candidate = `${base}-${suffix}`;
    suffix++;
  }

  await tx.department.update({
    where: {
      id: department.id,
    },
    data: {
      nextEmployeeNo: {
        increment: 1,
      },
    },
  });

  return candidate;
}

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
    console.error(e);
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
        await sendSecurityEmail({ to: employee.email, subject: "Activate your PayrollPro employee account", html: `<p>Your PayrollPro employee profile has been created.</p><p><strong>Employee ID:</strong> ${employee.employeeCode}</p><p><a href="${activationUrl}">Activate your account and set your password</a></p><p>This link expires in 24 hours.</p>` }).catch((emailError) => console.error("Employee activation email failed:", emailError));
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
      console.error(e);

      fail(res, 400, e.message || "Could not create employee");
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
        }).catch((emailError) => console.error("Employee activation email failed:", emailError));
      }
      res.status(accountCreated ? 201 : 200).json({
        message: accountCreated ? "Employee login account created" : "Existing employee login linked",
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        account: { email: user.email, role: user.role, activationToken: process.env.NODE_ENV === "production" ? undefined : activationToken },
      });
    } catch (e) {
      console.error(e);
      fail(res, 400, "Could not create or link employee account");
    }
  },
);

// Employee profile changes are proposed first and only applied after HR/Admin review.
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
  } catch (e) { console.error(e); fail(res, 400, "Could not submit profile-change request"); }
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
    console.error(e); fail(res, 400, "Could not review profile-change request");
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
            "dateOfBirth", "joiningDate", "status",
          ];

      const data = {};
      if (req.body.email !== undefined) {
        const check = validateEmail(req.body.email); if (!check.valid) return fail(res, 400, check.message);
        const duplicate = await prisma.employee.findFirst({ where: { id: { not: id }, email: { equals: check.value, mode: "insensitive" } }, select: { id: true } });
        const duplicateUser = await prisma.user.findFirst({ where: { email: { equals: check.value, mode: "insensitive" }, employeeId: { not: id } }, select: { id: true, employeeId: true } });
        if (duplicate || (duplicateUser && duplicateUser.employeeId !== id)) return fail(res, 409, "This email address is already used by another employee or login account.");
      }
      if (req.body.phone !== undefined && req.body.phone && !normalizeNepalPhone(req.body.phone)) return fail(res, 400, "Enter a valid Nepal mobile number, e.g. 98XXXXXXXX or +97798XXXXXXXX.");
      for (const field of ["dateOfBirth", "joiningDate"]) { if (req.body[field]) { const check = parseStrictDate(req.body[field], field === "dateOfBirth" ? "Date of birth" : "Joining date"); if (!check.valid) return fail(res, 400, check.message); } }

      for (const key of allowed) {
        if (req.body[key] === undefined) {
          continue;
        }

        if (["departmentId", "designationId", "branchId"].includes(key)) {
          data[key] =
            req.body[key] === null || req.body[key] === ""
              ? null
              : num(req.body[key]);
        } else if (["dateOfBirth", "joiningDate"].includes(key)) {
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
        await sendSecurityEmail({ to: employee.email, subject: "Verify your updated PayrollPro email", html: `<p>Your employee account email was changed by an authorized administrator.</p><p><a href="${activationUrl}">Verify this email and reactivate your account</a></p><p>This link expires in 24 hours.</p>` }).catch((mailError) => console.error("Updated employee email verification failed:", mailError));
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

      const employee = await prisma.employee.update({
        where: {
          id,
        },
        data: {
          status,
        },
        include: employeeInclude,
      });

      await audit(req, "STATUS_CHANGED", "EMPLOYEE", id, {
        status,
      });

      res.json(employee);
    } catch {
      fail(res, 400, "Could not update employee status");
    }
  },
);

/* =========================================================
   ATTENDANCE
========================================================= */
// app.get(
//   "/api/attendance",
//   auth,
//   async (req, res) => {
//     try {
//       const where = {};

//       if (req.query.employeeId) {
//         where.employeeId =
//           num(req.query.employeeId);
//       }

//       if (req.query.from || req.query.to) {
//         where.workDate = {};

//         if (req.query.from) {
//           where.workDate.gte =
//             dateOnly(req.query.from);
//         }

//         if (req.query.to) {
//           const end = dateOnly(
//             req.query.to,
//           );
//           end.setDate(end.getDate() + 1);
//           where.workDate.lt = end;
//         }
//       }

//       if (req.user.role === Role.EMPLOYEE) {
//         where.employeeId =
//           req.user.employeeId;
//       }

//       res.json(
//         await prisma.attendance.findMany({
//           where,
//           include: attendanceInclude,
//           orderBy: [
//             {
//               workDate: "desc",
//             },
//             {
//               employeeId: "asc",
//             },
//           ],
//           take: 1000,
//         }),
//       );
//     } catch (e) {
//       console.error(e);
//       fail(
//         res,
//         500,
//         "Could not load attendance",
//       );
//     }
//   },
// );
// app.get(
//   "/api/attendance/me",
//   auth,
//   async (req, res) => {
//     try {
//       if (!req.user.employeeId) {
//         return res.json([]);
//       }

//       res.json(
//         await prisma.attendance.findMany({
//           where: {
//             employeeId:
//               req.user.employeeId,
//           },
//           include: attendanceInclude,
//           orderBy: {
//             workDate: "desc",
//           },
//           take: 500,
//         }),
//       );
//     } catch (e) {
//       console.error(e);
//       fail(
//         res,
//         500,
//         "Could not load your attendance",
//       );
//     }
//   },
// );
// app.get(
//   "/api/attendance/pending",
//   auth,
//   allow(Role.ADMIN, Role.HR),
//   async (_req, res) => {
//     try {
//       const rows =
//         await prisma.attendance.findMany({
//           where: {
//             OR: [
//               {
//                 checkIn: {
//                   not: null,
//                 },
//                 checkInStatus:
//                   AttendanceApprovalStatus.PENDING,
//               },
//               {
//                 checkOut: {
//                   not: null,
//                 },
//                 checkOutStatus:
//                   AttendanceApprovalStatus.PENDING,
//               },
//             ],
//           },
//           include: attendanceInclude,
//           orderBy: {
//             workDate: "desc",
//           },
//           take: 500,
//         });

//       res.json(rows);
//     } catch {
//       fail(
//         res,
//         500,
//         "Could not load pending attendance",
//       );
//     }
//   },
// );
// app.post(
//   "/api/attendance/check-in",
//   auth,
//   allow(Role.EMPLOYEE, Role.HR, Role.PAYROLL_MANAGER, Role.ADMIN),
//   async (req, res) => {
//     try {
//       if (!req.user.employeeId) {
//         return fail(res, 400, "Employee account is not linked");
//       }

//       const workDate = dateOnly(new Date());

//       const existing = await prisma.attendance.findUnique({
//         where: {
//           employeeId_workDate: {
//             employeeId: req.user.employeeId,
//             workDate,
//           },
//         },
//         include: {
//           requests: {
//             where: { type: "CHECK_IN" },
//             orderBy: { createdAt: "desc" },
//             take: 1,
//           },
//         },
//       });

//       if (existing?.checkInStatus === AttendanceApprovalStatus.APPROVED) {
//         return fail(res, 400, "Your check-in is already approved");
//       }

//       if (existing?.requests?.[0]?.status === AttendanceApprovalStatus.PENDING) {
//         return fail(res, 400, "A check-in request is already pending");
//       }

//       const checkIn = new Date();
//       let attendance;

//       if (existing) {
//         attendance = await prisma.attendance.update({
//           where: { id: existing.id },
//           data: {
//             checkIn,
//             checkInRecordedById: req.user.id,
//             checkInStatus: AttendanceApprovalStatus.PENDING,
//             checkInApprovedById: null,
//             checkInApprovedAt: null,
//             workedDurationMinutes: null,
//             status: AttendanceStatus.PRESENT,
//           },
//         });
//       } else {
//         attendance = await prisma.attendance.create({
//           data: {
//             employeeId: req.user.employeeId,
//             workDate,
//             checkIn,
//             checkInRecordedById: req.user.id,
//             checkInStatus: AttendanceApprovalStatus.PENDING,
//             status: AttendanceStatus.PRESENT,
//           },
//         });
//       }

//       if (!attendance?.id) {
//         return fail(res, 400, "Could not create attendance row");
//       }

//       const request = await prisma.attendanceRequest.create({
//         data: {
//           attendanceId: attendance.id,
//           type: "CHECK_IN",
//           eventTime: checkIn,
//           status: AttendanceApprovalStatus.PENDING,
//           recordedById: req.user.id,
//         },
//       });

//       await audit(req, "CHECK_IN", "ATTENDANCE", attendance.id, {
//         employeeId: attendance.employeeId,
//         requestId: request.id,
//         workDate: attendance.workDate,
//       });

//       const result = await prisma.attendance.findUnique({
//         where: { id: attendance.id },
//         include: attendanceInclude,
//       });

//       return res.json(result);
//     } catch (e) {
//       console.error(e);
//       fail(res, 400, "Could not check in");
//     }
//   },
// );
// app.post(
//   "/api/attendance/check-out",
//   auth,
//   allow(Role.EMPLOYEE, Role.HR, Role.PAYROLL_MANAGER, Role.ADMIN),
//   async (req, res) => {
//     try {
//       if (!req.user.employeeId) {
//         return fail(res, 400, "Employee account is not linked");
//       }

//       const workDate = dateOnly(new Date());

//       const row = await prisma.attendance.findUnique({
//         where: {
//           employeeId_workDate: {
//             employeeId: req.user.employeeId,
//             workDate,
//           },
//         },
//         include: {
//           requests: {
//             where: { type: "CHECK_OUT" },
//             orderBy: { createdAt: "desc" },
//             take: 1,
//           },
//         },
//       });

//       if (!row?.checkIn) {
//         return fail(res, 400, "You must check in first");
//       }

//       if (row.checkInStatus !== AttendanceApprovalStatus.APPROVED) {
//         return fail(
//           res,
//           400,
//           "Your check-in must be approved before you can check out",
//         );
//       }

//       if (row.checkOutStatus === AttendanceApprovalStatus.APPROVED) {
//         return fail(res, 400, "Your check-out is already approved");
//       }

//       if (row.requests?.[0]?.status === AttendanceApprovalStatus.PENDING) {
//         return fail(res, 400, "A check-out request is already pending");
//       }

//       const checkOut = new Date();

//       const attendance = await prisma.attendance.update({
//         where: { id: row.id },
//         data: {
//           checkOut,
//           checkOutRecordedById: req.user.id,
//           checkOutStatus: AttendanceApprovalStatus.PENDING,
//           checkOutApprovedById: null,
//           checkOutApprovedAt: null,
//           workedDurationMinutes: null,
//         },
//       });

//       const request = await prisma.attendanceRequest.create({
//         data: {
//           attendanceId: attendance.id,
//           type: "CHECK_OUT",
//           eventTime: checkOut,
//           status: AttendanceApprovalStatus.PENDING,
//           recordedById: req.user.id,
//         },
//       });

//       await audit(req, "CHECK_OUT", "ATTENDANCE", attendance.id, {
//         employeeId: attendance.employeeId,
//         requestId: request.id,
//         workDate: attendance.workDate,
//       });

//       const result = await prisma.attendance.findUnique({
//         where: { id: attendance.id },
//         include: attendanceInclude,
//       });

//       return res.json(result);
//     } catch (e) {
//       console.error(e);
//       fail(res, 400, "Could not check out");
//     }
//   },
// );
// app.post(
//   "/api/attendance",
//   auth,
//   allow(Role.ADMIN, Role.HR),
//   async (req, res) => {
//     try {
//       const employeeId = num(
//         req.body.employeeId,
//       );

//       if (!employeeId || !req.body.workDate) {
//         return fail(
//           res,
//           400,
//           "Employee and work date are required",
//         );
//       }

//       const workDate = dateOnly(
//         req.body.workDate,
//       );

//       const data = {
//         employeeId,
//         workDate,
//         checkIn: req.body.checkIn
//           ? new Date(req.body.checkIn)
//           : null,
//         checkInRecordedById:
//           req.body.checkIn
//             ? req.user.id
//             : null,
//         checkInStatus:
//           req.body.checkIn
//             ? AttendanceApprovalStatus.APPROVED
//             : AttendanceApprovalStatus.PENDING,
//         checkInApprovedById:
//           req.body.checkIn
//             ? req.user.id
//             : null,
//         checkInApprovedAt:
//           req.body.checkIn
//             ? new Date()
//             : null,
//         checkOut: req.body.checkOut
//           ? new Date(req.body.checkOut)
//           : null,
//         checkOutRecordedById:
//           req.body.checkOut
//             ? req.user.id
//             : null,
//         checkOutStatus:
//           req.body.checkOut
//             ? AttendanceApprovalStatus.APPROVED
//             : AttendanceApprovalStatus.PENDING,
//         checkOutApprovedById:
//           req.body.checkOut
//             ? req.user.id
//             : null,
//         checkOutApprovedAt:
//           req.body.checkOut
//             ? new Date()
//             : null,
//         status:
//           req.body.status ||
//           AttendanceStatus.PRESENT,
//         remarks:
//           req.body.remarks || null,
//       };

//       const attendance =
//         await prisma.attendance.upsert({
//           where: {
//             employeeId_workDate: {
//               employeeId,
//               workDate,
//             },
//           },
//           update: data,
//           create: data,
//           include: attendanceInclude,
//         });

//       await audit(
//         req,
//         "ATTENDANCE_MANUAL",
//         "ATTENDANCE",
//         attendance.id,
//         {
//           employeeId,
//           workDate,
//         },
//       );

//       res.status(201).json(
//         attendance,
//       );
//     } catch (e) {
//       console.error(e);
//       fail(
//         res,
//         400,
//         "Could not save attendance",
//       );
//     }
//   },
// );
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
/* 1) GET /api/attendance */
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
    console.error(e);
    fail(res, 500, "Could not load attendance");
  }
});

/* 2) GET /api/attendance/me */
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
    console.error(e);
    fail(res, 500, "Could not load your attendance");
  }
});

/* 3) GET /api/attendance/pending  — returns AttendanceRequest[] */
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
      console.error(e);
      fail(res, 500, "Could not load pending attendance approvals");
    }
  },
);

/* 4) POST /api/attendance/check-in */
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
      console.error(e);
      fail(res, 400, "Could not check in");
    }
  },
);

/* 5) POST /api/attendance/check-out */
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
      console.error(e);
      fail(res, 400, "Could not check out");
    }
  },
);

/* 6) POST /api/attendance — manual HR/Admin entry */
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
      console.error(e);
      fail(res, 400, "Could not save attendance");
    }
  },
);

/* 7) POST /api/attendance/requests/:requestId/approve */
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
      console.error(e);
      fail(res, 400, "Could not approve attendance request");
    }
  },
);

/* 8) POST /api/attendance/requests/:requestId/reject */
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
      console.error(e);
      fail(res, 400, "Could not reject attendance request");
    }
  },
);
/* =========================================================
   OVERTIME
========================================================= */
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
      console.error(e);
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

/* =========================================================
   LEAVE TYPES  (matches schema)
========================================================= */
app.get("/api/leave-types", auth, anyPermission("LEAVE_VIEW", "LEAVE_REQUEST", "LEAVE_MANAGE", "LEAVE_APPROVE"), async (_req, res) => {
  try {
    res.json(
      await prisma.leaveType.findMany({
        orderBy: { name: "asc" },
      }),
    );
  } catch (e) {
    console.error(e);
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
      console.error(e);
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
      console.error(e);
      fail(res, 400, "Could not update leave type");
    }
  },
);
/* =========================================================
   LEAVE
========================================================= */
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
    console.error(e);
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
      console.error(e);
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
      console.error(e);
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

/* =========================================================
   HOLIDAYS
========================================================= */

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
      console.error(e);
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

/* =========================================================
   WORK SCHEDULES
========================================================= */

app.get("/api/work-schedules", auth, anyPermission("HOLIDAY_VIEW", "HOLIDAY_MANAGE"), async (_req, res) => {
  try {
    const rows = await prisma.workSchedule.findMany({ include: { branch: true }, orderBy: [{ branchId: "asc" }, { effectiveFrom: "desc" }] });
    res.json(rows);
  } catch (error) {
    console.error("Work schedule list:", error);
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
    console.error("Work schedule create:", error);
    fail(res, 400, error.message || "Could not create work schedule");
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
    console.error("Work schedule update:", error);
    fail(res, 400, "Could not update work schedule");
  }
});

/* =========================================================
   SALARY
========================================================= */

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
    console.error("Salary approval queue:", e);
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
      console.error("Salary change submission:", e);
      fail(res, 400, e.message || "Could not submit salary change for approval");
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
    console.error("Salary change approval:", e);
    fail(res, 400, e.message || "Could not approve salary change");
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
    console.error("Salary change rejection:", e);
    fail(res, 400, e.message || "Could not reject salary change");
  }
});

/* =========================================================
   STATUTORY CONFIGURATION
========================================================= */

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
      console.error(e);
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
      console.error(e);
      fail(res, 400, e.message || "Could not create statutory configuration");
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
  } catch (e) { fail(res, 400, e.message || "Could not update statutory draft"); }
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
  } catch (e) { fail(res, 400, e.message || "Could not delete statutory draft"); }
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
  } catch (e) { fail(res, 400, e.message || "Could not submit statutory rule"); }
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
  } catch (e) { fail(res, 400, e.message || "Could not return statutory rule"); }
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
      fail(res, 400, e.message || "Could not activate statutory configuration");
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
      console.error("Could not load statutory enrollments:", e);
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
      console.error(e);
      fail(res, 400, e.message || "Could not create statutory enrollment");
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
      console.error(error);
      fail(res, 400, error.message || "Could not create bulk statutory assignments.");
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

/* =========================================================
   POST-FINALIZATION PAYROLL ADJUSTMENT LEDGER
========================================================= */
app.get("/api/payroll-adjustments", auth, anyPermission("PAYROLL_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"), async (req, res) => {
  try {
    const where = req.user.role === Role.EMPLOYEE ? { payrollRecord: { employeeId: req.user.employeeId || -1 } } : {};
    const rows = await prisma.payrollAdjustment.findMany({ where, include: { payrollRecord: { include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } }, period: true } }, events: { orderBy: { createdAt: "asc" } }, recoveryLines: { include: { payrollRecord: { include: { period: true } } } } }, orderBy: { createdAt: "desc" }, take: 1000 });
    res.json(rows.map((row) => ({ ...row, recoveredAmount: row.recoveryLines.reduce((sum, line) => sum + Number(line.amount), 0), outstandingRecovery: Math.max(0, Number(row.amount) - row.recoveryLines.reduce((sum, line) => sum + Number(line.amount), 0)) })));
  } catch (e) { fail(res, 500, e.message || "Could not load payroll adjustments"); }
});
app.get("/api/payroll-records/:id/adjustments", auth, anyPermission("PAYROLL_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"), async (req, res) => {
  try {
    const record = await prisma.payrollRecord.findUnique({ where: { id: num(req.params.id) }, include: { employee: { select: { id: true } } } });
    if (!record) return fail(res, 404, "Payroll record not found");
    if (req.user.role === Role.EMPLOYEE && record.employeeId !== req.user.employeeId) return fail(res, 404, "Payroll record not found");
    const rows = await prisma.payrollAdjustment.findMany({ where: { payrollRecordId: record.id }, include: { events: { orderBy: { createdAt: "asc" } }, recoveryLines: { include: { payrollRecord: { include: { period: true } } } } }, orderBy: { createdAt: "desc" } });
    const approvedImpact = rows.filter((row) => row.status === "APPROVED").reduce((sum, row) => sum + Number(row.impactAmount || 0), 0);
    const items = rows.map((row) => ({ ...row, recoveredAmount: row.recoveryLines.reduce((sum, line) => sum + Number(line.amount), 0), outstandingRecovery: Math.max(0, Number(row.amount) - row.recoveryLines.reduce((sum, line) => sum + Number(line.amount), 0)) }));
    res.json({ items, originalNet: Number(record.net), adjustedNet: Math.max(0, Number(record.net) + approvedImpact), approvedImpact });
  } catch (e) { fail(res, 500, e.message || "Could not load adjustment ledger"); }
});

app.post("/api/payroll-records/:id/adjustments", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try {
    const record = await prisma.payrollRecord.findUnique({ where: { id: num(req.params.id) }, include: { period: true } });
    if (!record || ![PayrollStatus.ADMIN_APPROVED, PayrollStatus.PAID, PayrollStatus.LOCKED].includes(record.period.status)) return fail(res, 409, "Adjustments are available only after Admin approval; the original payroll record remains unchanged");
    const type = String(req.body.type || "").toUpperCase();
    if (!["SUPPLEMENTAL", "DEDUCTION", "RECOVERY", "REVERSAL"].includes(type)) return fail(res, 400, "Choose SUPPLEMENTAL, DEDUCTION, RECOVERY or REVERSAL");
    const amount = Number(req.body.amount);
    const reason = String(req.body.reason || "").trim();
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999 || reason.length < 8) return fail(res, 400, "Enter a positive amount and a reason of at least 8 characters");
    let original = null;
    if (type === "REVERSAL") {
      original = await prisma.payrollAdjustment.findUnique({ where: { id: num(req.body.reversesAdjustmentId) } });
      if (!original || original.payrollRecordId !== record.id || original.status !== "APPROVED" || original.type === "REVERSAL" || (original.type === "RECOVERY" && Number(original.recoveredAmount || 0) > 0)) return fail(res, 400, "Select an approved adjustment that has not already been reversed or recovered");
      const priorReversal = await prisma.payrollAdjustment.findUnique({ where: { reversesAdjustmentId: original.id } });
      if (priorReversal) return fail(res, 409, "This adjustment already has a reversal request");
      if (Math.abs(Number(original.amount) - amount) > 0.001) return fail(res, 400, "A reversal must match the original adjustment amount exactly");
    } else if (req.body.reversesAdjustmentId) return fail(res, 400, "Only REVERSAL entries may reference another adjustment");
    const created = await prisma.$transaction(async (tx) => {
      if (type === "RECOVERY") {
        const payments = await tx.paymentRecord.findMany({ where: { payrollRecordId: record.id, status: PaymentStatus.RECONCILED }, select: { amount: true } });
        const paidAmount = payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
        const reservedRecoveries = await tx.payrollAdjustment.findMany({ where: { payrollRecordId: record.id, type: "RECOVERY", status: { in: ["PENDING", "RETURNED", "APPROVED"] } }, select: { amount: true } });
        const reservedAmount = reservedRecoveries.reduce((sum, recovery) => sum + Number(recovery.amount), 0);
        if (paidAmount <= 0 || reservedAmount + amount > paidAmount + 0.005) throw new Error("Recovery requests cannot exceed the reconciled amount paid, including other pending or approved recoveries");
      }
      const row = await tx.payrollAdjustment.create({ data: { payrollRecordId: record.id, type, amount, reason, reference: String(req.body.reference || "").trim() || null, requestedById: req.user.id, reversesAdjustmentId: original?.id || null, events: { create: { actorId: req.user.id, action: "CREATED", toStatus: "PENDING", notes: reason, snapshot: { type, amount, reference: req.body.reference || null } } } } });
      return row;
    }, { isolationLevel: "Serializable" });
    await audit(req, "PAYROLL_ADJUSTMENT_SUBMITTED", "PAYROLL_ADJUSTMENT", created.id, { payrollRecordId: record.id, type, amount });
    res.status(201).json(created);
  } catch (e) { fail(res, 400, e.message || "Could not create payroll adjustment"); }
});

app.post("/api/payroll-adjustments/:id/review", auth, permission("PAYROLL_APPROVE"), async (req, res) => {
  try {
    const id = num(req.params.id), decision = String(req.body.decision || "").toUpperCase(), notes = String(req.body.notes || "").trim();
    if (!["APPROVE", "RETURN", "REJECT"].includes(decision)) return fail(res, 400, "Choose APPROVE, RETURN or REJECT");
    if (decision !== "APPROVE" && notes.length < 8) return fail(res, 400, "Provide at least 8 characters explaining the return or rejection");
    const row = await prisma.payrollAdjustment.findUnique({ where: { id }, include: { payrollRecord: { include: { period: true, adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } }, payments: { select: { amount: true, status: true } } } } } });
    if (!row || row.status !== "PENDING") return fail(res, 409, "Only pending adjustment requests can be reviewed");
    if (row.requestedById === req.user.id) return fail(res, 403, "The person who requested an adjustment cannot review it");
    if (![PayrollStatus.ADMIN_APPROVED, PayrollStatus.PAID, PayrollStatus.LOCKED].includes(row.payrollRecord.period.status)) return fail(res, 409, "The payroll period is no longer eligible for adjustment review");
    let impactAmount = 0;
    if (decision === "APPROVE") {
      if (row.type === "REVERSAL") {
        const original = await prisma.payrollAdjustment.findUnique({ where: { id: row.reversesAdjustmentId } });
        if (!original || original.status !== "APPROVED" || (original.type === "RECOVERY" && Number(original.recoveredAmount || 0) > 0)) return fail(res, 409, "The original adjustment is no longer eligible for reversal");
        const alreadyReversed = await prisma.payrollAdjustment.findFirst({ where: { reversesAdjustmentId: original.id, status: "APPROVED" } });
        if (alreadyReversed) return fail(res, 409, "The original adjustment has already been reversed");
        impactAmount = -Number(original.impactAmount);
      } else impactAmount = adjustmentImpact(row);
      if (row.type === "RECOVERY") {
        const reconciledAmount = row.payrollRecord.payments.filter((payment) => payment.status === PaymentStatus.RECONCILED).reduce((sum, payment) => sum + Number(payment.amount), 0);
        const otherRecoveries = await prisma.payrollAdjustment.findMany({ where: { payrollRecordId: row.payrollRecordId, type: "RECOVERY", status: "APPROVED", id: { not: row.id } }, select: { amount: true } });
        const alreadyReserved = otherRecoveries.reduce((sum, recovery) => sum + Number(recovery.amount), 0);
        if (Number(row.amount) + alreadyReserved > reconciledAmount + 0.005) return fail(res, 409, "The recovery amount now exceeds the reconciled amount paid after other approved recoveries. Correct the request and resubmit it.");
      }
      if (impactAmount < 0) {
        const currentAdjustedNet = Math.max(0, Number(row.payrollRecord.net) + row.payrollRecord.adjustments.reduce((sum, item) => sum + Number(item.impactAmount || 0), 0));
        const alreadyPaid = row.payrollRecord.payments.filter((payment) => ![PaymentStatus.FAILED, PaymentStatus.REVERSED].includes(payment.status)).reduce((sum, payment) => sum + Number(payment.amount), 0);
        if (currentAdjustedNet + impactAmount < alreadyPaid - 0.005) return fail(res, 409, "This reduction would make the payable balance lower than payments already initiated. Use a RECOVERY request to collect an overpayment through a later payroll instead.");
      }
    }
    const nextStatus = decision === "APPROVE" ? "APPROVED" : decision === "RETURN" ? "RETURNED" : "REJECTED";
    const updated = await prisma.$transaction(async (tx) => {
      if (decision === "APPROVE") {
        const currentRecord = await tx.payrollRecord.findUnique({ where: { id: row.payrollRecordId }, include: { adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } }, payments: { select: { amount: true, status: true } } } });
        if (!currentRecord) throw new Error("The source payroll record no longer exists");
        if (row.type === "RECOVERY") {
          const paidAmount = currentRecord.payments.filter((payment) => payment.status === PaymentStatus.RECONCILED).reduce((sum, payment) => sum + Number(payment.amount), 0);
          const otherRecoveries = await tx.payrollAdjustment.findMany({ where: { payrollRecordId: row.payrollRecordId, type: "RECOVERY", status: "APPROVED", id: { not: row.id } }, select: { amount: true } });
          const otherReserved = otherRecoveries.reduce((sum, recovery) => sum + Number(recovery.amount), 0);
          if (Number(row.amount) + otherReserved > paidAmount + 0.005) throw new Error("Recovery request exceeds the reconciled amount paid after other approved recoveries");
        }
        if (impactAmount < 0) {
          const currentAdjustedNet = Math.max(0, Number(currentRecord.net) + currentRecord.adjustments.reduce((sum, item) => sum + Number(item.impactAmount || 0), 0));
          const alreadyPaid = currentRecord.payments.filter((payment) => ![PaymentStatus.FAILED, PaymentStatus.REVERSED].includes(payment.status)).reduce((sum, payment) => sum + Number(payment.amount), 0);
          if (currentAdjustedNet + impactAmount < alreadyPaid - 0.005) throw new Error("This reduction would make the payable balance lower than payments already initiated. Use a RECOVERY request instead.");
        }
      }
      const changed = await tx.payrollAdjustment.update({ where: { id }, data: { status: nextStatus, impactAmount, reviewedById: req.user.id, reviewNotes: notes || null, approvedAt: decision === "APPROVE" ? new Date() : null, events: { create: { actorId: req.user.id, action: decision, fromStatus: "PENDING", toStatus: nextStatus, notes: notes || null, snapshot: { impactAmount } } } } });
      if (decision === "APPROVE" && row.type === "REVERSAL" && row.reversesAdjustmentId) {
        const original = await tx.payrollAdjustment.findUnique({ where: { id: row.reversesAdjustmentId } });
        if (!original || original.status !== "APPROVED" || (original.type === "RECOVERY" && Number(original.recoveredAmount || 0) > 0)) throw new Error("The original adjustment has already been recovered or is no longer eligible for reversal");
        if (original.type === "RECOVERY") await tx.payrollAdjustment.update({ where: { id: original.id }, data: { status: "REVERSED", events: { create: { actorId: req.user.id, action: "RECOVERY_CANCELLED_BY_REVERSAL", fromStatus: "APPROVED", toStatus: "REVERSED", notes: `Reversed by adjustment #${id}` } } } });
      }
      await tx.payrollRecord.update({ where: { id: row.payrollRecordId }, data: { adjustmentVersion: { increment: 1 } } });
      return changed;
    }, { isolationLevel: "Serializable" });
    await audit(req, `PAYROLL_ADJUSTMENT_${decision}`, "PAYROLL_ADJUSTMENT", id, { payrollRecordId: row.payrollRecordId, impactAmount, notes });
    const requester = await prisma.user.findUnique({ where: { id: row.requestedById }, select: { id: true } });
    if (requester) await notify(requester.id, `Payroll adjustment ${nextStatus.toLowerCase()}`, `Your payroll adjustment #${id} was ${nextStatus.toLowerCase()}.${notes ? ` Reviewer note: ${notes}` : ""}`, "PAYROLL");
    await refreshPayrollPaymentStatus(row.payrollRecord.periodId);
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not review payroll adjustment"); }
});

app.post("/api/payroll-adjustments/:id/resubmit", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try {
    const id = num(req.params.id), row = await prisma.payrollAdjustment.findUnique({ where: { id } });
    if (!row || row.status !== "RETURNED" || row.requestedById !== req.user.id) return fail(res, 409, "Only the original requester can resubmit a returned adjustment");
    const reason = String(req.body.reason || row.reason).trim(), amount = Number(req.body.amount ?? row.amount);
    if (reason.length < 8 || !Number.isFinite(amount) || amount <= 0) return fail(res, 400, "Provide a valid positive amount and reason");
    if (row.type === "REVERSAL" && Math.abs(amount - Number(row.amount)) > 0.001) return fail(res, 400, "A reversal amount cannot be changed");
    const updated = await prisma.$transaction(async (tx) => {
      if (row.type === "RECOVERY") {
        const payments = await tx.paymentRecord.findMany({ where: { payrollRecordId: row.payrollRecordId, status: PaymentStatus.RECONCILED }, select: { amount: true } });
        const paidAmount = payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
        const otherRecoveries = await tx.payrollAdjustment.findMany({ where: { payrollRecordId: row.payrollRecordId, type: "RECOVERY", status: { in: ["PENDING", "RETURNED", "APPROVED"] }, id: { not: row.id } }, select: { amount: true } });
        const reservedAmount = otherRecoveries.reduce((sum, recovery) => sum + Number(recovery.amount), 0);
        if (reservedAmount + amount > paidAmount + 0.005) throw new Error("Recovery requests cannot exceed the reconciled amount paid, including other pending or approved recoveries");
      }
      return tx.payrollAdjustment.update({ where: { id }, data: { amount, reason, status: "PENDING", reviewedById: null, reviewNotes: null, approvedAt: null, impactAmount: 0, events: { create: { actorId: req.user.id, action: "RESUBMITTED", fromStatus: "RETURNED", toStatus: "PENDING", notes: reason, snapshot: { amount } } } } });
    }, { isolationLevel: "Serializable" });
    await audit(req, "PAYROLL_ADJUSTMENT_RESUBMITTED", "PAYROLL_ADJUSTMENT", id, { amount });
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not resubmit adjustment"); }
});

/* =========================================================
   EMPLOYEE DEDUCTION CATALOGUE AND ASSIGNMENTS
========================================================= */
app.get("/api/deductions/rules", auth, anyPermission("PAYROLL_CONFIG_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"), async (_req, res) => {
  try { res.json(await prisma.employeeDeductionRule.findMany({ include: { assignments: { include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } } } }, payrollLines: false }, orderBy: [{ createdAt: "desc" }] })); }
  catch (e) { fail(res, 500, e.message || "Could not load deduction rules"); }
});
app.post("/api/deductions/rules", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try {
    const code = String(req.body.code || "").trim().toUpperCase(), name = String(req.body.name || "").trim();
    const calculationType = String(req.body.calculationType || "FIXED").toUpperCase(), baseType = String(req.body.baseType || "BASIC").toUpperCase(), frequency = String(req.body.frequency || "RECURRING").toUpperCase();
    const amount = Number(req.body.amount || 0), rate = req.body.rate == null || req.body.rate === "" ? null : Number(req.body.rate);
    const from = new Date(req.body.effectiveFrom || new Date()); const to = req.body.effectiveTo ? new Date(req.body.effectiveTo) : null;
    if (!/^[A-Z0-9_-]{2,30}$/.test(code) || name.length < 2 || !["FIXED", "PERCENTAGE"].includes(calculationType) || !["BASIC", "GROSS"].includes(baseType) || !["RECURRING", "ONE_TIME"].includes(frequency) || (calculationType === "FIXED" && (!Number.isFinite(amount) || amount <= 0)) || (calculationType === "PERCENTAGE" && (!Number.isFinite(rate) || rate <= 0 || rate > 100)) || Number.isNaN(from.getTime()) || (to && (Number.isNaN(to.getTime()) || to < from))) return fail(res, 400, "Enter valid deduction rule details and effective dates");
    const row = await prisma.employeeDeductionRule.create({ data: { code, name, description: String(req.body.description || "").trim() || null, calculationType, amount: calculationType === "FIXED" ? amount : 0, rate: calculationType === "PERCENTAGE" ? rate : null, baseType, frequency, effectiveFrom: from, effectiveTo: to, createdById: req.user.id, lastEditedById: req.user.id } });
    await audit(req, "EMPLOYEE_DEDUCTION_RULE_CREATED", "EMPLOYEE_DEDUCTION_RULE", row.id, { code, calculationType });
    res.status(201).json(row);
  } catch (e) { fail(res, 400, e.message || "Could not create deduction rule"); }
});
app.patch("/api/deductions/rules/:id", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try {
    const id = num(req.params.id), old = await prisma.employeeDeductionRule.findUnique({ where: { id } });
    if (!old || !["DRAFT", "RETURNED"].includes(old.reviewStatus) || old.isActive) return fail(res, 409, "Only draft or returned, inactive deduction rules can be edited");
    if (old.createdById !== req.user.id && old.lastEditedById !== req.user.id && req.user.role !== Role.ADMIN) return fail(res, 403, "Only the original maker may edit this rule");
    const data = { lastEditedById: req.user.id, reviewStatus: "DRAFT", submittedAt: null, reviewedById: null, reviewedAt: null, returnNotes: null };
    for (const key of ["name", "description", "calculationType", "baseType", "frequency"]) if (req.body[key] !== undefined) data[key] = req.body[key];
    if (req.body.amount !== undefined) data.amount = Number(req.body.amount);
    if (req.body.rate !== undefined) data.rate = req.body.rate == null ? null : Number(req.body.rate);
    if (req.body.effectiveFrom !== undefined) data.effectiveFrom = new Date(req.body.effectiveFrom);
    if (req.body.effectiveTo !== undefined) data.effectiveTo = req.body.effectiveTo ? new Date(req.body.effectiveTo) : null;
    if (!["FIXED", "PERCENTAGE"].includes(data.calculationType || old.calculationType) || !["BASIC", "GROSS"].includes(data.baseType || old.baseType) || !["RECURRING", "ONE_TIME"].includes(data.frequency || old.frequency)) return fail(res, 400, "Invalid calculation type, base or frequency");
    const finalType = data.calculationType || old.calculationType, finalAmount = data.amount ?? Number(old.amount), finalRate = data.rate === undefined ? (old.rate == null ? null : Number(old.rate)) : data.rate;
    if ((finalType === "FIXED" && (!Number.isFinite(finalAmount) || finalAmount <= 0 || finalRate != null)) || (finalType === "PERCENTAGE" && (!Number.isFinite(finalRate) || finalRate <= 0 || finalRate > 100))) return fail(res, 400, "Enter a valid fixed amount or percentage rate");
    const finalFrom = data.effectiveFrom || old.effectiveFrom, finalTo = data.effectiveTo === undefined ? old.effectiveTo : data.effectiveTo;
    if (finalTo && finalTo < finalFrom) return fail(res, 400, "Effective end date cannot be before start date");
    const row = await prisma.employeeDeductionRule.update({ where: { id }, data });
    await audit(req, "EMPLOYEE_DEDUCTION_RULE_EDITED", "EMPLOYEE_DEDUCTION_RULE", id, { changedFields: Object.keys(data) });
    res.json(row);
  } catch (e) { fail(res, 400, e.message || "Could not edit deduction rule"); }
});
app.post("/api/deductions/rules/:id/submit", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try { const id = num(req.params.id), row = await prisma.employeeDeductionRule.findUnique({ where: { id } }); if (!row || !["DRAFT", "RETURNED"].includes(row.reviewStatus) || (row.createdById !== req.user.id && row.lastEditedById !== req.user.id)) return fail(res, 409, "Only the maker can submit a draft or returned rule"); const updated = await prisma.employeeDeductionRule.update({ where: { id }, data: { reviewStatus: "PENDING_REVIEW", submittedAt: new Date(), isActive: false, returnNotes: null } }); await audit(req, "EMPLOYEE_DEDUCTION_RULE_SUBMITTED", "EMPLOYEE_DEDUCTION_RULE", id, {}); res.json(updated); }
  catch (e) { fail(res, 400, e.message || "Could not submit deduction rule"); }
});
app.post("/api/deductions/rules/:id/review", auth, permission("PAYROLL_APPROVE"), async (req, res) => {
  try { const id = num(req.params.id), decision = String(req.body.decision || "").toUpperCase(), notes = String(req.body.notes || "").trim(), row = await prisma.employeeDeductionRule.findUnique({ where: { id } }); if (!row || row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted deduction rules can be reviewed"); if (row.createdById === req.user.id || row.lastEditedById === req.user.id) return fail(res, 403, "The maker or last editor cannot review their own deduction rule"); if (!["APPROVE", "RETURN", "REJECT"].includes(decision) || (decision !== "APPROVE" && notes.length < 8)) return fail(res, 400, "Choose a decision and provide meaningful notes for return or rejection"); const status = decision === "APPROVE" ? "APPROVED" : decision === "RETURN" ? "RETURNED" : "REJECTED"; const updated = await prisma.employeeDeductionRule.update({ where: { id }, data: { reviewStatus: status, isActive: decision === "APPROVE", reviewedById: req.user.id, reviewedAt: new Date(), returnNotes: decision === "RETURN" ? notes : null } }); await audit(req, `EMPLOYEE_DEDUCTION_RULE_${decision}`, "EMPLOYEE_DEDUCTION_RULE", id, { notes }); await notify(row.createdById, `Deduction rule ${status.toLowerCase()}`, `${row.code} · ${row.name} was ${status.toLowerCase()}.${notes ? ` Reviewer note: ${notes}` : ""}`, "PAYROLL"); res.json(updated); }
  catch (e) { fail(res, 400, e.message || "Could not review deduction rule"); }
});
app.get("/api/deductions/assignments", auth, anyPermission("PAYROLL_CONFIG_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"), async (req, res) => {
  try { const where = req.user.role === Role.EMPLOYEE ? { employeeId: req.user.employeeId || -1 } : {}; res.json(await prisma.employeeDeductionAssignment.findMany({ where, include: { rule: true, employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } } }, orderBy: { createdAt: "desc" } })); }
  catch (e) { fail(res, 500, e.message || "Could not load employee deductions"); }
});
app.post("/api/deductions/assignments", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try { const employeeId = num(req.body.employeeId), ruleId = num(req.body.ruleId), reason = String(req.body.reason || "").trim(), effectiveFrom = new Date(req.body.effectiveFrom || new Date()), effectiveTo = req.body.effectiveTo ? new Date(req.body.effectiveTo) : null; const authorizationBasis = String(req.body.authorizationBasis || "").toUpperCase(), authorizationReference = String(req.body.authorizationReference || "").trim(), authorizedAt = new Date(req.body.authorizedAt || ""), supportingDocumentRef = String(req.body.supportingDocumentRef || "").trim() || null, recoveryBalance = req.body.recoveryBalance == null || req.body.recoveryBalance === "" ? null : Number(req.body.recoveryBalance); const [employee, rule] = await Promise.all([prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true } }), prisma.employeeDeductionRule.findUnique({ where: { id: ruleId } })]); if (!employee || !rule || rule.reviewStatus !== "APPROVED" || !rule.isActive || reason.length < 8 || Number.isNaN(effectiveFrom.getTime()) || (effectiveTo && (Number.isNaN(effectiveTo.getTime()) || effectiveTo < effectiveFrom))) return fail(res, 400, "Choose an active approved rule, employee, effective dates and reason");
    if (!["EMPLOYEE_CONSENT", "LEGAL_ORDER", "OTHER_LAWFUL_BASIS"].includes(authorizationBasis) || authorizationReference.length < 5 || Number.isNaN(authorizedAt.getTime())) return fail(res, 400, "Provide a valid employee consent, legal order or other lawful basis, with its reference and authorization date. Loan and salary-advance recovery are not supported in this module.");
    if (recoveryBalance !== null) return fail(res, 400, "Recovery-balance tracking is not available until a dedicated recovery-management workflow is implemented.");
    if (recoveryBalance !== null && (!Number.isFinite(recoveryBalance) || recoveryBalance <= 0 || rule.frequency !== "RECURRING")) return fail(res, 400, "A recovery balance must be positive and use a recurring deduction rule.");
    const amountOverride = req.body.amountOverride == null || req.body.amountOverride === "" ? null : Number(req.body.amountOverride);
    const rateOverride = req.body.rateOverride == null || req.body.rateOverride === "" ? null : Number(req.body.rateOverride);
    if ((amountOverride !== null && (!Number.isFinite(amountOverride) || amountOverride <= 0 || rule.calculationType !== "FIXED")) || (rateOverride !== null && (!Number.isFinite(rateOverride) || rateOverride <= 0 || rateOverride > 100 || rule.calculationType !== "PERCENTAGE"))) return fail(res, 400, "Provide a valid override matching the rule calculation type");
    const row = await prisma.employeeDeductionAssignment.create({ data: { employeeId, ruleId, amountOverride, rateOverride, effectiveFrom, effectiveTo, reason, authorizationBasis, authorizationReference, authorizedAt, supportingDocumentRef, recoveryBalance, createdById: req.user.id, lastEditedById: req.user.id } }); await audit(req, "EMPLOYEE_DEDUCTION_ASSIGNMENT_CREATED", "EMPLOYEE_DEDUCTION_ASSIGNMENT", row.id, { employeeId, ruleId }); res.status(201).json(row); }
  catch (e) { fail(res, 400, e.message || "Could not create employee deduction assignment"); }
});
app.patch("/api/deductions/assignments/:id", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try {
    const id = num(req.params.id), old = await prisma.employeeDeductionAssignment.findUnique({ where: { id }, include: { rule: true } });
    if (!old || !["DRAFT", "RETURNED"].includes(old.reviewStatus)) return fail(res, 409, "Only draft or returned assignments can be edited");
    if (old.createdById !== req.user.id && old.lastEditedById !== req.user.id && req.user.role !== Role.ADMIN) return fail(res, 403, "Only the original maker may edit this assignment");
    const data = { lastEditedById: req.user.id, reviewStatus: "DRAFT", status: "PENDING_REVIEW", submittedAt: null, reviewedById: null, reviewedAt: null, returnNotes: null };
    if (req.body.reason !== undefined) data.reason = String(req.body.reason).trim();
    if (req.body.authorizationBasis !== undefined) data.authorizationBasis = String(req.body.authorizationBasis).toUpperCase();
    if (req.body.authorizationReference !== undefined) data.authorizationReference = String(req.body.authorizationReference).trim();
    if (req.body.authorizedAt !== undefined) data.authorizedAt = new Date(req.body.authorizedAt);
    if (req.body.supportingDocumentRef !== undefined) data.supportingDocumentRef = String(req.body.supportingDocumentRef || "").trim() || null;
    if (req.body.recoveryBalance !== undefined) return fail(res, 400, "Recovery-balance tracking is not available until a dedicated recovery-management workflow is implemented.");
    if (req.body.amountOverride !== undefined) data.amountOverride = req.body.amountOverride === null || req.body.amountOverride === "" ? null : Number(req.body.amountOverride);
    if (req.body.rateOverride !== undefined) data.rateOverride = req.body.rateOverride === null || req.body.rateOverride === "" ? null : Number(req.body.rateOverride);
    if (req.body.effectiveFrom !== undefined) data.effectiveFrom = new Date(req.body.effectiveFrom);
    if (req.body.effectiveTo !== undefined) data.effectiveTo = req.body.effectiveTo ? new Date(req.body.effectiveTo) : null;
    if (data.amountOverride !== undefined && data.amountOverride !== null && (!Number.isFinite(data.amountOverride) || data.amountOverride <= 0)) return fail(res, 400, "Amount override must be positive");
    if (data.rateOverride !== undefined && data.rateOverride !== null && (!Number.isFinite(data.rateOverride) || data.rateOverride <= 0 || data.rateOverride > 100)) return fail(res, 400, "Rate override must be between 0 and 100");
    const finalAmountOverride = data.amountOverride === undefined ? old.amountOverride : data.amountOverride;
    const finalRateOverride = data.rateOverride === undefined ? old.rateOverride : data.rateOverride;
    if ((finalAmountOverride != null && old.rule.calculationType !== "FIXED") || (finalRateOverride != null && old.rule.calculationType !== "PERCENTAGE")) return fail(res, 400, "Override must match the assigned rule calculation type");
    const finalFrom = data.effectiveFrom || old.effectiveFrom, finalTo = data.effectiveTo === undefined ? old.effectiveTo : data.effectiveTo;
    if (Number.isNaN(new Date(finalFrom).getTime()) || (finalTo && (Number.isNaN(new Date(finalTo).getTime()) || finalTo < finalFrom))) return fail(res, 400, "Enter a valid effective date range");
    if (data.reason !== undefined && data.reason.length < 8) return fail(res, 400, "Provide a reason of at least 8 characters");
    const finalBasis = data.authorizationBasis || old.authorizationBasis, finalReference = data.authorizationReference ?? old.authorizationReference, finalAuthorizedAt = data.authorizedAt || old.authorizedAt, finalBalance = data.recoveryBalance === undefined ? old.recoveryBalance : data.recoveryBalance;
    if (!["EMPLOYEE_CONSENT", "LEGAL_ORDER", "OTHER_LAWFUL_BASIS"].includes(finalBasis) || !finalReference || finalReference.length < 5 || !finalAuthorizedAt || Number.isNaN(new Date(finalAuthorizedAt).getTime())) return fail(res, 400, "Provide a valid employee consent, legal order or other lawful basis, with its reference and authorization date. Loan and salary-advance recovery are not supported in this module.");
    if (finalBalance != null) return fail(res, 400, "Recovery-balance tracking is not available until a dedicated recovery-management workflow is implemented.");
    const updated = await prisma.employeeDeductionAssignment.update({ where: { id }, data });
    await audit(req, "EMPLOYEE_DEDUCTION_ASSIGNMENT_EDITED", "EMPLOYEE_DEDUCTION_ASSIGNMENT", id, { changedFields: Object.keys(data) });
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not edit employee deduction assignment"); }
});
app.post("/api/deductions/assignments/:id/submit", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try { const id = num(req.params.id), row = await prisma.employeeDeductionAssignment.findUnique({ where: { id } }); if (!row || !["DRAFT", "RETURNED"].includes(row.reviewStatus) || (row.createdById !== req.user.id && row.lastEditedById !== req.user.id)) return fail(res, 409, "Only the maker can submit a draft or returned assignment"); const updated = await prisma.employeeDeductionAssignment.update({ where: { id }, data: { reviewStatus: "PENDING_REVIEW", status: "PENDING_REVIEW", submittedAt: new Date(), returnNotes: null } }); await audit(req, "EMPLOYEE_DEDUCTION_ASSIGNMENT_SUBMITTED", "EMPLOYEE_DEDUCTION_ASSIGNMENT", id, {}); res.json(updated); }
  catch (e) { fail(res, 400, e.message || "Could not submit assignment"); }
});
app.post("/api/deductions/assignments/:id/resubmit", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try { const id = num(req.params.id), row = await prisma.employeeDeductionAssignment.findUnique({ where: { id } }); if (!row || row.reviewStatus !== "RETURNED" || (row.createdById !== req.user.id && row.lastEditedById !== req.user.id)) return fail(res, 409, "Only the original maker can resubmit a returned assignment"); const updated = await prisma.employeeDeductionAssignment.update({ where: { id }, data: { reviewStatus: "PENDING_REVIEW", status: "PENDING_REVIEW", submittedAt: new Date(), reviewedById: null, reviewedAt: null, returnNotes: null } }); await audit(req, "EMPLOYEE_DEDUCTION_ASSIGNMENT_RESUBMITTED", "EMPLOYEE_DEDUCTION_ASSIGNMENT", id, {}); res.json(updated); }
  catch (e) { fail(res, 400, e.message || "Could not resubmit assignment"); }
});
app.post("/api/deductions/assignments/:id/review", auth, permission("PAYROLL_APPROVE"), async (req, res) => {
  try { const id = num(req.params.id), decision = String(req.body.decision || "").toUpperCase(), notes = String(req.body.notes || "").trim(), row = await prisma.employeeDeductionAssignment.findUnique({ where: { id }, include: { rule: true } }); if (!row || row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted assignments can be reviewed"); if (row.createdById === req.user.id || row.lastEditedById === req.user.id) return fail(res, 403, "The maker or last editor cannot review their own assignment"); if (decision === "APPROVE" && (!row.rule?.isActive || row.rule?.reviewStatus !== "APPROVED")) return fail(res, 409, "The deduction rule must still be active and approved"); if (!["APPROVE", "RETURN", "REJECT"].includes(decision) || (decision !== "APPROVE" && notes.length < 8)) return fail(res, 400, "Choose a decision and provide meaningful notes for return or rejection"); const status = decision === "APPROVE" ? "APPROVED" : decision === "RETURN" ? "RETURNED" : "REJECTED"; const updated = await prisma.employeeDeductionAssignment.update({ where: { id }, data: { reviewStatus: status, status: decision === "APPROVE" ? "ACTIVE" : status, reviewedById: req.user.id, reviewedAt: new Date(), returnNotes: decision === "RETURN" ? notes : null } }); await audit(req, `EMPLOYEE_DEDUCTION_ASSIGNMENT_${decision}`, "EMPLOYEE_DEDUCTION_ASSIGNMENT", id, { notes }); await notify(row.createdById, `Employee deduction assignment ${status.toLowerCase()}`, `Assignment #${id} was ${status.toLowerCase()}.${notes ? ` Reviewer note: ${notes}` : ""}`, "PAYROLL"); res.json(updated); }
  catch (e) { fail(res, 400, e.message || "Could not review assignment"); }
});

/* =========================================================
   PAYROLL
========================================================= */

app.get("/api/payroll", auth, anyPermission("PAYROLL_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE", "PAYROLL_PAY", "PAYROLL_LOCK", "PAYSLIP_VIEW"), async (req, res) => {
  try {
    // Operational permissions never widen an employee's payroll data scope.
    // Only the designated workforce-management roles can see organization-wide records.
    const where = buildPayrollRecordWhere({ role: req.user.role, employeeId: req.user.employeeId });

    const include = {
      records: {
        where,
        include: {
          employee: true,
          payslip: true,
          period: true,
          payments: { select: { amount: true, status: true } },
          adjustments: { where: { status: "APPROVED" }, select: { amount: true, impactAmount: true, type: true, status: true } },
          deductionLines: true,
        },
        orderBy: { employeeId: "asc" },
        take: 1000,
      },
    };
    if (req.user.role !== Role.EMPLOYEE) {
      include._count = { select: { records: true } };
    }

    res.json(
      await prisma.payrollPeriod.findMany({
        orderBy: [{ year: "desc" }, { month: "desc" }],
        include,
      }),
    );
  } catch (e) {
    console.error(e);
    fail(res, 500, "Could not load payroll");
  }
});

// Emergency authority is explicit, scoped to one action and payroll period,
// and approved by HR. It is unavailable while an active Payroll Manager exists.
async function activePayrollManagerExists() {
  return (await prisma.user.count({ where: { role: Role.PAYROLL_MANAGER, isActive: true } })) > 0;
}

async function consumePayrollException(req, action, year, month) {
  if (req.user.role === Role.PAYROLL_MANAGER) return { ok: true, exceptionId: null };
  if (req.user.role !== Role.ADMIN) return { ok: false, message: "Only the Payroll Manager may perform this action unless HR has approved a specific Admin exception." };
  if (await activePayrollManagerExists()) return { ok: false, message: "An active Payroll Manager account exists. Admin emergency authority is available only when no active Payroll Manager account exists." };
  const candidates = await prisma.payrollExceptionAuthorization.findMany({ where: { action, year, month, status: "APPROVED", requestedById: req.user.id }, orderBy: { approvedAt: "asc" }, take: 10 });
  for (const candidate of candidates) {
    const consumed = await prisma.payrollExceptionAuthorization.updateMany({ where: { id: candidate.id, status: "APPROVED", consumedAt: null }, data: { status: "CONSUMED", consumedAt: new Date() } });
    if (consumed.count === 1) {
      await audit(req, "PAYROLL_EXCEPTION_AUTHORIZATION_CONSUMED", "PAYROLL_EXCEPTION", candidate.id, { action, year, month, approvedById: candidate.approvedById });
      return { ok: true, exceptionId: candidate.id, approvedById: candidate.approvedById };
    }
  }
  return { ok: false, message: "No unused HR-approved emergency authorization exists for this action and payroll period. Request HR approval first." };
}

app.get("/api/payroll/exception-authorizations", auth, allow(Role.ADMIN, Role.HR), async (req, res) => {
  const rows = await prisma.payrollExceptionAuthorization.findMany({ where: req.user.role === Role.HR ? { status: "PENDING" } : { requestedById: req.user.id }, include: { requestedBy: { select: { email: true, role: true } }, approvedBy: { select: { email: true, role: true } } }, orderBy: { requestedAt: "desc" }, take: 100 });
  res.json(rows);
});

app.post("/api/payroll/exception-authorizations", auth, allow(Role.ADMIN), async (req, res) => {
  try {
    if (await activePayrollManagerExists()) return fail(res, 409, "An active Payroll Manager account exists; Admin emergency authorization is not available.");
    const action = String(req.body.action || "").toUpperCase();
    const year = num(req.body.year), month = num(req.body.month);
    const reason = String(req.body.reason || "").trim();
    if (!["PROCESS_PAYROLL", "INITIATE_PAYMENT"].includes(action)) return fail(res, 400, "Choose a supported emergency action.");
    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) return fail(res, 400, "A valid payroll year and month are required.");
    if (reason.length < 15) return fail(res, 400, "Explain why the Payroll Manager is unavailable (at least 15 characters).");
    const existingRequest = await prisma.payrollExceptionAuthorization.findFirst({ where: { action, year, month, requestedById: req.user.id, status: { in: ["PENDING", "APPROVED"] } }, select: { id: true, status: true } });
    if (existingRequest) return fail(res, 409, `An emergency authorization for this action and period is already ${existingRequest.status.toLowerCase()}.`);
    const row = await prisma.payrollExceptionAuthorization.create({ data: { action, year, month, reason, requestedById: req.user.id } });
    const hrs = await prisma.user.findMany({ where: { role: Role.HR, isActive: true }, select: { id: true } });
    await Promise.all(hrs.map((u) => notify(u.id, "Emergency payroll authorization requested", `Admin requests ${action.replaceAll("_", " ")} for ${year}-${String(month).padStart(2, "0")}. HR review is required.`, "PAYROLL")));
    await audit(req, "PAYROLL_EXCEPTION_AUTHORIZATION_REQUESTED", "PAYROLL_EXCEPTION", row.id, { action, year, month, reason });
    res.status(201).json(row);
  } catch (e) { console.error(e); fail(res, 400, "Could not request emergency authorization."); }
});

app.post("/api/payroll/exception-authorizations/:id/approve", auth, allow(Role.HR), async (req, res) => {
  try {
    if (await activePayrollManagerExists()) return fail(res, 409, "An active Payroll Manager account now exists; this emergency request cannot be approved.");
    const row = await prisma.payrollExceptionAuthorization.findUnique({ where: { id: num(req.params.id) } });
    if (!row || row.status !== "PENDING") return fail(res, 409, "This authorization is no longer pending.");
    const approved = await prisma.payrollExceptionAuthorization.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: "APPROVED", approvedById: req.user.id, approvedAt: new Date() } });
    if (!approved.count) return fail(res, 409, "Another reviewer has already handled this request.");
    await audit(req, "PAYROLL_EXCEPTION_AUTHORIZATION_APPROVED", "PAYROLL_EXCEPTION", row.id, { action: row.action, year: row.year, month: row.month, requestedById: row.requestedById });
    await notify(row.requestedById, "Emergency payroll authorization approved", `HR approved your one-time ${row.action.replaceAll("_", " ")} authorization for ${row.year}-${String(row.month).padStart(2, "0")}.`, "PAYROLL").catch(() => {});
    res.json(await prisma.payrollExceptionAuthorization.findUnique({ where: { id: row.id }, include: { requestedBy: { select: { email: true } }, approvedBy: { select: { email: true } } } }));
  } catch (e) { console.error(e); fail(res, 400, "Could not approve emergency authorization."); }
});

app.post("/api/payroll/exception-authorizations/:id/reject", auth, allow(Role.HR), async (req, res) => {
  const reason = String(req.body.reason || "").trim();
  if (reason.length < 8) return fail(res, 400, "A rejection reason of at least 8 characters is required.");
  const row = await prisma.payrollExceptionAuthorization.findUnique({ where: { id: num(req.params.id) } });
  if (!row || row.status !== "PENDING") return fail(res, 409, "This authorization is no longer pending.");
  const changed = await prisma.payrollExceptionAuthorization.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: "REJECTED", approvedById: req.user.id, approvedAt: new Date(), reason: `${row.reason}\nHR rejection: ${reason}` } });
  if (!changed.count) return fail(res, 409, "Another reviewer has already handled this request.");
  await audit(req, "PAYROLL_EXCEPTION_AUTHORIZATION_REJECTED", "PAYROLL_EXCEPTION", row.id, { reason });
  await notify(row.requestedById, "Emergency payroll authorization rejected", `HR rejected your ${row.action.replaceAll("_", " ")} request for ${row.year}-${String(row.month).padStart(2, "0")}. Reason: ${reason}`, "PAYROLL").catch(() => {});
  res.json({ success: true });
});

app.get("/api/payroll/preflight", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role)) return fail(res, 403, "Only Payroll Manager or HR-authorized Admin can process payroll.");
  if (req.user.role === Role.ADMIN && await activePayrollManagerExists()) return fail(res, 403, "Payroll processing is reserved for the active Payroll Manager.");
  try {
    const year = num(req.query.year), month = num(req.query.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) return fail(res, 400, "Enter a valid calendar year and month.");
    res.json(await getPayrollPreflight(year, month));
  } catch (error) {
    console.error("Payroll preflight failed:", error);
    fail(res, 500, "Could not complete the payroll configuration preflight. No payroll run was created.");
  }
});

const processPayrollHandler = async (req, res) => {
    let processingPeriodId = null;
    let processingToken = null;
    try {
      const year = num(req.body.year);
      const month = num(req.body.month);

      if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role)) return fail(res, 403, "Only Payroll Manager or HR-authorized Admin may process payroll.");
      if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
        return fail(res, 400, "Enter a valid calendar year (2000–2100) and month (1–12).");
      }
      const preflight = await getPayrollPreflight(year, month);
      if (!preflight.ready) return res.status(400).json({ message: "Please configure and independently verify all applicable payroll settings before processing this period.", errors: preflight.errors, preflight: preflight.summary });
      const eligibleIds = preflight.summary.eligibleEmployeeIds || [];
      const selection = validatePayrollEmployeeSelection(req.body.employeeIds ?? eligibleIds, eligibleIds);
      if (!selection.valid) return fail(res, 409, selection.reason);
      const requestedIds = selection.employeeIds;
      const existing = await prisma.payrollPeriod.findUnique({
        where: {
          year_month: {
            year,
            month,
          },
        },
      });

      // A payroll period is a unique processing unit. Do not silently run it twice;
      // corrections must use the explicit controlled recalculation/adjustment workflow.
      if (existing?.status === PayrollStatus.PROCESSING) return fail(res, 409, "Payroll for this year and month is already processing. Refresh the payroll list before trying again.");
      if (existing?.status === PayrollStatus.FAILED) {
        const [recordCount, payment] = await Promise.all([prisma.payrollRecord.count({ where: { periodId: existing.id } }), prisma.paymentRecord.findFirst({ where: { payrollRecord: { periodId: existing.id } }, select: { id: true } })]);
        if (recordCount || payment) return fail(res, 409, "This failed payroll contains financial records or payment history and cannot be retried automatically. Use the adjustment/reversal workflow.");
      }
      // Payroll records with payment history are immutable through recalculation.
      // Failed/reversed payments are still financial history and must not be erased.
      if (existing) {
        const existingPayment = await prisma.paymentRecord.findFirst({
          where: { payrollRecord: { periodId: existing.id } },
          select: { id: true, status: true },
        });
        const blockReason = existing.status === PayrollStatus.FAILED ? null : getPayrollRecalculationBlock({
          periodStatus: existing.status,
          payment: existingPayment,
        });
        if (blockReason) return fail(res, 409, `${blockReason} Create an adjustment or reversal instead.`);
      }

      // Consume the one-time HR approval only after validation and all preflight/history checks pass.
      const exception = await consumePayrollException(req, "PROCESS_PAYROLL", year, month);
      if (!exception.ok) return fail(res, 403, exception.message);

      // Claim the period atomically. A read-then-upsert allowed two simultaneous
      // requests to overwrite each other's processing token.
      processingToken = crypto.randomUUID();
      const claimData = {
        status: PayrollStatus.PROCESSING,
        hrApprovedById: null,
        hrApprovedAt: null,
        hrReviewNote: null,
        adminApprovedById: null,
        adminApprovedAt: null,
        paidAt: null,
        lockedAt: null,
        failureReason: null,
        processingStartedAt: new Date(),
        processingToken,
      };
      let period;
      if (existing) {
        const claimed = await prisma.payrollPeriod.updateMany({
          where: { id: existing.id, status: existing.status, processingToken: existing.processingToken },
          data: claimData,
        });
        if (claimed.count !== 1) return fail(res, 409, "Another user or process has already changed this payroll run. Refresh the payroll list before trying again.");
        period = await prisma.payrollPeriod.findUnique({ where: { id: existing.id } });
      } else {
        try {
          period = await prisma.payrollPeriod.create({ data: { year, month, ...claimData } });
        } catch (claimError) {
          if (claimError?.code === "P2002") return fail(res, 409, "Payroll for this period was created by another request. Refresh the payroll list before trying again.");
          throw claimError;
        }
      }
      processingPeriodId = period.id;

      const companyProfile = await prisma.companyProfile.findUnique({ where: { id: 1 } });
      const fiscalStartMonth = Number(companyProfile?.taxYearStartMonth || 7);
      const payrollPolicy = { salaryBasis: companyProfile?.salaryBasis || "MONTHLY", enableOvertime: companyProfile?.enableOvertime !== false, enableIncomeTax: companyProfile?.enableIncomeTax !== false, enableSSF: companyProfile?.enableSSF !== false, enableEPF: companyProfile?.enableEPF !== false, enableOtherDeductions: companyProfile?.enableOtherDeductions !== false, enableOtherEmployerContributions: companyProfile?.enableOtherEmployerContributions !== false };
      const otherEmployerRules = payrollPolicy.enableOtherEmployerContributions ? await prisma.otherEmployerContributionRule.findMany({ where: { isActive: true, isVerified: true, effectiveFrom: { lte: new Date(year, month - 1, 1) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(year, month, 0) } }] }, orderBy: { effectiveFrom: "desc" } }) : [];
      const fiscalStartYear = month >= fiscalStartMonth ? year : year - 1;
      const currentPeriodKey = year * 12 + month;
      const fiscalStartKey = fiscalStartYear * 12 + fiscalStartMonth;
      const fiscalMonthIndex = ((month - fiscalStartMonth + 12) % 12) + 1;
      const remainingTaxMonths = 13 - fiscalMonthIndex;
      const fiscalYearLabel = getFiscalYearLabel(fiscalStartYear, companyProfile?.currency || "NPR");

      const taxBrackets = await prisma.taxBracket.findMany({
        where: {
          isActive: true,
          isVerified: true,
          fiscalYear: fiscalYearLabel,
          effectiveFrom: { lte: new Date(year, month - 1, 1) },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(year, month, 0) } }],
        },
        orderBy: {
          effectiveFrom: "desc",
        },
      });

      const latestByLower = new Map();

      for (const b of taxBrackets) {
        const key = `${String(b.taxCategory || "GENERAL").toUpperCase()}:${String(b.lowerBound)}`;

        if (!latestByLower.has(key)) {
          latestByLower.set(key, b);
        }
      }

      const brackets = [...latestByLower.values()];
      if (payrollPolicy.enableIncomeTax && !brackets.length) throw new Error("Payroll cannot be processed: no active, verified tax brackets are effective for this payroll period. Ask Admin to verify the official fiscal-year tax configuration first.");

      const start = new Date(year, month - 1, 1);

      const end = new Date(year, month, 1);

      const [holidays, employees, workSchedules] = await Promise.all([
        prisma.holiday.findMany({
          where: {
            isActive: true,
            holidayDate: { lt: end },
            OR: [{ endDate: null, holidayDate: { gte: start } }, { endDate: { gte: start } }],
          },
          select: { holidayDate: true, endDate: true, branchId: true },
        }),

        prisma.employee.findMany({
          where: {
            status: "ACTIVE",
            id: { in: requestedIds },
            OR: [{ user: { is: null } }, { user: { is: { isActive: true } } }],
          },
          select: {
            id: true,
            employeeCode: true,
            firstName: true,
            lastName: true,
            gender: true,
            maritalStatus: true,
            branchId: true,
            salary: true,
            deductionAssignments: {
              where: { status: "ACTIVE", reviewStatus: "APPROVED", effectiveFrom: { lte: new Date(year, month, 0, 23, 59, 59, 999) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(year, month - 1, 1) } }] },
              include: { rule: true },
            },
            leaves: {
              where: {
                status: LeaveStatus.APPROVED,
                startDate: {
                  lt: end,
                },
                endDate: {
                  gte: start,
                },
              },
              include: {
                leaveType: true,
              },
            },
            overtimeRequests: {
              where: {
                overtimeDate: {
                  gte: start,
                  lt: end,
                },
                status: OvertimeStatus.APPROVED,
              },
              select: {
                durationHours: true,
                overtimeDate: true,
              },
            },
          },
        }),
        prisma.workSchedule.findMany({ where: { isActive: true, effectiveFrom: { lt: new Date(year, month, 1) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(year, month - 1, 1) } }] }, orderBy: { effectiveFrom: "desc" } }),
      ]);

      const countWorkingDaysBetween = (employee, rangeStart, rangeEndExclusive) => {
        const from = new Date(Math.max(dateOnly(rangeStart).getTime(), start.getTime()));
        const to = new Date(Math.min(dateOnly(rangeEndExclusive).getTime(), end.getTime()));
        if (to <= from) return 0;
        const applicableHolidays = holidaysForBranch(holidays, employee.branchId);
        const holidaySet = expandHolidayDates(applicableHolidays, start, end);
        let count = 0;
        for (let d = new Date(from); d < to; d.setDate(d.getDate() + 1)) {
          const dayKey = dateOnly(d).getTime();
          if (holidaySet.has(dayKey)) continue;
          const applies = (schedule) => dateOnly(schedule.effectiveFrom).getTime() <= dayKey && (!schedule.effectiveTo || dateOnly(schedule.effectiveTo).getTime() >= dayKey);
          const schedule = workSchedules.find((row) => row.branchId === employee.branchId && row.branchId !== null && applies(row)) || workSchedules.find((row) => row.branchId === null && applies(row)) || null;
          const weekdays = new Set(schedule?.workingWeekdays || [1, 2, 3, 4, 5]);
          if (weekdays.has(d.getDay())) count++;
        }
        return count;
      };
      const countWorkingDays = (employee) => countWorkingDaysBetween(employee, start, end);
      const countUnpaidLeaveDays = (employee) => employee.leaves
        .filter((leave) => leave.payment === LeavePayment.UNPAID)
        .reduce((sum, leave) => {
          const leaveEndExclusive = dateOnly(leave.endDate);
          leaveEndExclusive.setDate(leaveEndExclusive.getDate() + 1);
          return sum + countWorkingDaysBetween(employee, leave.startDate, leaveEndExclusive);
        }, 0);

      const statutoryCache = new Map();
      const verifiedTaxProfiles = await prisma.employeeTaxProfile.findMany({ where: { employeeId: { in: employees.map((employee) => employee.id) }, status: TaxProfileStatus.VERIFIED, taxYear: fiscalYearLabel }, select: { id: true, employeeId: true, taxCategory: true, previousTaxableIncome: true, previousTaxWithheld: true } });
      const taxProfileByEmployee = new Map(verifiedTaxProfiles.map((profile) => [profile.employeeId, profile]));
      const priorPayrollRecords = await prisma.payrollRecord.findMany({
        where: { employeeId: { in: employees.map((employee) => employee.id) }, period: { is: { year: { in: [fiscalStartYear, year] }, status: { in: [PayrollStatus.PROCESSED, PayrollStatus.HR_APPROVED, PayrollStatus.ADMIN_APPROVED, PayrollStatus.PAID, PayrollStatus.LOCKED] } } } },
        select: { employeeId: true, gross: true, employeeSSF: true, employeePF: true, tax: true, period: { select: { year: true, month: true } } },
      });
      const priorTaxByEmployee = new Map();
      for (const profile of verifiedTaxProfiles) priorTaxByEmployee.set(profile.employeeId, { taxableIncome: Number(profile.previousTaxableIncome || 0), taxPaid: Number(profile.previousTaxWithheld || 0), taxProfileId: profile.id });
      for (const record of priorPayrollRecords) {
        const recordPeriodKey = record.period.year * 12 + record.period.month;
        if (recordPeriodKey < fiscalStartKey || recordPeriodKey >= currentPeriodKey) continue;
        const current = priorTaxByEmployee.get(record.employeeId) || { taxableIncome: 0, taxPaid: 0, taxProfileId: null };
        current.taxableIncome += Math.max(0, Number(record.gross) - Number(record.employeeSSF || 0) - Number(record.employeePF || 0));
        current.taxPaid += Number(record.tax || 0);
        priorTaxByEmployee.set(record.employeeId, current);
      }

      const recoveryByEmployee = new Map();

      for (const employee of employees) {
        if (!employee.salary) {
          continue;
        }

        const unpaidLeaveDays = countUnpaidLeaveDays(employee);

        const workingDays = countWorkingDays(employee);
        const employeeTaxCategory = taxProfileByEmployee.get(employee.id)?.taxCategory || "GENERAL";
        const employeeBrackets = selectTaxBracketsForEmployee(brackets, employeeTaxCategory, employee.gender, employee.maritalStatus);
        if (payrollPolicy.enableIncomeTax && !employeeBrackets.length) throw new Error(`No active, verified tax bands exist for employee ${employee.id} tax category ${employeeTaxCategory} in FY ${fiscalYearLabel}. Verify the correct schedule or tax profile.`);
        if (payrollPolicy.enableIncomeTax) {
          const taxBandCheck = validateProgressiveTaxBrackets(employeeBrackets);
          if (!taxBandCheck.valid) throw new Error(`The verified tax schedule for category ${employeeTaxCategory} in FY ${fiscalYearLabel} is incomplete or invalid: ${taxBandCheck.reason}`);
        }
        const statutoryRules = await getEmployeeStatutoryRules(
          employee.id,
          year,
          month,
          payrollPolicy,
        );

        statutoryCache.set(employee.id, statutoryRules);

        const calc = calculatePayroll({
          salary: employee.salary,
          overtimeRequests: employee.overtimeRequests,
          taxBrackets: employeeBrackets,
          taxableIncomeYTD: priorTaxByEmployee.get(employee.id)?.taxableIncome || 0,
          taxPaidYTD: priorTaxByEmployee.get(employee.id)?.taxPaid || 0,
          remainingMonths: remainingTaxMonths,
          unpaidLeaveDays,
          workingDays,
          statutory: {
            rules: statutoryRules,
          },
          policy: payrollPolicy,
          otherEmployerRules,
        });
        applyPayrollDeductionLines(calc, employee.deductionAssignments || [], [], { year, month, enabled: payrollPolicy.enableOtherDeductions });

        if (!Number.isFinite(Number(calc.net)) || calc.net < 0) {
          throw new Error(
            `Payroll calculation returned an invalid net amount for employee ${employee.id}`,
          );
        }
      }

      await prisma.$transaction(async (tx) => {
        const currentClaim = await tx.payrollPeriod.findUnique({ where: { id: period.id }, select: { status: true, processingToken: true } });
        if (!currentClaim || currentClaim.status !== PayrollStatus.PROCESSING || currentClaim.processingToken !== processingToken) throw new Error("Payroll processing claim expired or was recovered. This worker is no longer authorized to write payroll records.");
        // Recheck inside the write transaction so a payment added after the
        // initial preflight check cannot be silently orphaned by deleteMany.
        const paymentCreatedDuringCalculation = await tx.paymentRecord.findFirst({
          where: { payrollRecord: { periodId: period.id } },
          select: { id: true, status: true },
        });
        const transactionBlock = getPayrollRecalculationBlock({
          periodStatus: existing?.status || "PROCESSING",
          payment: paymentCreatedDuringCalculation,
        });
        if (transactionBlock) throw new Error(`Payroll recalculation aborted: ${transactionBlock}`);
        const existingContributionDeposit = await tx.contributionDeposit.findFirst({ where: { contribution: { is: { payrollRecord: { is: { periodId: period.id } } } } }, select: { id: true } });
        if (existingContributionDeposit) throw new Error("Payroll recalculation aborted: statutory contribution deposit history exists. Preserve it and use an adjustment entry instead.");
        const priorRecoveryLines = await tx.payrollRecordDeduction.findMany({ where: { payrollRecord: { periodId: period.id }, recoveryAdjustmentId: { not: null } }, select: { recoveryAdjustmentId: true, amount: true } });
        const priorRecoveryTotals = new Map();
        for (const line of priorRecoveryLines) priorRecoveryTotals.set(line.recoveryAdjustmentId, (priorRecoveryTotals.get(line.recoveryAdjustmentId) || 0) + Number(line.amount));
        for (const [adjustmentId, amount] of priorRecoveryTotals) await tx.payrollAdjustment.update({ where: { id: adjustmentId }, data: { recoveredAmount: { decrement: amount } } });

        await tx.payrollContribution.deleteMany({ where: { payrollRecord: { is: { periodId: period.id } } } });

        await tx.payrollRecord.deleteMany({
          where: {
            periodId: period.id,
          },
        });

        const txRecoveryRows = await tx.payrollAdjustment.findMany({
          where: { status: "APPROVED", type: "RECOVERY", payrollRecord: { employeeId: { in: employees.map((employee) => employee.id) } } },
          include: { payrollRecord: { select: { employeeId: true, period: { select: { year: true, month: true } } } } },
          orderBy: { createdAt: "asc" },
        });
        const txRecoveryByEmployee = new Map();
        for (const recovery of txRecoveryRows) {
          const originalPeriodKey = recovery.payrollRecord.period.year * 12 + recovery.payrollRecord.period.month;
          if (originalPeriodKey >= currentPeriodKey) continue;
          const balance = Math.max(0, Number(recovery.amount) - Number(recovery.recoveredAmount || 0));
          if (balance > 0) {
            const list = txRecoveryByEmployee.get(recovery.payrollRecord.employeeId) || [];
            list.push({ id: recovery.id, amount: Number(recovery.amount), balance });
            txRecoveryByEmployee.set(recovery.payrollRecord.employeeId, list);
          }
        }

        for (const e of employees) {
          if (!e.salary) {
            continue;
          }

          const unpaidLeaveDays = countUnpaidLeaveDays(e);

          const statutoryRules = statutoryCache.get(e.id) || [];
          const workingDays = countWorkingDays(e);

          const employeeTaxCategory = taxProfileByEmployee.get(e.id)?.taxCategory || "GENERAL";
          const employeeBrackets = selectTaxBracketsForEmployee(brackets, employeeTaxCategory, e.gender, e.maritalStatus);
          if (payrollPolicy.enableIncomeTax && !employeeBrackets.length) throw new Error(`No active, verified tax bands exist for employee ${e.id} tax category ${employeeTaxCategory} in FY ${fiscalYearLabel}.`);
          const calc = calculatePayroll({
            salary: e.salary,
            overtimeRequests: e.overtimeRequests,
            taxBrackets: employeeBrackets,
            taxableIncomeYTD: priorTaxByEmployee.get(e.id)?.taxableIncome || 0,
            taxPaidYTD: priorTaxByEmployee.get(e.id)?.taxPaid || 0,
            remainingMonths: remainingTaxMonths,
            unpaidLeaveDays,
            workingDays,
            statutory: {
              rules: statutoryRules,
            },
            policy: payrollPolicy,
            otherEmployerRules,
          });
          const assignedDeductions = applyPayrollDeductionLines(calc, e.deductionAssignments || [], txRecoveryByEmployee.get(e.id) || [], { year, month, enabled: payrollPolicy.enableOtherDeductions });
          if (!Number.isFinite(Number(calc.net)) || calc.net < 0) throw new Error(`Employee deductions exceed net pay for employee ${e.id}`);

          const record = await tx.payrollRecord.create({
            data: {
              periodId: period.id,
              employeeId: e.id,
              basic: calc.basic,
              allowances: calc.allowances,
              overtime: calc.overtime,
              unpaidLeaveDeduction: calc.unpaidLeaveDeduction,
              gross: calc.gross,
              employeeSSF: calc.employeeSSF,
              employeePF: calc.employeePF,
              tax: calc.tax,
              otherDeductions: calc.otherDeductions,
              adjustment: calc.adjustment,
              net: calc.net,
              employerSSF: calc.employerSSF,
              employerPF: calc.employerPF,
              employerOtherContributions: calc.employerOtherContributions || 0,
              ssfRuleVersion: calc.ssfRuleVersion,
              epfRuleVersion: calc.epfRuleVersion,
              calculatedAt: new Date(),
              calculatedById: req.user.id,
              salarySnapshot: {
                salaryBasis: e.salary.salaryBasis || payrollPolicy.salaryBasis,
                basicSalaryBasis: e.salary.basicSalaryBasis || e.salary.salaryBasis || payrollPolicy.salaryBasis,
                allowancesSalaryBasis: e.salary.allowancesSalaryBasis || e.salary.salaryBasis || payrollPolicy.salaryBasis,
                basicSalary: Number(e.salary.basicSalary),
                housingAllowance: Number(e.salary.housingAllowance || 0),
                transportAllowance: Number(e.salary.transportAllowance || 0),
                otherAllowance: Number(e.salary.otherAllowance || 0),
                overtimeRate: Number(e.salary.overtimeRate || 0),
                payrollPolicy,
                effectiveFrom: e.salary.effectiveFrom.toISOString(),
              },
              taxBracketSnapshot: employeeBrackets.map((b) => ({ id: b.id, label: b.label, taxCategory: b.taxCategory, genderCriteria: b.genderCriteria || "ANY", maritalStatusCriteria: b.maritalStatusCriteria || "ANY", scheduleVersion: b.scheduleVersion || 1, lowerBound: Number(b.lowerBound), upperBound: b.upperBound == null ? null : Number(b.upperBound), rate: Number(b.rate), fixedTax: Number(b.fixedTax || 0), fiscalYear: b.fiscalYear, effectiveFrom: b.effectiveFrom.toISOString(), effectiveTo: b.effectiveTo?.toISOString() || null, authority: b.authority, sourceUrl: b.sourceUrl })),
              statutorySnapshot: statutoryRules.map((rule) => ({ id: rule.id, enrollmentId: rule.enrollmentId, scheme: rule.scheme, version: rule.version, employeeRate: Number(rule.employeeRate), employerRate: Number(rule.employerRate), baseType: rule.baseType, baseDefinition: rule.baseDefinition, effectiveFrom: rule.effectiveFrom?.toISOString?.() || null, effectiveTo: rule.effectiveTo?.toISOString?.() || null })),
              calculationSnapshot: { workSchedules: workSchedules.filter((schedule) => schedule.branchId === e.branchId || schedule.branchId === null).map((schedule) => ({ id: schedule.id, name: schedule.name, branchId: schedule.branchId, workingWeekdays: schedule.workingWeekdays, effectiveFrom: schedule.effectiveFrom.toISOString(), effectiveTo: schedule.effectiveTo?.toISOString() || null })), holidays: holidays.filter((holiday) => holiday.branchId === null || holiday.branchId === e.branchId).map((holiday) => ({ startDate: holiday.holidayDate.toISOString(), endDate: (holiday.endDate || holiday.holidayDate).toISOString(), branchId: holiday.branchId })), salaryBasis: calc.salaryBasis, basicSalaryBasis: calc.basicSalaryBasis, allowancesSalaryBasis: calc.allowancesSalaryBasis, salaryBasisDivisor: calc.salaryBasisDivisor, payrollPolicy, overtimeEnabled: calc.overtimeEnabled, taxEnabled: calc.taxEnabled, statutoryPolicy: calc.statutoryPolicy, workingDays, unpaidLeaveDays, overtimeRequests: e.overtimeRequests.map((o) => ({ date: o.overtimeDate.toISOString(), hours: Number(o.durationHours) })), taxableIncomeYTD: calc.taxableIncomeYTD, taxPaidYTD: calc.taxPaidYTD, taxProfileId: priorTaxByEmployee.get(e.id)?.taxProfileId || null, taxCategory: employeeTaxCategory, annualTaxableIncome: calc.annualTaxableIncome, annualTaxLiability: calc.annualTaxLiability, remainingTaxMonths: calc.remainingMonths, fiscalYearLabel, fiscalStartMonth, gross: calc.gross, customComponents: calc.customComponents, customEarnings: calc.customEarnings, customDeductions: calc.customDeductions, employeeDeductionLines: assignedDeductions.map((line) => ({ name: line.name, amount: line.amount, calculationSnapshot: line.calculationSnapshot })), net: calc.net, tax: calc.tax, employeeSSF: calc.employeeSSF, employerSSF: calc.employerSSF, employeePF: calc.employeePF, employerPF: calc.employerPF, employerOtherContributions: calc.employerOtherContributions, otherEmployerContributions: calc.otherEmployerContributions },
              payslip: { create: {} },
              deductionLines: assignedDeductions.length ? { create: assignedDeductions.map((line) => ({ ruleId: line.ruleId || null, assignmentId: line.assignmentId || null, recoveryAdjustmentId: line.recoveryAdjustmentId || null, name: line.name, amount: line.amount, calculationSnapshot: line.calculationSnapshot })) } : undefined,
            },
          });

          for (const recoveryLine of assignedDeductions.filter((line) => line.recoveryAdjustmentId)) {
            await tx.payrollAdjustment.update({ where: { id: recoveryLine.recoveryAdjustmentId }, data: { recoveredAmount: { increment: Number(recoveryLine.amount) } } });
          }
          for (const deductionLine of assignedDeductions.filter((line) => line.assignmentId && line.calculationSnapshot?.recoveryBalanceBefore != null)) {
            await tx.employeeDeductionAssignment.update({ where: { id: deductionLine.assignmentId }, data: { recoveredAmount: { increment: Number(deductionLine.amount) } } });
          }

          for (const rule of statutoryRules) {
            const schemeResult = String(rule.scheme).toUpperCase() === "SSF"
              ? { base: calc.ssfBase, employee: calc.employeeSSF, employer: calc.employerSSF }
              : { base: calc.epfBase, employee: calc.employeePF, employer: calc.employerPF };
            await tx.payrollContribution.create({ data: { payrollRecordId: record.id, employeeId: e.id, scheme: rule.scheme, label: rule.scheme, contributionBase: schemeResult.base || 0, employeeRate: rule.employeeRate, employerRate: rule.employerRate, employeeAmount: schemeResult.employee || 0, employerAmount: schemeResult.employer || 0, ruleVersion: rule.version, ruleSnapshot: { configId: rule.id, enrollmentId: rule.enrollmentId, baseType: rule.baseType, baseDefinition: rule.baseDefinition, effectiveFrom: rule.effectiveFrom, effectiveTo: rule.effectiveTo }, status: "CALCULATED" } });
          }
          for (const item of calc.otherEmployerContributions || []) {
            await tx.payrollContribution.create({ data: { payrollRecordId: record.id, employeeId: e.id, scheme: "OTHER", label: item.name, contributionBase: item.base, employerRate: item.rate || 0, employerAmount: item.amount, ruleVersion: item.version, ruleSnapshot: item, status: "CALCULATED" } });
          }

          for (const rule of statutoryRules) {
            await tx.statutoryAuditLog
              .create({
                data: {
                  action: "PAYROLL_CALCULATED",
                  scheme: rule.scheme,
                  statutoryConfigId: rule.id,
                  enrollmentId: rule.enrollmentId,
                  employeeId: e.id,
                  payrollRecordId: record.id,
                  performedById: req.user.id,
                  newValues: {
                    ruleVersion: rule.version,
                    employeeContribution: rule.employeeRate,
                    employerContribution: rule.employerRate,
                  },
                },
                reason: "Payroll calculation snapshot",
                ipAddress: clientIp(req),
                userAgent: req.headers["user-agent"] || null,
              })
              .catch(() => {});
          }
        }
      }, { isolationLevel: "Serializable" });

      const out = await prisma.payrollPeriod.update({
        where: {
          id: period.id,
        },
        data: {
          status: PayrollStatus.PROCESSED,
          processingStartedAt: null,
          processingToken: null,
          failureReason: null,
        },
        include: {
          _count: {
            select: {
              records: true,
            },
          },
        },
      });

      await audit(req, "GENERATE", "PAYROLL", period.id, {
        year,
        month,
        employees: employees.length,
        taxConfiguration: brackets.map((x) => x.label),
      });

      res.json(out);
    } catch (e) {
      console.error(e);
      if (processingPeriodId) {
        try {
          const [recordCount, payment] = await Promise.all([prisma.payrollRecord.count({ where: { periodId: processingPeriodId } }), prisma.paymentRecord.findFirst({ where: { payrollRecord: { periodId: processingPeriodId } }, select: { id: true } })]);
          if (recordCount === 0 && !payment) await prisma.payrollPeriod.updateMany({ where: { id: processingPeriodId, status: PayrollStatus.PROCESSING, processingToken }, data: { status: PayrollStatus.FAILED, processingToken: null, processingStartedAt: null, failureReason: String(e.message || "Payroll processing failed").slice(0, 1000) } });
        } catch (recoveryError) { console.error("Could not mark failed payroll period as recoverable", recoveryError); }
      }
      fail(res, 400, e.message || "Payroll processing failed. The period will be marked recoverable when no financial records were created.");
    }
};

app.post("/api/payroll/process", auth, permission("PAYROLL_PROCESS"), processPayrollHandler);

app.post("/api/payroll/:id/reprocess", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const period = await prisma.payrollPeriod.findUnique({ where: { id } });
    if (!period) return fail(res, 404, "Payroll period not found.");
    if (![PayrollStatus.DRAFT, PayrollStatus.FAILED].includes(period.status)) return fail(res, 409, "Only Draft or Failed payroll can be reprocessed. Approved, paid or locked payroll requires the controlled correction/reversal workflow.");
    req.body = { year: period.year, month: period.month };
    return processPayrollHandler(req, res);
  } catch (error) {
    return fail(res, 400, error.message || "Could not reprocess payroll.");
  }
});

app.post("/api/payroll/:id/delete", auth, allow(Role.PAYROLL_MANAGER), async (req, res) => {
  try {
    const id = num(req.params.id);
    const period = await prisma.payrollPeriod.findUnique({ where: { id } });
    if (!period) return fail(res, 404, "Payroll period not found.");
    if (![PayrollStatus.DRAFT, PayrollStatus.FAILED].includes(period.status)) return fail(res, 409, "Only Draft or Failed payroll runs can be deleted. Processed, approved, paid or locked payroll must use the controlled correction/reversal workflow.");
    const [recordCount, payment, deposits] = await Promise.all([
      prisma.payrollRecord.count({ where: { periodId: id } }),
      prisma.paymentRecord.findFirst({ where: { payrollRecord: { periodId: id } }, select: { id: true } }),
      prisma.contributionDeposit.findFirst({ where: { contribution: { is: { payrollRecord: { is: { periodId: id } } } } }, select: { id: true } }),
    ]);
    if (recordCount || payment || deposits) return fail(res, 409, "This payroll run has financial records, payment history or contribution deposits. It cannot be deleted. Use the controlled correction/reversal workflow.");
    const deletedPeriod = { id: period.id, year: period.year, month: period.month, previousStatus: period.status };
    const deleted = await prisma.payrollPeriod.deleteMany({ where: { id, status: period.status, processingToken: period.processingToken } });
    if (deleted.count !== 1) return fail(res, 409, "This payroll run changed while deletion was being attempted. Refresh and try again.");
    await audit(req, "PAYROLL_RUN_DELETED", "PAYROLL", id, { ...deletedPeriod, reason: String(req.body?.reason || "Deleted by authorized payroll user").slice(0, 500) });
    return res.json({ success: true, ...deletedPeriod });
  } catch (error) {
    return fail(res, 400, error.message || "Could not delete payroll run.");
  }
});

app.post("/api/payroll/:id/recover", auth, allow(Role.PAYROLL_MANAGER), async (req, res) => {
  try {
    const id = num(req.params.id);
    const period = await prisma.payrollPeriod.findUnique({ where: { id } });
    if (!period || period.status !== PayrollStatus.PROCESSING) return fail(res, 409, "Only a currently processing payroll period can be recovered.");
    const staleSince = period.processingStartedAt || period.updatedAt || period.createdAt;
    const ageMs = staleSince ? Date.now() - staleSince.getTime() : 0;
    if (ageMs < 15 * 60 * 1000) return fail(res, 409, "This payroll run has not been inactive for 15 minutes. Wait before recovering it.");
    const [recordCount, payment, deposits] = await Promise.all([
      prisma.payrollRecord.count({ where: { periodId: id } }),
      prisma.paymentRecord.findFirst({ where: { payrollRecord: { periodId: id } }, select: { id: true } }),
      prisma.contributionDeposit.findFirst({ where: { contribution: { is: { payrollRecord: { is: { periodId: id } } } } }, select: { id: true } }),
    ]);
    if (recordCount || payment || deposits) return fail(res, 409, "This period contains payroll, payment or contribution-deposit records. It cannot be automatically recovered; use the adjustment/reversal workflow.");
    const result = await prisma.payrollPeriod.updateMany({ where: { id, status: PayrollStatus.PROCESSING, processingToken: period.processingToken }, data: { status: PayrollStatus.FAILED, processingToken: null, processingStartedAt: null, failureReason: "Recovered after the processing claim became stale. Safe retry is available because no financial records exist." } });
    if (!result.count) return fail(res, 409, "The payroll processing claim changed while recovery was being attempted. Refresh and try again.");
    await audit(req, "PAYROLL_PROCESSING_RECOVERED", "PAYROLL", id, { previousToken: period.processingToken, reason: "Stale processing claim with no financial records" });
    res.json({ id, status: PayrollStatus.FAILED, retryAllowed: true });
  } catch (error) { fail(res, 400, error.message || "Could not recover payroll period"); }
});

app.post("/api/payroll/:id/cancel", auth, allow(Role.PAYROLL_MANAGER), async (req, res) => {
  try {
    const id = num(req.params.id);
    const period = await prisma.payrollPeriod.findUnique({ where: { id } });
    if (!period || period.status !== PayrollStatus.FAILED) return fail(res, 409, "Only a failed payroll period can be cancelled.");
    const [recordCount, payment, deposits] = await Promise.all([
      prisma.payrollRecord.count({ where: { periodId: id } }),
      prisma.paymentRecord.findFirst({ where: { payrollRecord: { periodId: id } }, select: { id: true } }),
      prisma.contributionDeposit.findFirst({ where: { contribution: { is: { payrollRecord: { is: { periodId: id } } } } }, select: { id: true } }),
    ]);
    if (recordCount || payment || deposits) return fail(res, 409, "This period contains financial history and cannot be cancelled or deleted. Use adjustments/reversals instead.");
    const cancelled = await prisma.payrollPeriod.updateMany({
      where: { id, status: PayrollStatus.FAILED, processingToken: period.processingToken },
      data: { status: PayrollStatus.DRAFT, failureReason: null, processingToken: null, processingStartedAt: null },
    });
    if (cancelled.count !== 1) return fail(res, 409, "This payroll run changed while cancellation was being attempted. Refresh and try again.");
    const updated = await prisma.payrollPeriod.findUnique({ where: { id } });
    await audit(req, "PAYROLL_FAILED_RUN_CANCELLED", "PAYROLL", id, { reason: String(req.body.reason || "Cancelled by authorized payroll user") });
    res.json(updated);
  } catch (error) { fail(res, 400, error.message || "Could not cancel failed payroll period"); }
});

app.post(
  "/api/payroll/:id/hr-approve",
  auth,
  allow(Role.HR),
  async (req, res) => {
    try {
      const p = await prisma.payrollPeriod.findUnique({ where: { id: num(req.params.id) } });
      if (!p || p.status !== PayrollStatus.PROCESSED) return fail(res, 400, "Payroll is not ready for HR evidence review");
      const reviewNote = String(req.body.reviewNote || "").trim();
      if (reviewNote.length < 10) return fail(res, 400, "HR must record an evidence review note of at least 10 characters before forwarding payroll to Admin.");
      const changed = await prisma.payrollPeriod.updateMany({ where: { id: p.id, status: PayrollStatus.PROCESSED }, data: { status: PayrollStatus.HR_APPROVED, hrApprovedById: req.user.id, hrApprovedAt: new Date(), hrReviewNote: reviewNote } });
      if (changed.count !== 1) return fail(res, 409, "Another reviewer has already changed this payroll period. Refresh and review again.");
      const x = await prisma.payrollPeriod.findUnique({ where: { id: p.id } });
      await audit(req, "PAYROLL_HR_EVIDENCE_REVIEWED", "PAYROLL", p.id, { stage: "HR_EVIDENCE_REVIEW", reviewNote });
      res.json(x);
    } catch {
      fail(res, 400, "HR approval failed");
    }
  },
);

app.post(
  "/api/payroll/:id/admin-approve",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const p = await prisma.payrollPeriod.findUnique({
        where: {
          id: num(req.params.id),
        },
      });

      if (!p || p.status !== PayrollStatus.HR_APPROVED || !String(p.hrReviewNote || "").trim()) {
        return fail(res, 400, "Payroll requires HR evidence review and a recorded review note before Admin approval");
      }

      const changed = await prisma.payrollPeriod.updateMany({ where: { id: p.id, status: PayrollStatus.HR_APPROVED }, data: { status: PayrollStatus.ADMIN_APPROVED, adminApprovedById: req.user.id, adminApprovedAt: new Date() } });
      if (changed.count !== 1) return fail(res, 409, "Another reviewer has already changed this payroll period. Refresh and review again.");
      const x = await prisma.payrollPeriod.findUnique({ where: { id: p.id } });
      await audit(req, "PAYROLL_APPROVED", "PAYROLL", p.id, { stage: "ADMIN" });
      res.json(x);
    } catch {
      fail(res, 400, "Admin approval failed");
    }
  },
);

app.post(
  "/api/payroll/:id/pay",
  auth,
  permission("PAYROLL_PAY"),
  async (req, res) => {
    try {
      const periodId = num(req.params.id);
      if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role)) return fail(res, 403, "Only Payroll Manager or HR-authorized Admin may initiate payments.");
      const period = await prisma.payrollPeriod.findUnique({ where: { id: periodId }, include: { records: { include: { adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } } } } } });
      if (!period || period.status !== PayrollStatus.ADMIN_APPROVED) return fail(res, 400, "Payroll requires HR and Admin approval before payment can be initiated");
      const requestedEmployeeIds = Array.isArray(req.body.employeeIds) ? [...new Set(req.body.employeeIds.map(Number))] : null;
      if (requestedEmployeeIds && (!requestedEmployeeIds.length || requestedEmployeeIds.some((id) => !Number.isInteger(id) || id <= 0))) return fail(res, 400, "Select at least one valid employee for this payment batch.");
      const selectedRecords = requestedEmployeeIds ? period.records.filter((record) => requestedEmployeeIds.includes(record.employeeId)) : period.records;
      if (requestedEmployeeIds && selectedRecords.length !== requestedEmployeeIds.length) return fail(res, 400, "One or more selected employees do not belong to this payroll period.");
      const method = Object.values(PaymentMethod).includes(req.body.method) ? req.body.method : PaymentMethod.BANK_TRANSFER;
      const paymentDate = req.body.paymentDate ? new Date(req.body.paymentDate) : new Date();
      if (Number.isNaN(paymentDate.getTime())) return fail(res, 400, "A valid payment date is required");
      const outstandingChecks = await Promise.all(selectedRecords.map(async (record) => {
        const prior = await prisma.paymentRecord.findMany({ where: { payrollRecordId: record.id }, select: { amount: true, status: true } });
        const paid = prior.reduce((sum, item) => sum + ( [PaymentStatus.FAILED, PaymentStatus.REVERSED].includes(item.status) ? 0 : Number(item.amount) ), 0);
        const adjustedNet = Math.max(0, Number(record.net) + (record.adjustments || []).reduce((sum, row) => sum + Number(row.impactAmount || 0), 0));
        return Math.max(0, adjustedNet - paid);
      }));
      if (!outstandingChecks.some((amount) => amount > 0)) return fail(res, 409, "No outstanding employee balances were found for this payroll period");
      const exception = await consumePayrollException(req, "INITIATE_PAYMENT", period.year, period.month);
      if (!exception.ok) return fail(res, 403, exception.message);
      const created = [];
      let paymentBatch = null;
      await prisma.$transaction(async (tx) => {
        paymentBatch = await tx.paymentBatch.create({ data: { payrollPeriodId: period.id, reference: String(req.body.batchReference || req.body.transactionRef || "").trim() || null, notes: String(req.body.notes || "").trim() || null, initiatedById: req.user.id } });
        for (const record of selectedRecords) {
          const prior = await tx.paymentRecord.findMany({ where: { payrollRecordId: record.id, status: { notIn: [PaymentStatus.FAILED, PaymentStatus.REVERSED] } }, select: { amount: true } });
          const paidSoFar = prior.reduce((sum, item) => sum + Number(item.amount), 0);
          const adjustedNet = Math.max(0, Number(record.net) + (record.adjustments || []).reduce((sum, row) => sum + Number(row.impactAmount || 0), 0));
          const remaining = Math.max(0, adjustedNet - paidSoFar);
          if (remaining <= 0) continue;
          const payment = await tx.paymentRecord.create({
            data: {
              payrollRecordId: record.id,
              batchId: paymentBatch.id,
              amount: remaining,
              method,
              paymentDate,
              transactionRef: String(req.body.transactionRef || "").trim() || null,
              notes: String(req.body.notes || "").trim() || null,
              initiatedById: req.user.id,
              status: PaymentStatus.PROCESSING,
              events: { create: { actorId: req.user.id, action: "PAYMENT_INITIATED", toStatus: PaymentStatus.PROCESSING, details: { method, amount: remaining, emergencyAuthorizationId: exception.exceptionId || null, emergencyApprovedById: exception.approvedById || null } } },
            },
          });
          created.push(payment);
        }
        if (!created.length) throw new Error("No outstanding employee balances were found for this payroll period");
      }, { isolationLevel: "Serializable" });
      if (!created.length) return fail(res, 409, "No outstanding employee balances were found for this payroll period");
      const createdRecordIds = new Set(created.map((payment) => payment.payrollRecordId));
      const employeeIds = selectedRecords.filter((record) => createdRecordIds.has(record.id)).map((record) => record.employeeId);
      const employeeUsers = await prisma.user.findMany({ where: { employeeId: { in: employeeIds } }, select: { id: true } });
      await Promise.all(employeeUsers.map((u) => notify(u.id, "Salary payment initiated", `A salary payment for ${period.year}-${String(period.month).padStart(2, "0")} has been initiated. It will be fully approved only after independent evidence verification and your receipt confirmation with evidence.`, "PAYMENT")));
      await audit(req, "PAYMENT_BATCH_INITIATED", "PAYROLL", periodId, { batchId: paymentBatch.id, count: created.length, employeeIds, method, emergencyAuthorizationId: exception.exceptionId || null, emergencyApprovedById: exception.approvedById || null });
      res.status(201).json({ message: "Payment batch initiated. Payroll is not marked paid until payments are verified.", batch: paymentBatch, paymentsCreated: created.length, payments: created });
    } catch (e) {
      console.error("Payment batch initiation:", e);
      fail(res, 400, e.message || "Could not initiate payment batch");
    }
  },
);

async function refreshPayrollPaymentStatus(periodId) {
  const records = await prisma.payrollRecord.findMany({ where: { periodId }, include: { payments: true, adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } } } });
  const fullyCovered = records.length > 0 && records.every((record) => {
    const settled = record.payments.filter((p) => isPaymentSettledForPayroll(p.status)).reduce((sum, p) => sum + Number(p.amount), 0);
    const hasDispute = record.payments.some((p) => p.status === PaymentStatus.DISPUTED);
    const adjustedNet = Math.max(0, Number(record.net) + record.adjustments.reduce((sum, row) => sum + Number(row.impactAmount || 0), 0));
    return !hasDispute && settled >= adjustedNet;
  });
  if (fullyCovered) {
    await prisma.payrollPeriod.updateMany({ where: { id: periodId, status: { in: [PayrollStatus.ADMIN_APPROVED, PayrollStatus.PAID] } }, data: { status: PayrollStatus.PAID, paidAt: new Date() } });
    await prisma.payrollContribution.updateMany({ where: { payrollRecord: { is: { periodId } }, status: "CALCULATED" }, data: { status: "DEDUCTED" } });
  } else {
    await prisma.payrollPeriod.updateMany({ where: { id: periodId, status: PayrollStatus.PAID }, data: { status: PayrollStatus.ADMIN_APPROVED, paidAt: null } });
    await prisma.payrollContribution.updateMany({ where: { payrollRecord: { is: { periodId } }, status: "DEDUCTED" }, data: { status: "CALCULATED" } });
  }
}

app.post("/api/payroll-records/:id/payments", auth, permission("PAYROLL_PAY"), async (req, res) => {
  try {
    if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role)) return fail(res, 403, "Only Payroll Manager or HR-authorized Admin may initiate payments.");
    const record = await prisma.payrollRecord.findUnique({ where: { id: num(req.params.id) }, include: { period: true, adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } }, payments: { select: { amount: true, status: true } } } });
    if (!record || ![PayrollStatus.ADMIN_APPROVED, PayrollStatus.LOCKED].includes(record.period.status)) return fail(res, 409, "Payments can only be added to an Admin-approved payroll period or a locked period with an outstanding reversed/failed payment balance");
    const method = Object.values(PaymentMethod).includes(req.body.method) ? req.body.method : PaymentMethod.BANK_TRANSFER;
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999) return fail(res, 400, "Enter a valid positive payment amount within the supported limit");
    if (req.body.paymentDate) { const dateCheck = parseStrictDate(req.body.paymentDate, "Payment date"); if (!dateCheck.valid) return fail(res, 400, dateCheck.message); }
    const adjustedNetBefore = Math.max(0, Number(record.net) + record.adjustments.reduce((sum, row) => sum + Number(row.impactAmount || 0), 0));
    const balanceBefore = calculatePaymentBalance(adjustedNetBefore, record.payments);
    if (amount > balanceBefore.remaining) return fail(res, 400, `Amount exceeds the remaining payable balance of NPR ${formatNepalNumber(balanceBefore.remaining, 2)}`);
    const exception = await consumePayrollException(req, "INITIATE_PAYMENT", record.period.year, record.period.month);
    if (!exception.ok) return fail(res, 403, exception.message);
    const { payment, remaining } = await prisma.$transaction(async (tx) => {
      const current = await tx.payrollRecord.findUnique({ where: { id: record.id }, include: { period: true, adjustments: { where: { status: "APPROVED" }, select: { impactAmount: true } } } });
      if (!current || ![PayrollStatus.ADMIN_APPROVED, PayrollStatus.LOCKED].includes(current.period.status)) throw new Error("Payroll is no longer eligible for payment");
      const prior = await tx.paymentRecord.findMany({ where: { payrollRecordId: current.id }, select: { amount: true, status: true } });
      const adjustedNet = Math.max(0, Number(current.net) + current.adjustments.reduce((sum, row) => sum + Number(row.impactAmount || 0), 0));
      const balance = calculatePaymentBalance(adjustedNet, prior);
      if (amount > balance.remaining) throw new Error(`Amount exceeds the remaining payable balance of NPR ${formatNepalNumber(balance.remaining, 2)}`);
      let replacementOfId = null;
      if (req.body.replacementForPaymentId) {
        const original = await tx.paymentRecord.findUnique({ where: { id: num(req.body.replacementForPaymentId) } });
        if (!original || original.payrollRecordId !== current.id || original.status !== PaymentStatus.REVERSED) throw new Error("A replacement must reference a reversed payment for the same employee and payroll period.");
        const alreadyReplaced = await tx.paymentRecord.findFirst({ where: { replacementOfId: original.id }, select: { id: true } });
        if (alreadyReplaced) throw new Error("A replacement payment is already linked to this reversed payment.");
        replacementOfId = original.id;
      }
      const created = await tx.paymentRecord.create({ data: { payrollRecordId: current.id, amount, method, replacementOfId, paymentDate: req.body.paymentDate ? new Date(req.body.paymentDate) : new Date(), transactionRef: String(req.body.transactionRef || "").trim() || null, notes: String(req.body.notes || "").trim() || null, initiatedById: req.user.id, status: PaymentStatus.PROCESSING, events: { create: { actorId: req.user.id, action: replacementOfId ? "REPLACEMENT_PAYMENT_INITIATED" : "PARTIAL_PAYMENT_INITIATED", toStatus: PaymentStatus.PROCESSING, details: { amount, remainingBefore: balance.remaining, method, replacementOfId, emergencyAuthorizationId: exception.exceptionId || null, emergencyApprovedById: exception.approvedById || null } } } } });
      return { payment: created, remaining: balance.remaining };
    }, { isolationLevel: "Serializable" });
    const employeeUser = await prisma.user.findUnique({ where: { employeeId: record.employeeId }, select: { id: true } });
    if (employeeUser) await notify(employeeUser.id, "Salary payment initiated", `A payment of NPR ${formatNepalNumber(amount, 2)} has been initiated for payroll ${record.period.year}-${String(record.period.month).padStart(2, "0")}.`, "PAYMENT").catch(() => {});
    await audit(req, "PARTIAL_PAYMENT_INITIATED", "PAYMENT", payment.id, { payrollRecordId: record.id, amount, remainingBefore: remaining });
    res.status(201).json(payment);
  } catch (e) { console.error(e); fail(res, 400, e.message || "Could not initiate additional payment"); }
});

app.get("/api/payments", auth, allow(Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER, Role.EMPLOYEE), async (req, res) => {
  try {
    const isStaff = req.user.role !== Role.EMPLOYEE;
    const where = isStaff ? {} : { payrollRecord: { employeeId: req.user.employeeId || -1 } };
    if (req.query.periodId) where.payrollRecord = { ...(where.payrollRecord || {}), periodId: num(req.query.periodId) };
    if (req.query.status) where.status = req.query.status;
    const rows = await prisma.paymentRecord.findMany({ where, include: { payrollRecord: { include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } }, period: true, payments: { select: { amount: true, status: true } } } }, evidence: true, batch: { include: { evidence: { where: { isCurrent: true } } } }, events: { orderBy: { createdAt: "asc" }, include: { actor: { select: { email: true, role: true } } } }, disputes: true, initiatedBy: { select: { email: true, role: true } }, verifiedBy: { select: { email: true, role: true } }, reconciledBy: { select: { email: true, role: true } }, replacementOf: { select: { id: true, status: true } }, replacements: { select: { id: true, status: true } } }, orderBy: { createdAt: "desc" }, take: 1000 });
    res.json(isStaff ? rows : rows.map((row) => ({ ...row, batch: row.batch ? { ...row.batch, evidence: [] } : null })));
  } catch (e) { console.error(e); fail(res, 500, "Could not load payment records"); }
});

app.post("/api/payment-batches/:id/evidence", auth, paymentEvidenceUpload.single("evidence"), async (req, res) => {
  try {
    if (!req.file) return fail(res, 400, "Choose a PDF or image evidence file");
    if (!hasAllowedFileSignature(req.file)) { fs.unlink(req.file.path, () => {}); return fail(res, 400, "The uploaded file content does not match its declared PDF/image type."); }
    const batch = await prisma.paymentBatch.findUnique({ where: { id: num(req.params.id) }, include: { payments: { select: { initiatedById: true, status: true } } } });
    if (!batch) { fs.unlink(req.file.path, () => {}); return fail(res, 404, "Payment batch not found"); }
    if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role) || batch.initiatedById !== req.user.id) { fs.unlink(req.file.path, () => {}); return fail(res, 403, "Only the batch initiator may upload shared employer evidence."); }
    if (!batch.payments.length || batch.payments.some((payment) => [PaymentStatus.EMPLOYEE_CONFIRMED, PaymentStatus.RECONCILED, PaymentStatus.REVERSED].includes(payment.status))) { fs.unlink(req.file.path, () => {}); return fail(res, 409, "Shared batch evidence cannot be changed after a payment is confirmed, reconciled or reversed."); }
    const evidence = await prisma.$transaction(async (tx) => {
      await tx.paymentBatchEvidence.updateMany({ where: { batchId: batch.id, isCurrent: true }, data: { isCurrent: false } });
      const created = await tx.paymentBatchEvidence.create({ data: { batchId: batch.id, fileUrl: path.basename(req.file.path), fileName: req.file.originalname, mimeType: req.file.mimetype, uploadedById: req.user.id } });
      await tx.paymentRecord.updateMany({ where: { batchId: batch.id, status: PaymentStatus.VERIFIED }, data: { status: PaymentStatus.EVIDENCE_SUBMITTED, verifiedById: null, verifiedAt: null } });
      await tx.paymentEvent.createMany({ data: batch.payments.map((payment) => ({ paymentId: payment.id, actorId: req.user.id, action: "BATCH_EMPLOYER_EVIDENCE_UPLOADED", fromStatus: payment.status, toStatus: payment.status === PaymentStatus.VERIFIED ? PaymentStatus.EVIDENCE_SUBMITTED : payment.status, details: { batchEvidenceId: created.id, fileName: created.fileName, previousVerificationInvalidated: payment.status === PaymentStatus.VERIFIED } })) });
      return created;
    });
    await audit(req, "PAYMENT_BATCH_EVIDENCE_UPLOADED", "PAYMENT_BATCH", batch.id, { evidenceId: evidence.id, fileName: evidence.fileName });
    res.status(201).json({ ...evidence, fileUrl: undefined });
  } catch (e) { console.error(e); if (req.file?.path) fs.unlink(req.file.path, () => {}); fail(res, 400, "Could not upload shared batch evidence"); }
});

app.get("/api/payment-batches/:id/evidence/:evidenceId/download", auth, async (req, res) => {
  try {
    const evidence = await prisma.paymentBatchEvidence.findFirst({ where: { id: num(req.params.evidenceId), batchId: num(req.params.id) }, include: { batch: { include: { payments: { include: { payrollRecord: true } } } } } });
    if (!evidence) return fail(res, 404, "Batch evidence not found");
    if (req.user.role === Role.EMPLOYEE) return fail(res, 403, "Shared batch documents are restricted to authorized payroll and review staff to protect other employees' banking information.");
    const filePath = path.join(privatePaymentDir, path.basename(evidence.fileUrl));
    if (!fs.existsSync(filePath)) return fail(res, 404, "Evidence file is unavailable");
    res.download(filePath, evidence.fileName);
  } catch { fail(res, 500, "Could not download batch evidence"); }
});

app.post("/api/payments/:id/evidence", auth, paymentEvidenceUpload.single("evidence"), async (req, res) => {
  try {
    if (!req.file) return fail(res, 400, "Choose a PDF or image evidence file");
    if (!hasAllowedFileSignature(req.file)) { fs.unlink(req.file.path, () => {}); return fail(res, 400, "The uploaded file content does not match its declared PDF/image type."); }
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true, evidence: true } });
    if (!payment) { fs.unlink(req.file.path, () => {}); return fail(res, 404, "Payment record not found"); }
    const evidenceType = String(req.body.evidenceType || "EMPLOYER").toUpperCase();
    if (evidenceType === "EMPLOYER") {
      if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role) || payment.initiatedById !== req.user.id) { fs.unlink(req.file.path, () => {}); return fail(res, 403, "Only the payment initiator may upload employer payment evidence."); }
      if (![PaymentStatus.PROCESSING, PaymentStatus.EVIDENCE_SUBMITTED, PaymentStatus.VERIFIED].includes(payment.status)) { fs.unlink(req.file.path, () => {}); return fail(res, 409, "Employer evidence can only be updated before employee confirmation and final approval."); }
    } else if (evidenceType === "EMPLOYEE_RECEIPT") {
      if (req.user.role !== Role.EMPLOYEE || !req.user.employeeId || payment.payrollRecord.employeeId !== req.user.employeeId) { fs.unlink(req.file.path, () => {}); return fail(res, 403, "Only the employee receiving this payment may upload receipt evidence."); }
      if (payment.status !== PaymentStatus.VERIFIED) { fs.unlink(req.file.path, () => {}); return fail(res, 409, "Receipt evidence can only be uploaded after employer evidence has been independently verified."); }
    } else if (evidenceType === "RECONCILIATION") {
      if (!await hasPermission(req.user.id, req.user.role, "PAYMENT_RECONCILE")) { fs.unlink(req.file.path, () => {}); return fail(res, 403, "Payment reconciliation permission is required."); }
      if (![PaymentStatus.EMPLOYEE_CONFIRMED, PaymentStatus.RECONCILED].includes(payment.status)) { fs.unlink(req.file.path, () => {}); return fail(res, 409, "Reconciliation documents can be uploaded only after employee receipt confirmation."); }
    } else { fs.unlink(req.file.path, () => {}); return fail(res, 400, "Unsupported evidence type."); }
    const evidence = await prisma.$transaction(async (tx) => {
      if (evidenceType === "EMPLOYER") {
        const stateChange = await tx.paymentRecord.updateMany({ where: { id: payment.id, status: { in: [PaymentStatus.PROCESSING, PaymentStatus.EVIDENCE_SUBMITTED, PaymentStatus.VERIFIED] } }, data: { status: PaymentStatus.EVIDENCE_SUBMITTED, verifiedById: null, verifiedAt: null } });
        if (stateChange.count !== 1) throw new Error("Payment was confirmed or changed while evidence was being uploaded. Refresh and try again.");
        await tx.paymentEvidence.updateMany({ where: { paymentId: payment.id, evidenceType: "EMPLOYEE_RECEIPT", isCurrent: true }, data: { isCurrent: false } });
      } else if (evidenceType === "EMPLOYEE_RECEIPT") {
        const stillVerified = await tx.paymentRecord.findFirst({ where: { id: payment.id, status: PaymentStatus.VERIFIED }, select: { id: true } });
        if (!stillVerified) throw new Error("Payment verification changed. Refresh and upload receipt evidence again after verification.");
      }
      await tx.paymentEvidence.updateMany({ where: { paymentId: payment.id, evidenceType, isCurrent: true }, data: { isCurrent: false } });
      const created = await tx.paymentEvidence.create({ data: { paymentId: payment.id, fileUrl: path.basename(req.file.path), fileName: req.file.originalname, mimeType: req.file.mimetype, uploadedById: req.user.id, evidenceType, isCurrent: true } });
      const nextStatus = evidenceType === "EMPLOYER" ? PaymentStatus.EVIDENCE_SUBMITTED : payment.status;
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorId: req.user.id, action: evidenceType === "EMPLOYER" ? "EMPLOYER_EVIDENCE_UPLOADED" : evidenceType === "EMPLOYEE_RECEIPT" ? "EMPLOYEE_RECEIPT_EVIDENCE_UPLOADED" : "RECONCILIATION_EVIDENCE_UPLOADED", fromStatus: payment.status, toStatus: nextStatus, details: { evidenceId: created.id, evidenceType, fileName: created.fileName, version: payment.evidence.filter((e) => e.evidenceType === evidenceType).length + 1, previousVerificationInvalidated: evidenceType === "EMPLOYER" && payment.status === PaymentStatus.VERIFIED } } });
      return created;
    }, { isolationLevel: "Serializable" });
    await audit(req, evidenceType === "EMPLOYER" ? "PAYMENT_EVIDENCE_UPLOADED" : evidenceType === "EMPLOYEE_RECEIPT" ? "PAYMENT_RECEIPT_EVIDENCE_UPLOADED" : "PAYMENT_RECONCILIATION_EVIDENCE_UPLOADED", "PAYMENT", payment.id, { evidenceId: evidence.id, evidenceType });
    res.status(201).json({ ...evidence, fileUrl: undefined });
  } catch (e) { console.error(e); if (req.file?.path) fs.unlink(req.file.path, () => {}); fail(res, 400, "Could not upload payment evidence"); }
});

app.get("/api/payments/:id/evidence/:evidenceId/download", auth, async (req, res) => {
  try {
    const evidence = await prisma.paymentEvidence.findFirst({ where: { id: num(req.params.evidenceId), paymentId: num(req.params.id) }, include: { payment: { include: { payrollRecord: true } } } });
    if (!evidence) return fail(res, 404, "Evidence not found");
    const staff = req.user.role !== Role.EMPLOYEE;
    const paymentAccess = await effectivePermissions(req.user.id, req.user.role);
    if (!staff && (!req.user.employeeId || evidence.payment.payrollRecord.employeeId !== req.user.employeeId)) return fail(res, 403, "You may only view evidence for your own payments");
    if (staff && ![Role.ADMIN, Role.HR].includes(req.user.role) && !["PAYMENT_VIEW", "PAYMENT_INITIATE", "PAYMENT_VERIFY", "PAYMENT_RECONCILE"].some((code) => paymentAccess.includes(code))) return fail(res, 403, "Payment evidence permission required");
    const filePath = path.join(privatePaymentDir, path.basename(evidence.fileUrl));
    if (!fs.existsSync(filePath)) return fail(res, 404, "Evidence file is unavailable");
    res.download(filePath, evidence.fileName);
  } catch { fail(res, 500, "Could not download payment evidence"); }
});

app.post("/api/payments/:id/verify", auth, allow(Role.ADMIN, Role.HR), async (req, res) => {
  try {
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true, evidence: true, batch: { include: { evidence: { where: { isCurrent: true } } } }, initiatedBy: { select: { id: true, role: true } } } });
    if (!payment) return fail(res, 404, "Payment not found");
    if (payment.initiatedById === req.user.id) return fail(res, 403, "The person who initiated a payment cannot verify it");
    if (!canVerifyPayment({ initiatedById: payment.initiatedById, initiatorRole: payment.initiatedBy?.role, verifierId: req.user.id, verifierRole: req.user.role })) return fail(res, 403, "The payment initiator cannot verify their own payment. An independent Admin or HR reviewer is required.");
    if (![Role.ADMIN, Role.HR].includes(req.user.role)) return fail(res, 403, "Only Admin or HR may verify employer payment evidence.");
    if (![PaymentStatus.PROCESSING, PaymentStatus.EVIDENCE_SUBMITTED].includes(payment.status)) return fail(res, 409, "This payment cannot be verified in its current state");
    const hasEmployerEvidence = payment.evidence.some((item) => item.evidenceType === "EMPLOYER" && item.isCurrent) || payment.batch?.evidence?.some((item) => item.isCurrent);
    const hasStructuredCashRecord = payment.method === PaymentMethod.CASH && Boolean(payment.cashDisbursement);
    if (!hasEmployerEvidence && !hasStructuredCashRecord) return fail(res, 400, "Upload individual/shared employer evidence or record the structured cash handover before independent verification.");
    const verificationNote = String(req.body.note || "").trim();
    const checklist = validatePaymentVerificationChecks(req.body.checks, verificationNote);
    if (!checklist.ok) return fail(res, 400, checklist.message);
    const checks = checklist.checks;
    const updated = await prisma.$transaction(async (tx) => {
      const currentEvidence = await tx.paymentEvidence.findFirst({ where: { paymentId: payment.id, evidenceType: "EMPLOYER", isCurrent: true }, select: { id: true } });
      const currentBatchEvidence = payment.batchId ? await tx.paymentBatchEvidence.findFirst({ where: { batchId: payment.batchId, isCurrent: true }, select: { id: true } }) : null;
      if (!currentEvidence && !currentBatchEvidence && !(payment.method === PaymentMethod.CASH && payment.cashDisbursement)) throw new Error("Current individual/shared employer evidence or structured cash handover is required before verification.");
      const changed = await tx.paymentRecord.updateMany({ where: { id: payment.id, status: payment.status, verifiedById: null }, data: { status: PaymentStatus.VERIFIED, verifiedById: req.user.id, verifiedAt: new Date(), verificationChecks: checks.length ? checks : undefined, verificationNote: verificationNote || null } });
      if (changed.count !== 1) throw new Error("Another reviewer has already verified or changed this payment. Refresh the ledger.");
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorId: req.user.id, action: "PAYMENT_VERIFIED", fromStatus: payment.status, toStatus: PaymentStatus.VERIFIED, details: { verificationNote: verificationNote || null, verificationChecks: checks, evidenceId: currentEvidence?.id || null, batchEvidenceId: currentBatchEvidence?.id || null } } });
      return tx.paymentRecord.findUnique({ where: { id: payment.id } });
    }, { isolationLevel: "Serializable" });
    await refreshPayrollPaymentStatus(payment.payrollRecord.periodId);
    await notify(payment.payrollRecord.employeeId ? (await prisma.user.findUnique({ where: { employeeId: payment.payrollRecord.employeeId }, select: { id: true } }))?.id : null, "Salary payment verified", "Your salary payment evidence has been verified. Upload your receipt evidence and confirm receipt, or report a problem if you did not receive it.", "PAYMENT").catch(() => {});
    await audit(req, "PAYMENT_VERIFIED", "PAYMENT", payment.id, { amount: String(payment.amount) });
    res.json(updated);
  } catch (e) { console.error(e); fail(res, 400, "Could not verify payment"); }
});

app.post("/api/payments/:id/confirm", auth, async (req, res) => {
  try {
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true, evidence: true } });
    if (!payment || !req.user.employeeId || payment.payrollRecord.employeeId !== req.user.employeeId) return fail(res, 404, "Payment not found for your account");
    if (payment.status !== PaymentStatus.VERIFIED) return fail(res, 409, "Only an independently verified payment can be confirmed");
    if (!payment.evidence.some((item) => item.evidenceType === "EMPLOYEE_RECEIPT" && item.isCurrent && item.uploadedById === req.user.id)) return fail(res, 400, "Upload your receipt evidence before confirming payment receipt.");
    const confirmedStatus = PaymentStatus.EMPLOYEE_CONFIRMED;
    const updated = await prisma.$transaction(async (tx) => {
      const currentReceipt = await tx.paymentEvidence.findFirst({ where: { paymentId: payment.id, evidenceType: "EMPLOYEE_RECEIPT", isCurrent: true, uploadedById: req.user.id }, select: { id: true } });
      if (!currentReceipt) throw new Error("Your current receipt evidence is missing. Upload it again before confirming.");
      const changed = await tx.paymentRecord.updateMany({ where: { id: payment.id, status: PaymentStatus.VERIFIED, confirmedById: null }, data: { status: confirmedStatus, confirmedById: req.user.id, employeeConfirmedAt: new Date() } });
      if (changed.count !== 1) throw new Error("This payment was already confirmed or changed. Refresh your payment history.");
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorId: req.user.id, action: "EMPLOYEE_CONFIRMED_RECEIPT", fromStatus: payment.status, toStatus: confirmedStatus, details: { receiptEvidenceId: currentReceipt.id } } });
      return tx.paymentRecord.findUnique({ where: { id: payment.id } });
    }, { isolationLevel: "Serializable" });
    await refreshPayrollPaymentStatus(payment.payrollRecord.periodId);
    const payrollUsers = await prisma.user.findMany({ where: { role: { in: [Role.PAYROLL_MANAGER, Role.ADMIN, Role.HR] }, isActive: true }, select: { id: true } });
    await Promise.all(payrollUsers.map((u) => notify(u.id, "Payment fully approved", `Employee ${req.user.employeeId} confirmed receipt with evidence for payment #${payment.id}. The payment is now fully approved.`, "PAYMENT")));
    await audit(req, "EMPLOYEE_CONFIRMED_PAYMENT", "PAYMENT", payment.id, {});
    res.json(updated);
  } catch (error) { console.error("Employee payment confirmation failed:", error); fail(res, 400, error.message || "Could not confirm payment"); }
});

app.post("/api/payments/:id/dispute", auth, async (req, res) => {
  try {
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true } });
    const reason = String(req.body.reason || "").trim();
    if (!payment || !req.user.employeeId || payment.payrollRecord.employeeId !== req.user.employeeId) return fail(res, 404, "Payment not found for your account");
    if (reason.length < 8) return fail(res, 400, "Please explain the payment issue (at least 8 characters)");
    if ([PaymentStatus.FAILED, PaymentStatus.REVERSED, PaymentStatus.DISPUTED].includes(payment.status)) return fail(res, 409, "This payment cannot be disputed in its current state");
    const updated = await prisma.$transaction(async (tx) => {
      const p = await tx.paymentRecord.update({ where: { id: payment.id }, data: { status: PaymentStatus.DISPUTED, events: { create: { actorId: req.user.id, action: "EMPLOYEE_DISPUTED_PAYMENT", fromStatus: payment.status, toStatus: PaymentStatus.DISPUTED, details: { reason } } } } });
      await tx.paymentDispute.create({ data: { paymentId: payment.id, employeeId: req.user.employeeId, reason } });
      return p;
    });
    await refreshPayrollPaymentStatus(payment.payrollRecord.periodId);
    const reviewers = await prisma.user.findMany({ where: { role: { in: [Role.HR, Role.ADMIN] }, isActive: true }, select: { id: true, role: true } });
    await Promise.all(reviewers.map(async (reviewer) => { if (reviewer.role === Role.ADMIN || await hasPermission(reviewer.id, reviewer.role, "PAYMENT_VERIFY")) await notify(reviewer.id, "Employee disputed salary payment", `An employee reported non-receipt for payment #${payment.id}. Investigation is required.`, "PAYMENT_DISPUTE"); }));
    await audit(req, "PAYMENT_DISPUTED", "PAYMENT", payment.id, { reason });
    res.status(201).json(updated);
  } catch { fail(res, 400, "Could not submit payment dispute"); }
});

app.post("/api/payments/:id/reverse", auth, async (req, res) => {
  try {
    if (!canAuthorizePaymentReversal(req.user.role)) return fail(res, 403, "Only Admin may authorize a payment reversal.");
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true } });
    if (!payment) return fail(res, 404, "Payment not found");
    if (payment.initiatedById === req.user.id) return fail(res, 403, "The payment initiator cannot approve its reversal");
    if (!canReversePayment(payment.status)) return fail(res, 409, "Only a verified, settled or disputed payment can be reversed");
    const reason = String(req.body.reason || "").trim();
    const reversalReference = String(req.body.reversalReference || "").trim();
    if (reason.length < 10) return fail(res, 400, "A reversal reason of at least 10 characters is required");
    if (payment.status === PaymentStatus.RECONCILED && !reversalReference) return fail(res, 400, "Provide the bank reversal reference for a reconciled payment");
    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.paymentRecord.findUnique({ where: { id: payment.id } });
      if (!current || current.status !== payment.status) throw new Error("Payment status changed; refresh and try again");
      const result = await tx.paymentRecord.update({ where: { id: payment.id }, data: {
        status: PaymentStatus.REVERSED,
        events: { create: { actorId: req.user.id, action: "PAYMENT_REVERSED", fromStatus: payment.status, toStatus: PaymentStatus.REVERSED, details: { reason, reversalReference: reversalReference || null, originalTransactionRef: payment.transactionRef } } },
      } });
      if (payment.status === PaymentStatus.DISPUTED) await tx.paymentDispute.updateMany({ where: { paymentId: payment.id, status: "OPEN" }, data: { status: "RESOLVED", resolution: `REVERSED: ${reason}`, reviewedById: req.user.id, reviewedAt: new Date() } });
      return result;
    });
    await refreshPayrollPaymentStatus(payment.payrollRecord.periodId);
    await audit(req, "PAYMENT_REVERSED", "PAYMENT", payment.id, { reason, reversalReference: reversalReference || null });
    res.json({ ...updated, replacementCanBeInitiated: true, message: "Original payment retained as reversed. Its outstanding balance is available for a separately recorded replacement payment." });
  } catch (e) { console.error(e); fail(res, 409, e.message || "Could not reverse payment"); }
});

app.patch("/api/payments/:id/reference", auth, async (req, res) => {
  try {
    if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role)) return fail(res, 403, "Only the payment initiator or Admin may update a transaction reference.");
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true } });
    if (!payment) return fail(res, 404, "Payment not found");
    if (payment.initiatedById !== req.user.id && req.user.role !== Role.ADMIN) return fail(res, 403, "Only the original payment initiator or Admin may update this reference.");
    if (!canEditPaymentReference(payment.status)) return fail(res, 409, "References are locked after employee confirmation, reconciliation, failure or reversal.");
    const transactionRef = String(req.body.transactionRef || "").trim();
    if (transactionRef.length > 120) return fail(res, 400, "Transaction reference must be 120 characters or fewer.");
    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.paymentRecord.findUnique({ where: { id: payment.id } });
      const changed = await tx.paymentRecord.updateMany({ where: { id: payment.id, transactionRef: current.transactionRef, status: payment.status }, data: { transactionRef: transactionRef || null } });
      if (changed.count !== 1) throw new Error("Payment reference changed concurrently. Refresh and retry.");
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorId: req.user.id, action: "PAYMENT_REFERENCE_UPDATED", details: { previousReference: current.transactionRef, newReference: transactionRef || null } } });
      return tx.paymentRecord.findUnique({ where: { id: payment.id } });
    });
    await audit(req, "PAYMENT_REFERENCE_UPDATED", "PAYMENT", payment.id, { previousReference: payment.transactionRef, newReference: transactionRef || null });
    res.json(updated);
  } catch (e) { fail(res, 409, e.message || "Could not update payment reference"); }
});

app.post("/api/payments/:id/cash-disbursement", auth, async (req, res) => {
  try {
    if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role)) return fail(res, 403, "Only the payment initiator or authorized Admin may record employer cash disbursement.");
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) } });
    if (!payment || payment.method !== PaymentMethod.CASH) return fail(res, 404, "Cash payment not found");
    if (payment.initiatedById !== req.user.id) return fail(res, 403, "Only the payment initiator may record cash disbursement.");
    if (![PaymentStatus.PROCESSING, PaymentStatus.EVIDENCE_SUBMITTED].includes(payment.status)) return fail(res, 409, "Cash disbursement details can only be recorded before verification.");
    const { date, recipient, handedOverBy, witness, voucherReference } = req.body || {};
    const amount = Number(req.body.amount);
    const dateCheck = date ? parseStrictDate(date, "Cash handover date") : { valid: false };
    if (!dateCheck.valid || !recipient?.trim?.() || !handedOverBy?.trim?.() || !Number.isFinite(amount) || amount <= 0 || Math.abs(amount - Number(payment.amount)) > 0.009) return fail(res, 400, "Provide a valid date, exact payment amount, recipient and person handing over cash.");
    const details = { date: String(date), amount, recipient: String(recipient).trim(), handedOverBy: String(handedOverBy).trim(), witness: String(witness || "").trim() || null, voucherReference: String(voucherReference || "").trim() || null, employerDeclaredHandedOver: true };
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.paymentRecord.update({ where: { id: payment.id }, data: { cashDisbursement: details } });
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorId: req.user.id, action: "CASH_DISBURSEMENT_RECORDED", details } });
      return row;
    });
    await audit(req, "CASH_DISBURSEMENT_RECORDED", "PAYMENT", payment.id, details);
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not record cash disbursement"); }
});

app.post("/api/payments/:id/cash-acknowledgment", auth, async (req, res) => {
  try {
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true } });
    if (!payment || payment.method !== PaymentMethod.CASH || req.user.role !== Role.EMPLOYEE || !req.user.employeeId || payment.payrollRecord.employeeId !== req.user.employeeId) return fail(res, 404, "Cash payment not found for your account");
    if (payment.status !== PaymentStatus.VERIFIED) return fail(res, 409, "Employer evidence must be independently verified before employee acknowledgment.");
    const { receivedAt, amount, acknowledgment } = req.body || {};
    const receivedAmount = Number(amount);
    if (!receivedAt || !Number.isFinite(receivedAmount) || Math.abs(receivedAmount - Number(payment.amount)) > 0.009 || acknowledgment !== true) return fail(res, 400, "Confirm the exact amount and acknowledge that cash was physically received.");
    const details = { receivedAt: String(receivedAt), amount: receivedAmount, acknowledgedByEmployeeId: req.user.employeeId, acknowledgment: true, employeeDeclaration: true };
    const updated = await prisma.$transaction(async (tx) => {
      const changed = await tx.paymentRecord.updateMany({ where: { id: payment.id, status: PaymentStatus.VERIFIED, confirmedById: null }, data: { cashAcknowledgment: details, status: PaymentStatus.EMPLOYEE_CONFIRMED, confirmedById: req.user.id, employeeConfirmedAt: new Date() } });
      if (changed.count !== 1) throw new Error("Payment was already acknowledged or changed.");
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorId: req.user.id, action: "EMPLOYEE_CASH_ACKNOWLEDGED", fromStatus: PaymentStatus.VERIFIED, toStatus: PaymentStatus.EMPLOYEE_CONFIRMED, details } });
      return tx.paymentRecord.findUnique({ where: { id: payment.id } });
    }, { isolationLevel: "Serializable" });
    await refreshPayrollPaymentStatus(payment.payrollRecord.periodId);
    await audit(req, "EMPLOYEE_CASH_ACKNOWLEDGED", "PAYMENT", payment.id, details);
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not acknowledge cash receipt"); }
});

app.post("/api/payments/:id/reconcile", auth, permission("PAYMENT_RECONCILE"), async (req, res) => {
  try {
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true } });
    if (!payment) return fail(res, 404, "Payment not found");
    if (!canReconcilePayment(payment.status)) return fail(res, 409, "Employee receipt confirmation is required before bank reconciliation");
    const bankReference = String(req.body.bankReference || "").trim();
    if (!bankReference) return fail(res, 400, "A bank statement reference is required for reconciliation");
    const duplicateReference = await prisma.paymentRecord.findFirst({ where: { id: { not: payment.id }, OR: [{ transactionRef: bankReference }, { reconciliationReference: bankReference }], status: { in: [PaymentStatus.VERIFIED, PaymentStatus.EMPLOYEE_CONFIRMED, PaymentStatus.RECONCILED] } }, select: { id: true } });
    if (duplicateReference) return fail(res, 409, "This bank statement reference is already attached to another settled payment");
    if (Number(payment.amount) <= 0) return fail(res, 409, "A non-positive payment cannot be reconciled");
    const updated = await prisma.paymentRecord.update({ where: { id: payment.id }, data: { status: PaymentStatus.RECONCILED, reconciledAt: new Date(), reconciledById: req.user.id, reconciliationReference: bankReference, events: { create: { actorId: req.user.id, action: "PAYMENT_RECONCILED", fromStatus: payment.status, toStatus: PaymentStatus.RECONCILED, details: { reconciliationReference: bankReference } } } } });
    await refreshPayrollPaymentStatus(payment.payrollRecord.periodId);
    await audit(req, "PAYMENT_RECONCILED", "PAYMENT", payment.id, { bankReference });
    res.json(updated);
  } catch { fail(res, 400, "Could not reconcile payment"); }
});

app.post("/api/payments/:id/disputes/:disputeId/resolve", auth, permission("PAYMENT_VERIFY"), async (req, res) => {
  try {
    const dispute = await prisma.paymentDispute.findFirst({ where: { id: num(req.params.disputeId), paymentId: num(req.params.id) }, include: { payment: { include: { payrollRecord: true } } } });
    if (!dispute || dispute.status !== "OPEN") return fail(res, 404, "Open payment dispute not found");
    const resolution = String(req.body.resolution || "").trim();
    const outcome = String(req.body.outcome || "").toUpperCase();
    if (resolution.length < 8 || !["PAYMENT_CONFIRMED", "PAYMENT_FAILED", "REPLACEMENT_REQUIRED"].includes(outcome)) return fail(res, 400, "Provide an investigation note and valid outcome");
    const nextStatus = disputeOutcomeStatus(outcome);
    await prisma.$transaction([
      prisma.paymentDispute.update({ where: { id: dispute.id }, data: { status: "RESOLVED", resolution: `${outcome}: ${resolution}`, reviewedById: req.user.id, reviewedAt: new Date() } }),
      prisma.paymentRecord.update({ where: { id: dispute.paymentId }, data: { status: nextStatus, ...(outcome === "PAYMENT_CONFIRMED" ? { verifiedById: req.user.id, verifiedAt: new Date() } : {}), events: { create: { actorId: req.user.id, action: "PAYMENT_DISPUTE_RESOLVED", fromStatus: PaymentStatus.DISPUTED, toStatus: nextStatus, details: { outcome, resolution } } } } }),
    ]);
    await refreshPayrollPaymentStatus(dispute.payment.payrollRecord.periodId);
    await audit(req, "PAYMENT_DISPUTE_RESOLVED", "PAYMENT", dispute.paymentId, { outcome, resolution });
    res.json({ ok: true, status: nextStatus });
  } catch { fail(res, 400, "Could not resolve payment dispute"); }
});

app.post(
  "/api/payroll/:id/lock",
  auth,
  permission("PAYROLL_LOCK"),
  async (req, res) => {
    try {
      const p = await prisma.payrollPeriod.findUnique({
        where: {
          id: num(req.params.id),
        },
      });

      if (!p || p.status !== PayrollStatus.PAID) {
        return fail(res, 400, "Only paid payroll can be locked");
      }

      const x = await prisma.payrollPeriod.update({
        where: {
          id: p.id,
        },
        data: {
          status: PayrollStatus.LOCKED,
          lockedAt: new Date(),
        },
      });

      await audit(req, "LOCK", "PAYROLL", p.id, {});

      res.json(x);
    } catch {
      fail(res, 400, "Could not lock payroll");
    }
  },
);

/* =========================================================
   PAYSLIPS
========================================================= */

app.get("/api/payslips/:id", auth, permission("PAYSLIP_VIEW"), async (req, res) => {
  try {
    const p = await prisma.payslip.findUnique({
      where: {
        id: num(req.params.id),
      },
      include: {
        payrollRecord: {
          include: {
            employee: {
              include: {
                department: true,
                designation: true,
                branch: true,
              },
            },
            period: true,
            adjustments: { where: { status: "APPROVED" }, orderBy: { approvedAt: "asc" } },
            deductionLines: true,
          },
        },
      },
    });

    if (!p) {
      return fail(res, 404, "Payslip not found");
    }

    if (
      req.user.role === Role.EMPLOYEE &&
      !isEmployee(req, p.payrollRecord.employeeId)
    ) {
      return fail(res, 403, "Own payslip only");
    }

    res.json(p);
  } catch {
    fail(res, 500, "Could not load payslip");
  }
});

async function sendPayslipPdf(res, record, company) {
  const employee = record.employee || {};
  const period = record.period || {};
  const currency = company?.currency || "NPR";
  const fmt = (value) => `${currency} ${formatNepalNumber(value, 2)}`;
  const doc = new PDFDocument({ size: "A4", margin: 42, info: { Title: "Employee Payslip", Author: company?.companyName || "PayrollPro" } });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="payslip-${employee.employeeCode || record.id}-${period.year || ""}-${String(period.month || "").padStart(2, "0")}.pdf"`);
  doc.pipe(res);

  const logoPath = company?.logoUrl?.startsWith("/uploads/") ? path.join(uploadDir, path.basename(company.logoUrl)) : null;
  const hasLogo = logoPath && fs.existsSync(logoPath);
  if (hasLogo) {
    try {
      doc.save();
      doc.opacity(0.055).image(logoPath, 145, 255, { fit: [280, 280], align: "center", valign: "center" });
      doc.restore();
    } catch (e) { console.warn("Payslip watermark logo could not be rendered:", e.message); }
  }

  const left = 42;
  const right = 553;
  doc.roundedRect(left, 38, right - left, 105, 12).fill("#10243e");
  if (hasLogo) {
    try { doc.image(logoPath, 58, 58, { fit: [54, 54] }); } catch {}
  } else {
    doc.roundedRect(58, 58, 48, 48, 10).fill("#2563eb");
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(18).text("P", 58, 72, { width: 48, align: "center" });
  }
  const brandX = hasLogo ? 125 : 120;
  doc.fillColor("#9cc5ff").font("Helvetica-Bold").fontSize(8).text("PAYROLLPRO · PAYSLIP", brandX, 57, { characterSpacing: 1.2 });
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(18).text(company?.companyName || "PayrollPro", brandX, 72, { width: 270 });
  doc.fillColor("#cbd5e1").font("Helvetica").fontSize(8).text([company?.address, company?.phone, company?.email].filter(Boolean).join("  ·  ") || "Enterprise HR & Payroll Management", brandX, 99, { width: 330 });
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(13).text(`${period.year || ""}-${String(period.month || "").padStart(2, "0")}`, 430, 72, { width: 105, align: "right" });
  doc.fillColor("#cbd5e1").font("Helvetica").fontSize(8).text("PAY PERIOD", 430, 57, { width: 105, align: "right" });

  let y = 164;
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(11).text("EMPLOYEE DETAILS", left, y);
  y += 20;
  doc.roundedRect(left, y, right - left, 74, 8).fillAndStroke("#f8fafc", "#e2e8f0");
  const meta = [
    ["EMPLOYEE", `${employee.firstName || ""} ${employee.lastName || ""}`.trim() || "—"],
    ["EMPLOYEE CODE", employee.employeeCode || "—"],
    ["DEPARTMENT", employee.department?.name || "—"],
    ["DESIGNATION", employee.designation?.title || "—"],
    ["BRANCH", employee.branch?.name || "—"],
    ["REFERENCE", `PP-${period.year || ""}${String(period.month || "").padStart(2, "0")}-${record.id}`],
  ];
  meta.forEach(([label, value], i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const x = left + 14 + col * 170;
    const yy = y + 13 + row * 33;
    doc.fillColor("#64748b").font("Helvetica-Bold").fontSize(6.5).text(label, x, yy);
    doc.fillColor("#0f172a").font("Helvetica").fontSize(8.5).text(value, x, yy + 10, { width: 155, ellipsis: true });
  });
  y += 95;

  const postApprovalImpact = (record.adjustments || []).reduce((sum, item) => sum + Number(item.impactAmount || 0), 0);
  const adjustedNetPayable = Math.max(0, Number(record.net) + postApprovalImpact);
  const earnings = [["Basic salary", record.basic], ["Allowances", record.allowances], ["Overtime", record.overtime], ["Adjustment (credit)", Math.max(0, Number(record.adjustment || 0))], ["Post-approval adjustment (credit)", Math.max(0, postApprovalImpact)]];
  const deductions = [["Unpaid leave", record.unpaidLeaveDeduction], ["Employee SSF", record.employeeSSF], ["Employee PF", record.employeePF], ["Tax", record.tax], ["Other deductions", record.otherDeductions], ["Adjustment (debit)", Math.max(0, -Number(record.adjustment || 0))], ["Post-approval adjustment (debit)", Math.max(0, -postApprovalImpact)]];
  const drawColumn = (x, width, title, rows, totalLabel, total, accent) => {
    doc.roundedRect(x, y, width, 25, 6).fill(accent ? "#eaf2ff" : "#f1f5f9");
    doc.fillColor(accent ? "#1d4ed8" : "#334155").font("Helvetica-Bold").fontSize(8).text(title, x + 10, y + 8);
    let yy = y + 36;
    rows.forEach(([label, value]) => {
      doc.fillColor("#475569").font("Helvetica").fontSize(8).text(label, x + 10, yy, { width: width - 110 });
      doc.fillColor("#0f172a").font("Helvetica").fontSize(8).text(fmt(value), x + width - 100, yy, { width: 90, align: "right" });
      yy += 24;
      doc.moveTo(x + 10, yy - 7).lineTo(x + width - 10, yy - 7).strokeColor("#e2e8f0").lineWidth(0.5).stroke();
    });
    doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(8).text(totalLabel, x + 10, yy + 1, { width: width - 110 });
    doc.text(fmt(total), x + width - 100, yy + 1, { width: 90, align: "right" });
  };
  const colGap = 14;
  const colWidth = (right - left - colGap) / 2;
  drawColumn(left, colWidth, "EARNINGS", earnings, "TOTAL EARNINGS", earnings.reduce((sum, [, value]) => sum + Number(value || 0), 0), true);
  drawColumn(left + colWidth + colGap, colWidth, "DEDUCTIONS", deductions, "TOTAL DEDUCTIONS", deductions.reduce((sum, [, value]) => sum + Number(value || 0), 0), false);

  const netY = y + 218;
  doc.roundedRect(left, netY, right - left, 62, 9).fill("#10243e");
  doc.fillColor("#9cc5ff").font("Helvetica-Bold").fontSize(8).text("NET PAY", left + 16, netY + 13, { characterSpacing: 1 });
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(22).text(fmt(adjustedNetPayable), left + 16, netY + 27, { width: right - left - 32, align: "right" });

  const footerY = netY + 82;
  doc.moveTo(left, footerY).lineTo(right, footerY).strokeColor("#e2e8f0").stroke();
  doc.fillColor("#64748b").font("Helvetica").fontSize(7).text(company?.payslipFooter || "This is a computer-generated payslip. Please contact HR if you notice any discrepancy.", left, footerY + 12, { width: 350 });
  if (company?.payslipSignature) doc.fillColor("#334155").font("Helvetica-Bold").fontSize(8).text(company.payslipSignature, 410, footerY + 12, { width: 143, align: "right" });
  doc.fillColor("#94a3b8").font("Helvetica").fontSize(7).text(`Generated ${new Date().toLocaleDateString()} · Confidential`, left, footerY + 39, { width: right - left, align: "right" });
  doc.end();
}

app.get("/api/payroll-statements/pdf", auth, permission("PAYSLIP_VIEW"), async (req, res) => {
  try {
    const from = new Date(`${String(req.query.from || "").slice(0, 10)}T00:00:00.000Z`);
    const to = new Date(`${String(req.query.to || "").slice(0, 10)}T23:59:59.999Z`);
    if (!req.query.from || !req.query.to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return fail(res, 400, "A valid custom date range is required");
    const allowedSections = new Set(["salary", "tax", "ssf", "pf", "other", "payments"]);
    const requested = String(req.query.sections || "salary,tax,ssf,pf,other,payments").split(",").map((x) => x.trim()).filter((x) => allowedSections.has(x));
    if (!requested.length) return fail(res, 400, "Select at least one statement section");
    if (req.query.recorded !== "recorded") return fail(res, 400, "Only recorded payroll entries are supported in this statement configuration");

    const employeeId = req.user.role === Role.EMPLOYEE ? req.user.employeeId : (req.query.employeeId ? num(req.query.employeeId) : undefined);
    if (req.user.role === Role.EMPLOYEE && !employeeId) return fail(res, 403, "Employee account is not linked to an employee record");
    if (req.user.role !== Role.EMPLOYEE && req.query.employeeId && ![Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER].includes(req.user.role)) return fail(res, 403, "Not authorized to select another employee");

    const records = await prisma.payrollRecord.findMany({
      where: {
        ...(employeeId ? { employeeId } : {}),
        period: { is: { status: { in: [PayrollStatus.PROCESSED, PayrollStatus.HR_APPROVED, PayrollStatus.ADMIN_APPROVED, PayrollStatus.PAID, PayrollStatus.LOCKED] } } },
      },
      include: { employee: { include: { department: true, designation: true, branch: true } }, period: true, payments: { orderBy: { paymentDate: "asc" } }, contributions: { include: { deposits: true } }, adjustments: { where: { status: "APPROVED" }, orderBy: { approvedAt: "asc" } } },
      orderBy: [{ employeeId: "asc" }, { period: { year: "asc" } }, { period: { month: "asc" } }],
    });
    const selected = records.filter((r) => { const d = new Date(Date.UTC(r.period.year, r.period.month - 1, 1)); return d >= new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1)) && d <= new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1)); });
    if (!selected.length) return fail(res, 404, "No recorded payroll entries exist in the selected date range");

    const company = await prisma.companyProfile.findUnique({ where: { id: 1 } });
    const currency = company?.currency || "NPR";
    const fmt = (v) => `${currency} ${formatNepalNumber(v, 2)}`;
    const doc = new PDFDocument({ size: "A4", margin: 42, bufferPages: true, info: { Title: "Payroll History & Contributions Statement", Author: company?.companyName || "PayrollPro" } });
    const first = selected[0].employee;
    const filename = `payroll-statement-${first?.employeeCode || "company"}-${req.query.from}-${req.query.to}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    doc.pipe(res);
    doc.fillColor("#10243e").font("Helvetica-Bold").fontSize(17).text(company?.companyName || "PayrollPro");
    doc.fillColor("#334155").fontSize(12).text("Salary History & Contributions Statement");
    doc.fillColor("#64748b").font("Helvetica").fontSize(9).text(`Custom period: ${req.query.from} to ${req.query.to} · Display: recorded entries only`);
    doc.moveDown();
    const sections = {
      salary: [ ["Basic salary", "basic"], ["Allowances", "allowances"], ["Overtime", "overtime"], ["Gross earnings", "gross"], ["Original net salary", "net"] ],
      tax: [["Income tax withheld", "tax"]],
      ssf: [["Employee SSF", "employeeSSF"], ["Employer SSF", "employerSSF"]],
      pf: [["Employee PF / EPF", "employeePF"], ["Employer PF / EPF", "employerPF"]],
      other: [["Other deductions", "otherDeductions"], ["Unpaid leave deduction", "unpaidLeaveDeduction"], ["Adjustments", "adjustment"], ["Other employer contributions", "employerOtherContributions"]],
    };
    let lastEmployee = null;
    for (const record of selected) {
      const emp = record.employee || {};
      const empName = `${emp.firstName || ""} ${emp.lastName || ""}`.trim();
      if (lastEmployee !== record.employeeId) {
        if (lastEmployee !== null) doc.addPage();
        lastEmployee = record.employeeId;
        doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(11).text(`${empName} · ${emp.employeeCode || ""}`);
        doc.fillColor("#64748b").font("Helvetica").fontSize(8).text([emp.department?.name, emp.designation?.title, emp.branch?.name].filter(Boolean).join(" · ") || "Employee record");
        doc.moveDown(0.5);
      }
      if (doc.y > 700) doc.addPage();
      doc.fillColor("#1d4ed8").font("Helvetica-Bold").fontSize(10).text(`Payroll period ${record.period.year}-${String(record.period.month).padStart(2, "0")}`);
      doc.fillColor("#475569").font("Helvetica").fontSize(8).text(`Payroll record #${record.id} · ${record.period.status}`);
      doc.moveDown(0.3);
      for (const section of requested.filter((x) => x !== "payments")) {
        for (const [label, field] of sections[section] || []) {
          doc.fillColor("#334155").font("Helvetica").fontSize(8).text(label, 54, doc.y, { continued: true, width: 330 });
          doc.fillColor("#0f172a").font("Helvetica-Bold").text(fmt(record[field]), { align: "right" });
        }
      }
      const postApprovalImpact = (record.adjustments || []).reduce((sum, item) => sum + Number(item.impactAmount || 0), 0);
      if (postApprovalImpact !== 0 && requested.includes("other")) {
        doc.fillColor("#334155").font("Helvetica").fontSize(8).text("Approved post-approval adjustments (net impact)", 54, doc.y, { continued: true, width: 330 });
        doc.fillColor("#0f172a").font("Helvetica-Bold").text(fmt(postApprovalImpact), { align: "right" });
      }
      if (requested.includes("salary")) {
        doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(9).text(`Adjusted net payable: ${fmt(Math.max(0, Number(record.net) + postApprovalImpact))}`);
      }
      if (requested.includes("ssf") || requested.includes("pf") || requested.includes("other")) {
        const contributionRows = (record.contributions || []).filter((c) => (c.scheme === "SSF" && requested.includes("ssf")) || (c.scheme === "EPF" && requested.includes("pf")) || (c.scheme === "OTHER" && requested.includes("other")));
        if (contributionRows.length) {
          doc.moveDown(0.25); doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(8).text("Contribution deposit tracking");
          for (const c of contributionRows) {
            const deposited = c.deposits.filter((d) => d.status === "DEPOSITED").reduce((sum, d) => sum + Number(d.amount), 0);
            doc.fillColor("#334155").font("Helvetica").fontSize(7).text(`${c.label} · ${c.status} · deposited ${fmt(deposited)} of ${fmt(Number(c.employeeAmount) + Number(c.employerAmount))}`, { width: 510 });
            for (const d of c.deposits) doc.fillColor("#64748b").text(`  ${d.status} · ${d.depositedAt ? new Date(d.depositedAt).toLocaleDateString() : "date not recorded"} · ${d.transactionRef || "no reference"} · ${fmt(d.amount)}`, { width: 510 });
          }
        }
      }
      if (requested.includes("payments")) {
        doc.moveDown(0.3); doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(9).text("Recorded payment transactions");
        if (!record.payments.length) doc.fillColor("#64748b").font("Helvetica").fontSize(8).text("No payment transaction recorded for this payroll period.");
        for (const payment of record.payments) {
          doc.fillColor("#334155").font("Helvetica").fontSize(8).text(`${new Date(payment.paymentDate).toLocaleDateString()} · ${payment.method} · ${payment.status} · ${payment.transactionRef || "No reference"}`, { continued: true, width: 365 });
          doc.fillColor("#0f172a").font("Helvetica-Bold").text(fmt(payment.amount), { align: "right" });
        }
      }
      doc.moveDown(0.7);
    }
    doc.fillColor("#64748b").font("Helvetica").fontSize(7).text("This statement includes persisted payroll records only. Missing/unrecorded items are not represented as zero, and payment initiation is not proof of deposit or reconciliation.", 42, 770, { width: 510, align: "left" });
    doc.end();
  } catch (e) {
    console.error("Payroll history statement:", e);
    if (!res.headersSent) fail(res, 500, "Could not generate payroll statement PDF");
  }
});

app.get("/api/payslips/:id/pdf", auth, permission("PAYSLIP_VIEW"), async (req, res) => {
  try {
    const p = await prisma.payslip.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: { include: { employee: { include: { department: true, designation: true, branch: true } }, period: true, adjustments: { where: { status: "APPROVED" } }, deductionLines: true } } } });
    if (!p) return fail(res, 404, "Payslip not found");
    const record = p.payrollRecord;
    if (req.user.role === Role.EMPLOYEE && !isEmployee(req, record.employeeId)) return fail(res, 403, "Own payslip only");
    const company = await prisma.companyProfile.findUnique({ where: { id: 1 } });
    await sendPayslipPdf(res, record, company);
  } catch (e) {
    console.error("Payslip PDF:", e);
    if (!res.headersSent) fail(res, 500, "Could not generate payslip PDF");
  }
});

app.get("/api/payroll-records/:id/pdf", auth, permission("PAYSLIP_VIEW"), async (req, res) => {
  try {
    const record = await prisma.payrollRecord.findUnique({ where: { id: num(req.params.id) }, include: { employee: { include: { department: true, designation: true, branch: true } }, period: true, adjustments: { where: { status: "APPROVED" } }, deductionLines: true } });
    if (!record) return fail(res, 404, "Payroll record not found");
    if (req.user.role === Role.EMPLOYEE && !isEmployee(req, record.employeeId)) return fail(res, 403, "Own payslip only");
    const company = await prisma.companyProfile.findUnique({ where: { id: 1 } });
    await sendPayslipPdf(res, record, company);
  } catch (e) {
    console.error("Payroll record PDF:", e);
    if (!res.headersSent) fail(res, 500, "Could not generate payslip PDF");
  }
});

/* =========================================================
   STATUTORY CONTRIBUTION LEDGER
========================================================= */
app.get("/api/payroll-contributions", auth, anyPermission("PAYSLIP_VIEW", "PAYROLL_CONFIG_VIEW"), async (req, res) => {
  try {
    const where = { payrollRecord: { is: { period: { is: { status: { in: [PayrollStatus.PROCESSED, PayrollStatus.HR_APPROVED, PayrollStatus.ADMIN_APPROVED, PayrollStatus.PAID, PayrollStatus.LOCKED] } } } } } };
    if (req.user.role === Role.EMPLOYEE) {
      if (!req.user.employeeId) return fail(res, 404, "Employee profile not found");
      where.employeeId = req.user.employeeId;
    } else if (req.query.employeeId) where.employeeId = num(req.query.employeeId);
    const rows = await prisma.payrollContribution.findMany({ where, include: { payrollRecord: { include: { period: true } }, deposits: true }, orderBy: [{ createdAt: "desc" }] });
    res.json(rows);
  } catch (e) { console.error("Contribution ledger:", e); fail(res, 500, "Could not load contribution records"); }
});

app.post("/api/payroll-contributions/:id/deposits", auth, permission("CONTRIBUTION_DEPOSITS_MANAGE"), async (req, res) => {
  try {
    const contribution = await prisma.payrollContribution.findUnique({ where: { id: num(req.params.id) }, include: { deposits: true } });
    if (!contribution) return fail(res, 404, "Contribution record not found");
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999) return fail(res, 400, "Deposit amount must be greater than zero and within the supported limit");
    const transactionRef = String(req.body.transactionRef || "").trim();
    if (transactionRef.length > 120) return fail(res, 400, "Transaction reference must be 120 characters or fewer.");
    if (transactionRef) {
      const duplicateRef = await prisma.contributionDeposit.findFirst({ where: { transactionRef, status: { in: ["PENDING", "DEPOSITED"] } } });
      if (duplicateRef) return fail(res, 409, "This transaction reference has already been used for another contribution deposit.");
    }
    const alreadyAllocated = contribution.deposits.filter((d) => ["DEPOSITED", "PENDING"].includes(d.status)).reduce((sum, d) => sum + Number(d.amount), 0);
    const alreadyDeposited = contribution.deposits.filter((d) => d.status === "DEPOSITED").reduce((sum, d) => sum + Number(d.amount), 0);
    const outstanding = Number(contribution.employeeAmount) + Number(contribution.employerAmount) - alreadyAllocated;
    if (amount > outstanding + 0.005) return fail(res, 400, `Deposit exceeds outstanding contribution amount (NPR ${formatNepalNumber(outstanding, 2)})`);
    const deposited = req.body.status === "DEPOSITED";
    if (deposited && !req.body.depositedAt) return fail(res, 400, "A deposit date is required to mark a contribution as deposited");
    if (deposited) { const dateCheck = parseStrictDate(req.body.depositedAt, "Deposit date"); if (!dateCheck.valid) return fail(res, 400, dateCheck.message); }
    const row = await prisma.contributionDeposit.create({ data: { payrollContributionId: contribution.id, amount, depositedAt: deposited ? dateOnly(req.body.depositedAt) : null, transactionRef: transactionRef || null, authority: String(req.body.authority || "").trim() || null, evidenceUrl: String(req.body.evidenceUrl || "").trim() || null, notes: String(req.body.notes || "").trim() || null, status: deposited ? "DEPOSITED" : "PENDING", recordedById: req.user.id } });
    const totalDeposited = alreadyDeposited + (deposited ? amount : 0);
    const totalDue = Number(contribution.employeeAmount) + Number(contribution.employerAmount);
    const status = totalDeposited >= totalDue - 0.005 ? "DEPOSITED" : totalDeposited > 0 ? "PARTIALLY_DEPOSITED" : "CALCULATED";
    await prisma.payrollContribution.update({ where: { id: contribution.id }, data: { status } });
    await audit(req, "STATUTORY_CONTRIBUTION_DEPOSIT_RECORDED", "PAYROLL_CONTRIBUTION", contribution.id, { amount, status: row.status, transactionRef: row.transactionRef });
    res.status(201).json({ deposit: row, contributionStatus: status });
  } catch (e) { console.error("Contribution deposit:", e); fail(res, 400, e.message || "Could not record deposit"); }
});

app.post("/api/contribution-deposits/:id/confirm", auth, permission("CONTRIBUTION_DEPOSITS_MANAGE"), async (req, res) => {
  try {
    const deposit = await prisma.contributionDeposit.findUnique({ where: { id: num(req.params.id) }, include: { contribution: { include: { deposits: true } } } });
    if (!deposit) return fail(res, 404, "Deposit entry not found");
    if (deposit.status === "DEPOSITED") return fail(res, 409, "This deposit is already confirmed");
    if (!req.body.depositedAt) return fail(res, 400, "Deposit date is required");
    const depositDateCheck = parseStrictDate(req.body.depositedAt, "Deposit date");
    if (!depositDateCheck.valid) return fail(res, 400, depositDateCheck.message);
    const confirmRef = String(req.body.transactionRef || deposit.transactionRef || "").trim();
    if (confirmRef) { const duplicate = await prisma.contributionDeposit.findFirst({ where: { transactionRef: confirmRef, id: { not: deposit.id }, status: { in: ["PENDING", "DEPOSITED"] } } }); if (duplicate) return fail(res, 409, "This transaction reference is already used by another deposit."); }
    const updated = await prisma.contributionDeposit.update({ where: { id: deposit.id }, data: { status: "DEPOSITED", depositedAt: dateOnly(req.body.depositedAt), transactionRef: confirmRef || null, authority: String(req.body.authority || deposit.authority || "").trim() || null, evidenceUrl: String(req.body.evidenceUrl || deposit.evidenceUrl || "").trim() || null } });
    const all = deposit.contribution.deposits.filter((d) => d.id !== deposit.id && d.status === "DEPOSITED").reduce((sum, d) => sum + Number(d.amount), 0) + Number(updated.amount);
    const total = Number(deposit.contribution.employeeAmount) + Number(deposit.contribution.employerAmount);
    const status = all >= total - 0.005 ? "DEPOSITED" : all > 0 ? "PARTIALLY_DEPOSITED" : "DEDUCTED";
    await prisma.payrollContribution.update({ where: { id: deposit.payrollContributionId }, data: { status } });
    await audit(req, "CONTRIBUTION_DEPOSIT_CONFIRMED", "CONTRIBUTION_DEPOSIT", updated.id, { amount: updated.amount, transactionRef: updated.transactionRef });
    res.json({ deposit: updated, contributionStatus: status });
  } catch (e) { fail(res, 400, e.message || "Could not confirm deposit"); }
});

app.delete("/api/statutory/enrollments/:id", auth, permission("SCHEME_ASSIGNMENTS_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.statutoryEnrollment.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Statutory assignment not found");
    if (row.reviewStatus !== "REJECTED" || row.status !== StatutoryEnrollmentStatus.PENDING) {
      return fail(res, 409, "Only rejected, unverified statutory assignment requests can be deleted. Approved, active, pending-review and returned records must follow their controlled workflows.");
    }
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) return fail(res, 400, "Provide a deletion reason of at least five characters.");
    await audit(req, "STATUTORY_ENROLLMENT_REJECTED_REQUEST_DELETED", "STATUTORY_ENROLLMENT", id, {
      employeeId: row.employeeId, scheme: row.scheme, reviewStatus: row.reviewStatus, reason, originalRecord: row,
    });
    await writeStatutoryAudit({ action: "ENROLLMENT_REJECTED_REQUEST_DELETED", scheme: row.scheme, enrollmentId: id, employeeId: row.employeeId, performedById: req.user.id, oldValues: row, newValues: null, reason, req });
    await prisma.statutoryEnrollment.delete({ where: { id } });
    return res.json({ success: true, id, message: "Rejected statutory assignment request deleted. Deletion audit retained." });
  } catch (e) { fail(res, 400, e.message || "Could not delete rejected statutory assignment"); }
});

app.post("/api/statutory/enrollments/:id/return", auth, permission("SCHEME_ASSIGNMENTS_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.statutoryEnrollment.findUnique({ where: { id }, include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } } } });
    if (!row) return fail(res, 404, "Statutory enrollment not found");
    if (row.status !== StatutoryEnrollmentStatus.PENDING || row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted pending assignments can be returned");
    if (isMakerCheckerConflict(req.user.id, [row.recordedById, row.lastEditedById])) return fail(res, 403, "Maker-checker control: the proposer or last editor cannot return this assignment.");
    const returnNotes = String(req.body.returnNotes || "").trim();
    if (returnNotes.length < 5) return fail(res, 400, "Provide correction comments of at least five characters");
    const updated = await prisma.statutoryEnrollment.update({ where: { id }, data: { reviewStatus: "RETURNED", returnedAt: new Date(), returnedById: req.user.id, returnNotes } });
    await audit(req, "STATUTORY_ENROLLMENT_RETURNED", "STATUTORY_ENROLLMENT", id, { returnNotes, proposerId: row.recordedById });
    await writeStatutoryAudit({ action: "ENROLLMENT_RETURNED", scheme: row.scheme, enrollmentId: id, employeeId: row.employeeId, performedById: req.user.id, oldValues: row, newValues: updated, reason: returnNotes, req });
    await notify(row.recordedById, "Statutory scheme assignment returned", `${row.employee.employeeCode} ${row.employee.firstName} ${row.employee.lastName}: ${returnNotes}`, "SCHEME_ASSIGNMENT_RETURNED");
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not return statutory assignment"); }
});

app.post("/api/statutory/enrollments/:id/review", auth, permission("SCHEME_ASSIGNMENTS_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.statutoryEnrollment.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Statutory enrollment not found");
    if (row.status !== StatutoryEnrollmentStatus.PENDING || row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted pending assignments can be reviewed");
    if (isMakerCheckerConflict(req.user.id, [row.recordedById, row.lastEditedById])) return fail(res, 403, "Maker-checker control: the person who created or last edited this assignment cannot verify it.");
    const status = String(req.body.status || "").toUpperCase();
    const reason = String(req.body.reason || "").trim();
    if (status === "REJECT" || status === "REJECTED") {
      if (reason.length < 5) return fail(res, 400, "A rejection reason of at least five characters is required");
      const updated = await prisma.statutoryEnrollment.update({ where: { id }, data: { reviewStatus: "REJECTED", returnNotes: reason, returnedAt: new Date(), returnedById: req.user.id, verifiedById: null, verifiedAt: null } });
      await audit(req, "STATUTORY_ENROLLMENT_REJECTED", "STATUTORY_ENROLLMENT", id, { reason, proposerId: row.recordedById });
      await writeStatutoryAudit({ action: "ENROLLMENT_REJECTED", scheme: row.scheme, enrollmentId: id, employeeId: row.employeeId, performedById: req.user.id, oldValues: row, newValues: updated, reason, req });
      await notify(row.recordedById, "Statutory scheme assignment rejected", `Your ${row.scheme} assignment was rejected: ${reason}`, "SCHEME_ASSIGNMENT_REJECTED");
      return res.json(updated);
    }
    if (![StatutoryEnrollmentStatus.APPLICABLE, StatutoryEnrollmentStatus.NOT_APPLICABLE, StatutoryEnrollmentStatus.EXEMPT, StatutoryEnrollmentStatus.SUSPENDED].includes(status)) return fail(res, 400, "Choose Applicable, Not applicable, Exempt or Suspended");
    if (reason.length < 5) return fail(res, 400, "A review reason of at least five characters is required");
    if (status === StatutoryEnrollmentStatus.APPLICABLE) {
      const otherScheme = row.scheme === StatutoryScheme.SSF ? StatutoryScheme.EPF : StatutoryScheme.SSF;
      const overlap = await prisma.statutoryEnrollment.findFirst({
        where: buildStatutoryOverlapWhere({ employeeId: row.employeeId, scheme: otherScheme, effectiveFrom: row.effectiveFrom, effectiveTo: row.effectiveTo, excludeId: id }),
      });
      if (overlap) return fail(res, 409, `This employee already has an overlapping ${otherScheme} assignment.`);
    }
    const updated = await prisma.statutoryEnrollment.update({ where: { id }, data: { status, reason, verifiedById: req.user.id, verifiedAt: new Date(), reviewStatus: "VERIFIED" } });
    await audit(req, "STATUTORY_ENROLLMENT_INDEPENDENTLY_REVIEWED", "STATUTORY_ENROLLMENT", id, { status, reason, recordedById: row.recordedById });
    await writeStatutoryAudit({ action: "ENROLLMENT_REVIEWED", scheme: row.scheme, enrollmentId: id, employeeId: row.employeeId, performedById: req.user.id, oldValues: row, newValues: updated, reason, req });
    await notify(row.recordedById, "Statutory scheme assignment reviewed", `Your ${row.scheme} assignment was reviewed and marked ${status}. ${reason}`, "SCHEME_ASSIGNMENT_REVIEWED");
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not review statutory enrollment"); }
});

app.get("/api/other-employer-contribution-rules", auth, permission("PAYROLL_CONFIG_VIEW"), async (_req, res) => {
  try { res.json(await prisma.otherEmployerContributionRule.findMany({ orderBy: [{ name: "asc" }, { version: "desc" }] })); }
  catch (e) { fail(res, 500, "Could not load employer contribution rules"); }
});

app.post("/api/other-employer-contribution-rules", auth, permission("EMPLOYER_CONTRIBUTIONS_MANAGE"), async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const calculation = String(req.body.calculation || "PERCENTAGE").toUpperCase();
    const baseType = String(req.body.baseType || "BASIC").toUpperCase();
    const effectiveDateCheck = parseStrictDate(req.body.effectiveFrom, "Effective from");
    if (!effectiveDateCheck.valid) return fail(res, 400, effectiveDateCheck.message);
    const effectiveFrom = dateOnly(req.body.effectiveFrom);
    const effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
    if (effectiveTo && effectiveTo <= effectiveFrom) return fail(res, 400, "Effective end date must be after effective start date.");
    const authority = String(req.body.authority || "").trim();
    const sourceUrl = String(req.body.sourceUrl || "").trim();
    const sourceReference = String(req.body.sourceReference || "").trim();
    if (!name || !["PERCENTAGE", "FIXED_MONTHLY"].includes(calculation) || !["BASIC", "ALLOWANCES", "GROSS"].includes(baseType) || !effectiveFrom || !authority || (!sourceUrl && !sourceReference)) return fail(res, 400, "Name, calculation type, effective date, authority and an official URL or internal policy reference are required");
    const rate = calculation === "PERCENTAGE" ? Number(req.body.rate) : null;
    const fixedAmount = calculation === "FIXED_MONTHLY" ? Number(req.body.fixedAmount) : null;
    if (calculation === "PERCENTAGE" && (!Number.isFinite(rate) || rate < 0 || rate > 100)) return fail(res, 400, "Rate must be between 0 and 100 percent");
    if (calculation === "FIXED_MONTHLY" && (!Number.isFinite(fixedAmount) || fixedAmount <= 0 || fixedAmount > 999999999999)) return fail(res, 400, "Fixed monthly amount must be positive and within the supported limit");
    if (sourceUrl && !/^https:\/\//i.test(sourceUrl)) return fail(res, 400, "Source URL must use HTTPS");
    const version = (await prisma.otherEmployerContributionRule.aggregate({ where: { name }, _max: { version: true } }))._max.version || 0;
    const row = await prisma.otherEmployerContributionRule.create({ data: { name, calculation, baseType, rate, fixedAmount, effectiveFrom, effectiveTo, authority, sourceUrl: sourceUrl || null, sourceReference: sourceReference || null, version: version + 1, isActive: false, isVerified: false, createdById: req.user.id } });
    await audit(req, "OTHER_EMPLOYER_CONTRIBUTION_RULE_DRAFTED", "OTHER_EMPLOYER_CONTRIBUTION_RULE", row.id, { name, version: row.version });
    res.status(201).json(row);
  } catch (e) { fail(res, 400, e.message || "Could not create employer contribution rule"); }
});

app.patch("/api/other-employer-contribution-rules/:id", auth, permission("EMPLOYER_CONTRIBUTIONS_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const current = await prisma.otherEmployerContributionRule.findUnique({ where: { id } });
    if (!current) return fail(res, 404, "Rule not found");
    if (current.isVerified || current.isActive || !["DRAFT", "RETURNED"].includes(current.reviewStatus)) return fail(res, 409, "Only draft or returned rules can be edited. Create a new version instead.");
    if (current.createdById && Number(current.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can edit this rule.");
    const calculation = String(req.body.calculation || current.calculation).toUpperCase();
    const baseType = String(req.body.baseType || current.baseType).toUpperCase();
    if (!["PERCENTAGE", "FIXED_MONTHLY"].includes(calculation) || !["BASIC", "ALLOWANCES", "GROSS"].includes(baseType)) return fail(res, 400, "Invalid calculation type or eligible base");
    const rate = calculation === "PERCENTAGE" ? Number(req.body.rate ?? current.rate) : null;
    const fixedAmount = calculation === "FIXED_MONTHLY" ? Number(req.body.fixedAmount ?? current.fixedAmount) : null;
    if (calculation === "PERCENTAGE" && (!Number.isFinite(rate) || rate < 0 || rate > 100)) return fail(res, 400, "Rate must be between 0 and 100 percent");
    if (calculation === "FIXED_MONTHLY" && (!Number.isFinite(fixedAmount) || fixedAmount < 0)) return fail(res, 400, "Fixed monthly amount must be non-negative");
    if (req.body.effectiveFrom) { const check = parseStrictDate(req.body.effectiveFrom, "Effective from"); if (!check.valid) return fail(res, 400, check.message); }
    if (req.body.effectiveTo) { const check = parseStrictDate(req.body.effectiveTo, "Effective to"); if (!check.valid) return fail(res, 400, check.message); }
    const effectiveFrom = req.body.effectiveFrom ? dateOnly(req.body.effectiveFrom) : current.effectiveFrom;
    const effectiveTo = req.body.effectiveTo === undefined ? current.effectiveTo : req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
    if (effectiveTo && effectiveTo <= effectiveFrom) return fail(res, 400, "Effective end date must be after effective start date");
    const sourceUrl = String(req.body.sourceUrl ?? current.sourceUrl ?? "").trim();
    const sourceReference = String(req.body.sourceReference ?? current.sourceReference ?? "").trim();
    if (sourceUrl && !/^https:\/\//i.test(sourceUrl)) return fail(res, 400, "Source URL must use HTTPS.");
    if (!sourceUrl && !sourceReference) return fail(res, 400, "Provide an official URL or internal policy reference.");
    if (calculation === "FIXED_MONTHLY" && (!Number.isFinite(fixedAmount) || fixedAmount <= 0 || fixedAmount > 999999999999)) return fail(res, 400, "Fixed monthly amount must be positive and within the supported limit.");
    const updated = await prisma.otherEmployerContributionRule.update({ where: { id }, data: { name: String(req.body.name || current.name).trim(), calculation, baseType, rate, fixedAmount, effectiveFrom, effectiveTo, authority: String(req.body.authority || current.authority).trim(), sourceUrl: sourceUrl || null, sourceReference: sourceReference || null, createdById: current.createdById || req.user.id, lastEditedById: req.user.id, reviewStatus: "DRAFT", returnNotes: null, returnedAt: null, returnedById: null } });
    await audit(req, "OTHER_EMPLOYER_CONTRIBUTION_RULE_DRAFT_UPDATED", "OTHER_EMPLOYER_CONTRIBUTION_RULE", id, { version: updated.version });
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not update employer contribution rule"); }
});

app.post("/api/other-employer-contribution-rules/:id/submit", auth, permission("EMPLOYER_CONTRIBUTIONS_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.otherEmployerContributionRule.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Rule not found");
    if (!["DRAFT", "RETURNED"].includes(row.reviewStatus) || row.isVerified) return fail(res, 409, "Only draft or returned employer contribution rules can be submitted");
    if (row.createdById && Number(row.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can submit this rule");
    if (!row.authority || (!row.sourceUrl && !row.sourceReference)) return fail(res, 400, "An authority and official URL or internal policy reference are required");
    const updated = await prisma.otherEmployerContributionRule.update({ where: { id }, data: { reviewStatus: "PENDING_REVIEW", submittedAt: new Date(), returnNotes: null, returnedAt: null, returnedById: null } });
    await audit(req, "OTHER_EMPLOYER_CONTRIBUTION_RULE_SUBMITTED", "OTHER_EMPLOYER_CONTRIBUTION_RULE", id, { version: row.version });
    const reviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.PAYROLL_MANAGER] } }, select: { id: true, role: true } });
    await Promise.all(reviewers.filter((u) => u.id !== req.user.id).map(async (u) => { if (u.role === Role.ADMIN || await hasPermission(u.id, u.role, "EMPLOYER_CONTRIBUTIONS_REVIEW")) await notify(u.id, "Employer contribution rule awaiting review", `${row.name} version ${row.version} was submitted for review.`, "EMPLOYER_CONTRIBUTION_REVIEW"); }));
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not submit employer contribution rule"); }
});

app.post("/api/other-employer-contribution-rules/:id/return", auth, permission("EMPLOYER_CONTRIBUTIONS_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.otherEmployerContributionRule.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Rule not found");
    if (row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted rules can be returned");
    if (isMakerCheckerConflict(req.user.id, [row.createdById, row.lastEditedById])) return fail(res, 403, "Maker-checker control: the proposer or last editor cannot review this rule.");
    const returnNotes = String(req.body.returnNotes || "").trim();
    if (returnNotes.length < 5) return fail(res, 400, "Provide correction comments of at least five characters");
    const updated = await prisma.otherEmployerContributionRule.update({ where: { id }, data: { reviewStatus: "RETURNED", returnedAt: new Date(), returnedById: req.user.id, returnNotes, isActive: false, isVerified: false, verifiedById: null } });
    await audit(req, "OTHER_EMPLOYER_CONTRIBUTION_RULE_RETURNED", "OTHER_EMPLOYER_CONTRIBUTION_RULE", id, { returnNotes, proposerId: row.createdById });
    await notify(row.createdById, "Employer contribution rule returned", `${row.name} was returned for correction: ${returnNotes}`, "EMPLOYER_CONTRIBUTION_RETURNED");
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not return employer contribution rule"); }
});

app.post("/api/other-employer-contribution-rules/:id/verify", auth, permission("EMPLOYER_CONTRIBUTIONS_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.otherEmployerContributionRule.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Rule not found");
    if (row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted rules awaiting review can be verified");
    if (isMakerCheckerConflict(req.user.id, [row.createdById, row.lastEditedById])) return fail(res, 403, "Maker-checker control: the proposer or last editor cannot verify this rule.");
    if (!req.body.confirmed) return fail(res, 400, "Reviewer confirmation is required after checking the source or policy reference");
    if (!row.authority || (!row.sourceUrl && !row.sourceReference)) return fail(res, 400, "An authority and official URL or internal policy reference are required before verification");
    const activate = req.body.activate === true;
    const updated = await prisma.$transaction(async (tx) => {
      if (activate) await tx.otherEmployerContributionRule.updateMany({ where: { name: row.name, isActive: true }, data: { isActive: false, effectiveTo: row.effectiveFrom } });
      return tx.otherEmployerContributionRule.update({ where: { id }, data: { isVerified: true, isActive: activate, verifiedById: req.user.id, reviewStatus: "VERIFIED" } });
    });
    await audit(req, "OTHER_EMPLOYER_CONTRIBUTION_RULE_VERIFIED", "OTHER_EMPLOYER_CONTRIBUTION_RULE", id, { isActive: updated.isActive });
    await notify(row.createdById, "Employer contribution rule verified", `${row.name} was independently verified${activate ? " and activated" : ""}.`, "EMPLOYER_CONTRIBUTION_VERIFIED");
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not verify rule"); }
});

app.post("/api/other-employer-contribution-rules/:id/retire", auth, permission("EMPLOYER_CONTRIBUTIONS_MANAGE"), async (_req, res) => {
  fail(res, 409, "Verified employer contribution rules must be retired through Configuration Changes for independent approval.");
});

app.delete("/api/other-employer-contribution-rules/:id", auth, permission("EMPLOYER_CONTRIBUTIONS_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.otherEmployerContributionRule.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Employer contribution rule not found");
    if (row.isVerified || row.isActive || !["DRAFT", "RETURNED"].includes(row.reviewStatus)) return fail(res, 409, "Only unused, unverified inactive drafts or returned rules can be deleted. Retire verified rules instead.");
    if (row.createdById && Number(row.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can delete this draft.");
    await prisma.otherEmployerContributionRule.delete({ where: { id } });
    await audit(req, "OTHER_EMPLOYER_CONTRIBUTION_RULE_DRAFT_DELETED", "OTHER_EMPLOYER_CONTRIBUTION_RULE", id, { name: row.name, version: row.version });
    res.json({ success: true, id });
  } catch (e) { fail(res, 400, e.message || "Could not delete employer contribution draft"); }
});

/* =========================================================
   TAX
========================================================= */

app.get("/api/tax-fiscal-years", auth, permission("PAYROLL_CONFIG_VIEW"), async (_req, res) => {
  try {
    const company = await prisma.companyProfile.findFirst();
    if (!company) return fail(res, 404, "Organization fiscal-year settings are not configured.");
    const startMonth = Number(company.taxYearStartMonth || 7);
    const now = new Date();
    const startYear = now.getMonth() + 1 >= startMonth ? now.getFullYear() : now.getFullYear() - 1;
    const years = Array.from({ length: 7 }, (_, index) => startYear - 3 + index).map((year) => ({ value: getFiscalYearLabel(year, company.currency || "NPR"), startYear: year, startMonth }));
    res.json({ current: getFiscalYearLabel(startYear, company.currency || "NPR"), startMonth, years });
  } catch (e) { fail(res, 500, e.message || "Could not load organization fiscal years"); }
});

app.get("/api/tax-categories", auth, async (req, res) => {
  try {
    const taxYear = String(req.query.taxYear || "").trim();
    if (!/^20\d{2}\/\d{2}$/.test(taxYear)) return fail(res, 400, "Provide a valid fiscal year.");
    const rows = await prisma.taxBracket.findMany({ where: { fiscalYear: taxYear, isActive: true, isVerified: true }, select: { taxCategory: true, label: true }, orderBy: [{ taxCategory: "asc" }, { lowerBound: "asc" }] });
    const categories = [...new Map(rows.map((row) => [row.taxCategory, { code: row.taxCategory, label: row.taxCategory === "GENERAL" ? "General" : row.taxCategory.replace(/[_-]+/g, " ") }])).values()];
    res.json(categories.length ? categories : [{ code: "GENERAL", label: "General" }]);
  } catch { fail(res, 500, "Could not load approved tax categories"); }
});

app.get(
  "/api/tax-brackets",
  auth,
  permission("PAYROLL_CONFIG_VIEW"),
  async (_req, res) => {
    try {
      res.json(
        await prisma.taxBracket.findMany({
          orderBy: [
            {
              effectiveFrom: "desc",
            },
            {
              lowerBound: "asc",
            },
          ],
        }),
      );
    } catch {
      fail(res, 500, "Could not load tax configuration");
    }
  },
);

app.post("/api/tax-brackets", auth, permission("TAX_RULES_MANAGE"), async (req, res) => {
  try {
    const {
      label,
      lowerBound,
      upperBound,
      rate,
      fixedTax = 0,
      effectiveFrom,
      effectiveTo = null,
      isActive = true,
      fiscalYear = null,
      authority = null,
      sourceUrl = null,
      taxCategory = "GENERAL",
    } = req.body;

    if (
      !label ||
      lowerBound === undefined ||
      rate === undefined ||
      !effectiveFrom ||
      !fiscalYear ||
      !authority ||
      !sourceUrl
    ) {
      return fail(res, 400, "Tax bracket fields are required");
    }

    const effectiveFromCheck = parseStrictDate(effectiveFrom, "Effective from");
    const effectiveToCheck = effectiveTo ? parseStrictDate(effectiveTo, "Effective to") : { valid: true };
    if (!effectiveFromCheck.valid) return fail(res, 400, effectiveFromCheck.message);
    if (!effectiveToCheck.valid) return fail(res, 400, effectiveToCheck.message);
    const effectiveFromDate = dateOnly(effectiveFrom);
    const effectiveToDate = effectiveTo ? dateOnly(effectiveTo) : null;
    if (effectiveToDate && effectiveToDate <= effectiveFromDate) return fail(res, 400, "Effective end date must be after the start date");
    const lower = Number(lowerBound), upper = upperBound === "" || upperBound == null ? null : Number(upperBound), taxRate = Number(rate), fixed = Number(fixedTax);
    if (!Number.isFinite(lower) || lower < 0 || (upper !== null && (!Number.isFinite(upper) || upper <= lower))) return fail(res, 400, "Tax band bounds must be non-negative and upper bound must exceed lower bound.");
    const rateCheck = validatePercentage(taxRate, "Tax rate"); if (!rateCheck.valid) return fail(res, 400, rateCheck.message);
    if (!Number.isFinite(fixed) || fixed < 0) return fail(res, 400, "Fixed tax amount must be a valid non-negative amount.");
    const categoryCode = String(taxCategory || "GENERAL").trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,40}$/.test(categoryCode)) return fail(res, 400, "Tax category must be a valid category code.");
    const peers = await prisma.taxBracket.findMany({ where: { fiscalYear: String(fiscalYear).trim(), taxCategory: categoryCode, isActive: true, effectiveFrom: { lte: effectiveToDate || new Date("9999-12-31") }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveFromDate } }] } });
    const overlaps = peers.some((b) => lower <= (b.upperBound == null ? Infinity : Number(b.upperBound)) && (upper == null ? Infinity : upper) >= Number(b.lowerBound));
    if (overlaps) return fail(res, 409, "This tax band overlaps an existing active band for the same fiscal year and effective period. Revise the existing draft or dates first.");
    const x = await prisma.taxBracket.create({
      data: {
        label,
        lowerBound: lower,
        upperBound:
          upperBound === "" || upperBound == null ? null : num(upperBound),
        rate: taxRate,
        fixedTax: fixed,
        effectiveFrom: effectiveFromDate,
        effectiveTo: effectiveToDate,
        isActive: false,
        reviewStatus: "DRAFT",
        fiscalYear: fiscalYear ? String(fiscalYear).trim() : null,
        authority: authority ? String(authority).trim() : null,
        sourceUrl: sourceUrl ? String(sourceUrl).trim() : null,
        taxCategory: categoryCode,
        isVerified: false,
        createdById: req.user.id,
        lastEditedById: req.user.id,
      },
    });

    await audit(req, "CREATE", "TAX_BRACKET", x.id, { label, isVerified: false, fiscalYear: x.fiscalYear });

    res.status(201).json(x);
  } catch (e) {
    console.error(e);
    fail(res, 400, "Could not create tax bracket");
  }
});

app.patch(
  "/api/tax-brackets/:id",
  auth,
  permission("TAX_RULES_MANAGE"),
  async (req, res) => {
    try {
      const data = {};

      for (const k of ["label", "isActive", "fiscalYear", "authority", "sourceUrl", "taxCategory"]) {
        if (req.body[k] !== undefined) {
          data[k] = req.body[k];
        }
      }

      for (const k of ["lowerBound", "upperBound", "rate", "fixedTax"]) {
        if (req.body[k] !== undefined) {
          data[k] =
            req.body[k] === null || req.body[k] === ""
              ? null
              : num(req.body[k]);
        }
      }

      if (req.body.effectiveFrom) { const check = parseStrictDate(req.body.effectiveFrom, "Effective from"); if (!check.valid) return fail(res, 400, check.message); data.effectiveFrom = dateOnly(req.body.effectiveFrom); }
      if (req.body.effectiveTo !== undefined) { if (req.body.effectiveTo) { const check = parseStrictDate(req.body.effectiveTo, "Effective to"); if (!check.valid) return fail(res, 400, check.message); } data.effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null; }
      const current = await prisma.taxBracket.findUnique({ where: { id: num(req.params.id) } });
      if (!current) return fail(res, 404, "Tax bracket not found");
      if (current.isVerified || current.reviewStatus === "VERIFIED") return fail(res, 409, "Verified tax rules are immutable. Create a corrected version instead.");
      if (!["DRAFT", "RETURNED"].includes(current.reviewStatus)) return fail(res, 409, "A submitted tax rule cannot be edited while it is awaiting review. Ask the reviewer to return it for correction.");
      if (current.createdById && Number(current.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can edit a returned or draft tax rule.");
      const from = data.effectiveFrom || current.effectiveFrom;
      const to = data.effectiveTo === undefined ? current.effectiveTo : data.effectiveTo;
      if (to && to <= from) return fail(res, 400, "Effective end date must be after the start date");
      const lower = data.lowerBound === undefined ? Number(current.lowerBound) : Number(data.lowerBound);
      const upper = data.upperBound === undefined ? (current.upperBound == null ? null : Number(current.upperBound)) : data.upperBound;
      const rate = data.rate === undefined ? Number(current.rate) : Number(data.rate);
      const fixed = data.fixedTax === undefined ? Number(current.fixedTax || 0) : Number(data.fixedTax || 0);
      if (!Number.isFinite(lower) || lower < 0 || (upper !== null && (!Number.isFinite(Number(upper)) || Number(upper) <= lower))) return fail(res, 400, "Tax band bounds must be non-negative and upper bound must exceed lower bound.");
      const rateCheck = validatePercentage(rate, "Tax rate"); if (!rateCheck.valid) return fail(res, 400, rateCheck.message);
      if (!Number.isFinite(fixed) || fixed < 0) return fail(res, 400, "Fixed tax must be a non-negative amount.");
      const fiscalYear = String(data.fiscalYear ?? current.fiscalYear ?? "").trim();
      const taxCategory = String(data.taxCategory ?? current.taxCategory ?? "GENERAL").trim().toUpperCase();
      if (!/^[A-Z0-9_-]{2,40}$/.test(taxCategory)) return fail(res, 400, "Tax category must be a valid category code.");
      data.taxCategory = taxCategory;
      const peers = await prisma.taxBracket.findMany({ where: { id: { not: current.id }, fiscalYear, taxCategory, isActive: true, effectiveFrom: { lte: to || new Date("9999-12-31") }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }] } });
      if (peers.some((b) => lower <= (b.upperBound == null ? Infinity : Number(b.upperBound)) && (upper == null ? Infinity : Number(upper)) >= Number(b.lowerBound))) return fail(res, 409, "This tax band overlaps another active band for the same fiscal year and effective period.");
      if (["label", "lowerBound", "upperBound", "rate", "fixedTax", "effectiveFrom", "effectiveTo", "fiscalYear", "authority", "sourceUrl", "taxCategory"].some((k) => req.body[k] !== undefined)) {
        data.isVerified = false; data.verifiedAt = null; data.verifiedById = null;
      }

      data.createdById = current.createdById || req.user.id;
      data.lastEditedById = req.user.id;
      data.reviewStatus = "DRAFT";
      data.isActive = false;
      data.isVerified = false;
      data.verifiedAt = null;
      data.verifiedById = null;
      const x = await prisma.taxBracket.update({
        where: {
          id: num(req.params.id),
        },
        data,
      });

      await audit(req, "UPDATE", "TAX_BRACKET", x.id, {
        fields: Object.keys(data),
      });

      res.json(x);
    } catch {
      fail(res, 400, "Could not update tax bracket");
    }
  },
);

app.post("/api/tax-brackets/:id/submit", auth, permission("TAX_RULES_MANAGE"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.taxBracket.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Tax bracket not found");
    if (!["DRAFT", "RETURNED"].includes(row.reviewStatus)) return fail(res, 409, "Only a draft or returned tax rule can be submitted");
    if (row.createdById && Number(row.createdById) !== Number(req.user.id)) return fail(res, 403, "Only the original proposer can submit this tax rule for review");
    if (!row.authority || !row.sourceUrl || !row.fiscalYear) return fail(res, 400, "Add fiscal year, issuing authority and official source URL before submitting");
    const updated = await prisma.taxBracket.update({ where: { id }, data: { createdById: row.createdById || req.user.id, reviewStatus: "PENDING_REVIEW", submittedAt: new Date(), isActive: false, isVerified: false, verifiedAt: null, verifiedById: null } });
    await audit(req, "TAX_BRACKET_SUBMITTED_FOR_REVIEW", "TAX_BRACKET", id, { fiscalYear: row.fiscalYear });
    const reviewers = await prisma.user.findMany({ where: { isActive: true, role: { in: [Role.ADMIN, Role.PAYROLL_MANAGER] } }, select: { id: true, role: true } });
    await Promise.all(reviewers.filter((reviewer) => reviewer.id !== req.user.id).map(async (reviewer) => { if (reviewer.role === Role.ADMIN || await hasPermission(reviewer.id, reviewer.role, "TAX_RULES_REVIEW")) await notify(reviewer.id, "Income tax rule awaiting review", `${row.label} for FY ${row.fiscalYear} was submitted for independent verification.`, "TAX_RULE_REVIEW"); }));
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not submit tax rule"); }
});

app.post("/api/tax-brackets/:id/return", auth, permission("TAX_RULES_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.taxBracket.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Tax bracket not found");
    if (row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted tax rules can be returned");
    if (isMakerCheckerConflict(req.user.id, [row.createdById, row.lastEditedById])) return fail(res, 403, "Maker-checker control: the proposer or last editor cannot review or return this rule.");
    const returnNotes = String(req.body.returnNotes || "").trim();
    if (returnNotes.length < 5) return fail(res, 400, "Provide correction comments of at least five characters");
    const updated = await prisma.taxBracket.update({ where: { id }, data: { reviewStatus: "RETURNED", returnedAt: new Date(), returnedById: req.user.id, returnNotes, isActive: false, isVerified: false, verifiedAt: null, verifiedById: null } });
    await audit(req, "TAX_BRACKET_RETURNED_FOR_CORRECTION", "TAX_BRACKET", id, { returnNotes, proposerId: row.createdById });
    await notify(row.createdById, "Income tax rule returned for correction", `${row.label} for FY ${row.fiscalYear} was returned by the reviewer. Comments: ${returnNotes}`, "TAX_RULE_RETURNED");
    res.json(updated);
  } catch (e) { fail(res, 400, e.message || "Could not return tax rule"); }
});

app.post("/api/tax-brackets/:id/verify", auth, permission("TAX_RULES_REVIEW"), async (req, res) => {
  try {
    const id = num(req.params.id);
    const row = await prisma.taxBracket.findUnique({ where: { id } });
    if (!row) return fail(res, 404, "Tax bracket not found");
    if (row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted tax rules can be verified");
    if (isMakerCheckerConflict(req.user.id, [row.createdById, row.lastEditedById])) return fail(res, 403, "Maker-checker control: the proposer or last editor cannot verify this tax rule.");
    if (!row.authority || !row.sourceUrl || !row.fiscalYear) return fail(res, 400, "Add fiscal year, issuing authority and official source URL before verification");
    const confirmed = req.body.confirmed === true;
    if (!confirmed) return fail(res, 400, "Reviewer confirmation is required after reviewing the official source");
    const peers = await prisma.taxBracket.findMany({ where: { id: { not: id }, fiscalYear: row.fiscalYear, taxCategory: row.taxCategory || "GENERAL", isActive: true, effectiveFrom: { lte: row.effectiveTo || new Date("9999-12-31") }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: row.effectiveFrom } }] } });
    const lower = Number(row.lowerBound), upper = row.upperBound == null ? Infinity : Number(row.upperBound);
    if (peers.some((peer) => lower <= (peer.upperBound == null ? Infinity : Number(peer.upperBound)) && upper >= Number(peer.lowerBound))) return fail(res, 409, "This tax band overlaps an active band for the same fiscal year and effective period. Correct the draft before verification.");
    const updated = await prisma.taxBracket.update({ where: { id }, data: { isVerified: true, isActive: true, reviewStatus: "VERIFIED", verifiedAt: new Date(), verifiedById: req.user.id } });
    await audit(req, "TAX_BRACKET_VERIFIED", "TAX_BRACKET", id, { fiscalYear: row.fiscalYear, authority: row.authority, sourceUrl: row.sourceUrl });
    await notify(row.createdById, "Income tax rule verified", `${row.label} for FY ${row.fiscalYear} was independently verified and activated.`, "TAX_RULE_VERIFIED");
    res.json(updated);
  } catch (e) { console.error(e); fail(res, 400, e.message || "Could not verify tax bracket"); }
});

// Complete tax schedules are created, submitted and verified as one version.
app.post("/api/tax-schedules", auth, permission("TAX_RULES_MANAGE"), async (req, res) => {
  try {
    const company = await prisma.companyProfile.findFirst();
    if (!company) return fail(res, 404, "Organization fiscal-year settings are not configured.");
    const startMonth = Number(company.taxYearStartMonth || 7);
    const now = new Date();
    const currentStartYear = now.getMonth() + 1 >= startMonth ? now.getFullYear() : now.getFullYear() - 1;
    const allowedYears = Array.from({ length: 7 }, (_, index) => getFiscalYearLabel(currentStartYear - 3 + index, company.currency || "NPR"));
    const fiscalYear = String(req.body.fiscalYear || "").trim();
    if (!allowedYears.includes(fiscalYear)) return fail(res, 400, "Select a fiscal year from the organization's configured fiscal-year options.");
    const taxCategory = String(req.body.taxCategory || "GENERAL").trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,40}$/.test(taxCategory)) return fail(res, 400, "Tax schedule category must be a valid code.");
    const genderCriteria = String(req.body.genderCriteria || "ANY").trim().toUpperCase();
    const maritalStatusCriteria = String(req.body.maritalStatusCriteria || "ANY").trim().toUpperCase();
    if (!['ANY','MALE','FEMALE','OTHER'].includes(genderCriteria)) return fail(res, 400, "Choose a valid gender eligibility condition.");
    if (!['ANY','SINGLE','MARRIED','OTHER'].includes(maritalStatusCriteria)) return fail(res, 400, "Choose a valid marital-status eligibility condition.");
    const effectiveFromCheck = parseStrictDate(req.body.effectiveFrom, "Effective from");
    const effectiveToCheck = req.body.effectiveTo ? parseStrictDate(req.body.effectiveTo, "Effective to") : { valid: true };
    if (!effectiveFromCheck.valid) return fail(res, 400, effectiveFromCheck.message);
    if (!effectiveToCheck.valid) return fail(res, 400, effectiveToCheck.message);
    const effectiveFrom = dateOnly(req.body.effectiveFrom);
    const effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
    if (effectiveTo && effectiveTo <= effectiveFrom) return fail(res, 400, "Effective end date must be after the start date.");
    const bands = Array.isArray(req.body.bands) ? req.body.bands.map((band) => ({ lowerBound: Number(band.lowerBound), upperBound: band.upperBound === "" || band.upperBound == null ? null : Number(band.upperBound), rate: Number(band.rate), fixedTax: Number(band.fixedTax || 0), label: String(band.label || req.body.label || "Tax").trim() })) : [];
    const bandCheck = validateProgressiveTaxBrackets(bands);
    if (!bandCheck.valid) return fail(res, 400, `Tax schedule is incomplete: ${bandCheck.reason}`);
    if (bands.some((band) => !Number.isFinite(band.rate) || band.rate < 0 || band.rate > 100 || !Number.isFinite(band.fixedTax) || band.fixedTax < 0)) return fail(res, 400, "Each band must have a valid rate (0–100%) and non-negative fixed tax.");
    const authority = String(req.body.authority || "").trim();
    const sourceUrl = String(req.body.sourceUrl || "").trim();
    if (!authority || !/^https?:\/\//i.test(sourceUrl)) return fail(res, 400, "Issuing authority and official source URL are required.");
    const existing = await prisma.taxBracket.findMany({ where: { fiscalYear, taxCategory, genderCriteria, maritalStatusCriteria }, select: { scheduleVersion: true } });
    const scheduleVersion = Math.max(0, ...existing.map((row) => Number(row.scheduleVersion || 1))) + 1;
    const created = await prisma.$transaction(async (tx) => {
      const rows = [];
      for (const band of bands) rows.push(await tx.taxBracket.create({ data: { ...band, fiscalYear, taxCategory, genderCriteria, maritalStatusCriteria, scheduleVersion, effectiveFrom, effectiveTo, authority, sourceUrl, isActive: false, isVerified: false, reviewStatus: "DRAFT", createdById: req.user.id, lastEditedById: req.user.id } }));
      return rows;
    });
    await audit(req, "TAX_SCHEDULE_CREATED", "TAX_SCHEDULE", created[0].id, { fiscalYear, taxCategory, genderCriteria, maritalStatusCriteria, scheduleVersion, bandCount: created.length });
    res.status(201).json({ scheduleVersion, bands: created });
  } catch (e) { console.error(e); fail(res, 400, e.message || "Could not create tax schedule"); }
});

app.patch("/api/tax-schedules/:bandId", auth, permission("TAX_RULES_MANAGE"), async (req, res) => {
  try {
    const band = await prisma.taxBracket.findUnique({ where: { id: num(req.params.bandId) } });
    if (!band) return fail(res, 404, "Tax schedule not found.");
    const where = { fiscalYear: band.fiscalYear, taxCategory: band.taxCategory, genderCriteria: band.genderCriteria, maritalStatusCriteria: band.maritalStatusCriteria, scheduleVersion: band.scheduleVersion };
    const existing = await prisma.taxBracket.findMany({ where, orderBy: { lowerBound: "asc" } });
    if (!existing.length || existing.some((row) => row.isVerified || row.isActive || !["DRAFT", "RETURNED"].includes(row.reviewStatus) || (row.createdById && Number(row.createdById) !== Number(req.user.id)))) return fail(res, 409, "Only the original proposer can edit an unverified draft or returned schedule.");
    const fiscalYear = String(req.body.fiscalYear || "").trim();
    const company = await prisma.companyProfile.findFirst();
    if (!company) return fail(res, 404, "Organization fiscal-year settings are not configured.");
    const startMonth = Number(company.taxYearStartMonth || 7);
    const now = new Date();
    const currentStartYear = now.getMonth() + 1 >= startMonth ? now.getFullYear() : now.getFullYear() - 1;
    const allowedYears = Array.from({ length: 7 }, (_, index) => getFiscalYearLabel(currentStartYear - 3 + index, company.currency || "NPR"));
    if (!allowedYears.includes(fiscalYear)) return fail(res, 400, "Select a fiscal year from the organization's fiscal-year options.");
    const taxCategory = String(req.body.taxCategory || "GENERAL").trim().toUpperCase();
    const genderCriteria = String(req.body.genderCriteria || "ANY").trim().toUpperCase();
    const maritalStatusCriteria = String(req.body.maritalStatusCriteria || "ANY").trim().toUpperCase();
    if (fiscalYear !== band.fiscalYear || taxCategory !== band.taxCategory || genderCriteria !== (band.genderCriteria || "ANY") || maritalStatusCriteria !== (band.maritalStatusCriteria || "ANY")) return fail(res, 400, "Fiscal year and eligibility group cannot be changed while correcting a schedule. Create a new schedule for a different group.");
    if (!/^[A-Z0-9_-]{2,40}$/.test(taxCategory) || !["ANY", "MALE", "FEMALE", "OTHER"].includes(genderCriteria) || !["ANY", "SINGLE", "MARRIED", "OTHER"].includes(maritalStatusCriteria)) return fail(res, 400, "Invalid schedule category or employee eligibility criteria.");
    const fromCheck = parseStrictDate(req.body.effectiveFrom, "Effective from");
    const toCheck = req.body.effectiveTo ? parseStrictDate(req.body.effectiveTo, "Effective to") : { valid: true };
    if (!fromCheck.valid) return fail(res, 400, fromCheck.message);
    if (!toCheck.valid) return fail(res, 400, toCheck.message);
    const effectiveFrom = dateOnly(req.body.effectiveFrom);
    const effectiveTo = req.body.effectiveTo ? dateOnly(req.body.effectiveTo) : null;
    if (effectiveTo && effectiveTo <= effectiveFrom) return fail(res, 400, "Effective end date must be after the start date.");
    const bands = Array.isArray(req.body.bands) ? req.body.bands.map((item) => ({ lowerBound: Number(item.lowerBound), upperBound: item.upperBound === "" || item.upperBound == null ? null : Number(item.upperBound), rate: Number(item.rate), fixedTax: Number(item.fixedTax || 0), label: String(item.label || req.body.label || "Tax").trim() })) : [];
    const check = validateProgressiveTaxBrackets(bands);
    if (!check.valid) return fail(res, 400, `Tax schedule is incomplete: ${check.reason}`);
    if (bands.some((item) => !Number.isFinite(item.rate) || item.rate < 0 || item.rate > 100 || !Number.isFinite(item.fixedTax) || item.fixedTax < 0)) return fail(res, 400, "Each band must have a valid rate and non-negative fixed tax.");
    const authority = String(req.body.authority || "").trim();
    const sourceUrl = String(req.body.sourceUrl || "").trim();
    if (!authority || !/^https?:\/\//i.test(sourceUrl)) return fail(res, 400, "Issuing authority and official source URL are required.");
    const result = await prisma.$transaction(async (tx) => {
      const next = [];
      for (let index = 0; index < bands.length; index += 1) {
        const data = { ...bands[index], fiscalYear, taxCategory, genderCriteria, maritalStatusCriteria, scheduleVersion: band.scheduleVersion, effectiveFrom, effectiveTo, authority, sourceUrl, isActive: false, isVerified: false, reviewStatus: "DRAFT", submittedAt: null, returnedAt: null, returnedById: null, returnNotes: null, lastEditedById: req.user.id };
        if (existing[index]) next.push(await tx.taxBracket.update({ where: { id: existing[index].id }, data }));
        else next.push(await tx.taxBracket.create({ data: { ...data, createdById: req.user.id } }));
      }
      if (existing.length > bands.length) await tx.taxBracket.deleteMany({ where: { id: { in: existing.slice(bands.length).map((row) => row.id) } } });
      return next;
    });
    await audit(req, "TAX_SCHEDULE_UPDATED", "TAX_SCHEDULE", band.id, { ...where, fields: ["bands", "eligibility", "fiscalYear", "effectiveDates"] });
    res.json({ scheduleVersion: band.scheduleVersion, bands: result });
  } catch (e) { console.error(e); fail(res, 400, e.message || "Could not update tax schedule"); }
});

app.post("/api/tax-schedules/:bandId/submit", auth, permission("TAX_RULES_MANAGE"), async (req, res) => {
  try {
    const band = await prisma.taxBracket.findUnique({ where: { id: num(req.params.bandId) } });
    if (!band) return fail(res, 404, "Tax schedule not found.");
    const where = { fiscalYear: band.fiscalYear, taxCategory: band.taxCategory, genderCriteria: band.genderCriteria, maritalStatusCriteria: band.maritalStatusCriteria, scheduleVersion: band.scheduleVersion };
    const rows = await prisma.taxBracket.findMany({ where, orderBy: { lowerBound: "asc" } });
    if (!rows.length || rows.some((row) => !["DRAFT", "RETURNED"].includes(row.reviewStatus) || row.isVerified || (row.createdById && Number(row.createdById) !== Number(req.user.id)))) return fail(res, 409, "All bands must be editable drafts from the original proposer before submitting the schedule.");
    const check = validateProgressiveTaxBrackets(rows);
    if (!check.valid) return fail(res, 400, `Tax schedule is incomplete: ${check.reason}`);
    if (!band.authority || !band.sourceUrl) return fail(res, 400, "Issuing authority and official source URL are required.");
    const updated = await prisma.taxBracket.updateMany({ where, data: { reviewStatus: "PENDING_REVIEW", submittedAt: new Date(), lastEditedById: req.user.id, isActive: false, isVerified: false } });
    await audit(req, "TAX_SCHEDULE_SUBMITTED", "TAX_SCHEDULE", band.id, { ...where, bandCount: updated.count });
    res.json({ ok: true, submittedCount: updated.count });
  } catch (e) { fail(res, 400, e.message || "Could not submit tax schedule"); }
});

app.post("/api/tax-schedules/:bandId/return", auth, permission("TAX_RULES_REVIEW"), async (req, res) => {
  try {
    const band = await prisma.taxBracket.findUnique({ where: { id: num(req.params.bandId) } });
    if (!band) return fail(res, 404, "Tax schedule not found.");
    const where = { fiscalYear: band.fiscalYear, taxCategory: band.taxCategory, genderCriteria: band.genderCriteria, maritalStatusCriteria: band.maritalStatusCriteria, scheduleVersion: band.scheduleVersion };
    const rows = await prisma.taxBracket.findMany({ where });
    if (!rows.length || rows.some((row) => row.reviewStatus !== "PENDING_REVIEW" || isMakerCheckerConflict(req.user.id, [row.createdById, row.lastEditedById]))) return fail(res, 403, "Only an independent reviewer can return this submitted schedule.");
    const returnNotes = String(req.body.returnNotes || "").trim();
    if (returnNotes.length < 5) return fail(res, 400, "Provide correction comments of at least five characters.");
    const updated = await prisma.taxBracket.updateMany({ where, data: { reviewStatus: "RETURNED", returnedAt: new Date(), returnedById: req.user.id, returnNotes, isActive: false, isVerified: false } });
    await notify(band.createdById, "Income tax schedule returned for correction", `FY ${band.fiscalYear} · ${band.taxCategory} was returned. Comments: ${returnNotes}`, "TAX_RULE_RETURNED");
    await audit(req, "TAX_SCHEDULE_RETURNED", "TAX_SCHEDULE", band.id, { ...where, returnNotes, bandCount: updated.count });
    res.json({ ok: true, returnedCount: updated.count });
  } catch (e) { fail(res, 400, e.message || "Could not return tax schedule"); }
});

app.post("/api/tax-schedules/:bandId/verify", auth, permission("TAX_RULES_REVIEW"), async (req, res) => {
  try {
    const band = await prisma.taxBracket.findUnique({ where: { id: num(req.params.bandId) } });
    if (!band) return fail(res, 404, "Tax schedule not found.");
    const where = { fiscalYear: band.fiscalYear, taxCategory: band.taxCategory, genderCriteria: band.genderCriteria, maritalStatusCriteria: band.maritalStatusCriteria, scheduleVersion: band.scheduleVersion };
    const rows = await prisma.taxBracket.findMany({ where, orderBy: { lowerBound: "asc" } });
    if (!rows.length || rows.some((row) => row.reviewStatus !== "PENDING_REVIEW" || isMakerCheckerConflict(req.user.id, [row.createdById, row.lastEditedById]))) return fail(res, 403, "Only an independent reviewer can verify this submitted schedule.");
    if (req.body.confirmed !== true) return fail(res, 400, "Reviewer confirmation is required.");
    const check = validateProgressiveTaxBrackets(rows);
    if (!check.valid) return fail(res, 400, `Tax schedule is incomplete: ${check.reason}`);
    const existingGroups = await prisma.taxBracket.findMany({ where: { fiscalYear: band.fiscalYear, taxCategory: band.taxCategory, isActive: true, effectiveFrom: { lte: band.effectiveTo || new Date("9999-12-31T00:00:00.000Z") }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: band.effectiveFrom } }] }, select: { genderCriteria: true, maritalStatusCriteria: true, scheduleVersion: true } });
    if (existingGroups.some((group) => taxEligibilityGroupsConflict(group, band) && !(group.genderCriteria === band.genderCriteria && group.maritalStatusCriteria === band.maritalStatusCriteria))) return fail(res, 409, "This schedule's gender/marital eligibility overlaps another schedule at the same specificity. Use one unambiguous eligibility group.");
    const result = await prisma.$transaction(async (tx) => {
      await tx.taxBracket.updateMany({ where: { fiscalYear: band.fiscalYear, taxCategory: band.taxCategory, genderCriteria: band.genderCriteria, maritalStatusCriteria: band.maritalStatusCriteria, scheduleVersion: { lt: band.scheduleVersion }, effectiveFrom: { lte: band.effectiveTo || new Date("9999-12-31T00:00:00.000Z") }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: band.effectiveFrom } }] }, data: { isActive: false } });
      return tx.taxBracket.updateMany({ where, data: { isActive: true, isVerified: true, reviewStatus: "VERIFIED", verifiedAt: new Date(), verifiedById: req.user.id } });
    });
    await audit(req, "TAX_SCHEDULE_VERIFIED", "TAX_SCHEDULE", band.id, { ...where, bandCount: result.count });
    await notify(band.createdById, "Income tax schedule verified", `FY ${band.fiscalYear} · ${band.taxCategory} schedule v${band.scheduleVersion} was verified and activated.`, "TAX_RULE_VERIFIED");
    res.json({ ok: true, verifiedCount: result.count });
  } catch (e) { console.error(e); fail(res, 400, e.message || "Could not verify tax schedule"); }
});

app.delete("/api/tax-schedules/:bandId", auth, permission("TAX_RULES_MANAGE"), async (req, res) => {
  try {
    const band = await prisma.taxBracket.findUnique({ where: { id: num(req.params.bandId) } });
    if (!band) return fail(res, 404, "Tax schedule not found.");
    const where = { fiscalYear: band.fiscalYear, taxCategory: band.taxCategory, genderCriteria: band.genderCriteria, maritalStatusCriteria: band.maritalStatusCriteria, scheduleVersion: band.scheduleVersion };
    const rows = await prisma.taxBracket.findMany({ where });
    if (!rows.length || rows.some((row) => row.isVerified || row.isActive || !["DRAFT", "RETURNED"].includes(row.reviewStatus) || (row.createdById && Number(row.createdById) !== Number(req.user.id)))) return fail(res, 409, "Only the original proposer can delete an unverified draft or returned schedule. Verified history is protected.");
    await prisma.taxBracket.deleteMany({ where });
    await audit(req, "TAX_SCHEDULE_DELETED", "TAX_SCHEDULE", band.id, { ...where, bandCount: rows.length });
    res.json({ ok: true, deletedCount: rows.length });
  } catch (e) { fail(res, 400, e.message || "Could not delete tax schedule"); }
});

/* =========================================================
   CONFIGURATION CHANGE REQUESTS — VERSIONED CORRECTION / RETIREMENT
   No configuration row is physically deleted. Corrections create a
   new draft version after independent approval; normal verification
   is still required before the replacement can affect payroll.
========================================================= */
const CONFIG_CHANGE_TYPES = {
  TAX_SCHEDULE: {
    model: "taxBracket", manage: "TAX_RULES_MANAGE", review: "TAX_RULES_REVIEW",
    fields: [],
  },
  STATUTORY_CONFIG: {
    model: "statutoryConfig", manage: "STATUTORY_RULES_MANAGE", review: "STATUTORY_RULES_REVIEW",
    fields: ["employeeRate", "employerRate", "baseType", "baseDefinition", "effectiveFrom", "effectiveTo", "authority", "referenceNumber", "sourceUrl", "changeReason"],
  },
  STATUTORY_ENROLLMENT: {
    model: "statutoryEnrollment", manage: "SCHEME_ASSIGNMENTS_MANAGE", review: "SCHEME_ASSIGNMENTS_REVIEW",
    fields: ["externalId", "effectiveFrom", "effectiveTo", "reason", "evidenceReference", "evidenceUrl"],
  },
  OTHER_EMPLOYER_CONTRIBUTION_RULE: {
    model: "otherEmployerContributionRule", manage: "EMPLOYER_CONTRIBUTIONS_MANAGE", review: "EMPLOYER_CONTRIBUTIONS_REVIEW",
    fields: ["calculation", "rate", "fixedAmount", "baseType", "effectiveFrom", "effectiveTo", "authority", "sourceUrl", "sourceReference"],
  },
  EMPLOYEE_DEDUCTION_RULE: {
    model: "employeeDeductionRule", manage: "PAYROLL_PROCESS", review: "PAYROLL_APPROVE",
    fields: ["name", "description", "calculationType", "amount", "rate", "baseType", "frequency", "effectiveFrom", "effectiveTo"],
  },
  EMPLOYEE_DEDUCTION_ASSIGNMENT: {
    model: "employeeDeductionAssignment", manage: "PAYROLL_PROCESS", review: "PAYROLL_APPROVE",
    fields: ["amountOverride", "rateOverride", "effectiveFrom", "effectiveTo", "reason", "authorizationBasis", "authorizationReference", "authorizedAt", "supportingDocumentRef", "recoveryBalance"],
  },
};

function correctionDate(value, fallback) {
  if (value === undefined) return fallback;
  if (value === null || value === "") return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error("A correction contains an invalid date.");
  return parsed;
}

function cleanConfigurationCorrection(type, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Provide correction fields as an object.");
  const allowed = CONFIG_CHANGE_TYPES[type].fields;
  const data = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!allowed.includes(key)) throw new Error(`Field ${key} cannot be changed through a correction request.`);
    if (["effectiveFrom", "effectiveTo", "authorizedAt"].includes(key)) {
      if (raw === null || raw === "") {
        if (key === "effectiveFrom") throw new Error("effectiveFrom cannot be empty.");
        data[key] = null; continue;
      }
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) throw new Error(`${key} must be a valid date.`);
      data[key] = date.toISOString();
    } else if (["lowerBound", "upperBound", "rate", "fixedTax", "employeeRate", "employerRate", "amount", "amountOverride", "rateOverride", "recoveryBalance"].includes(key)) {
      if (raw === null || raw === "") { data[key] = null; continue; }
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a non-negative number.`);
      if (["rate", "employeeRate", "employerRate", "rateOverride"].includes(key) && value > 100) throw new Error(`${key} cannot exceed 100.`);
      data[key] = value;
    } else if (key === "baseDefinition") {
      if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) throw new Error("baseDefinition must be an object or null.");
      data[key] = raw;
    } else {
      data[key] = raw == null ? null : String(raw).trim();
    }
  }
  if (!Object.keys(data).length) throw new Error("Provide at least one field to correct.");
  if (data.sourceUrl && !/^https:\/\//i.test(data.sourceUrl)) throw new Error("Official source URLs must use HTTPS.");
  return data;
}

async function createCorrectedConfigurationVersion(tx, request, config, now) {
  const model = tx[config.model];
  const old = await model.findUnique({ where: { id: request.entityId } });
  if (!old) throw new Error("The configuration record no longer exists.");
  const patch = request.proposedData || {};
  let created;
  if (request.entityType === "TAX_BRACKET") {
    await tx.taxBracket.update({ where: { id: old.id }, data: { isActive: false, reviewStatus: "SUPERSEDED" } });
    created = await tx.taxBracket.create({ data: {
      label: patch.label ?? old.label, lowerBound: patch.lowerBound ?? old.lowerBound,
      upperBound: patch.upperBound === undefined ? old.upperBound : patch.upperBound,
      rate: patch.rate ?? old.rate, fixedTax: patch.fixedTax === undefined ? old.fixedTax : patch.fixedTax,
      effectiveFrom: correctionDate(patch.effectiveFrom, old.effectiveFrom),
      effectiveTo: correctionDate(patch.effectiveTo, old.effectiveTo),
      fiscalYear: patch.fiscalYear ?? old.fiscalYear, authority: patch.authority ?? old.authority,
      sourceUrl: patch.sourceUrl ?? old.sourceUrl, taxCategory: patch.taxCategory ?? old.taxCategory,
      createdById: request.createdById, lastEditedById: request.createdById,
      isActive: false, isVerified: false, reviewStatus: "DRAFT",
    } });
  } else if (request.entityType === "STATUTORY_CONFIG") {
    const latest = await tx.statutoryConfig.findFirst({ where: { scheme: old.scheme }, orderBy: { version: "desc" }, select: { version: true } });
    created = await tx.statutoryConfig.create({ data: {
      scheme: old.scheme, version: Number(latest?.version || 0) + 1, status: StatutoryRuleStatus.DRAFT,
      effectiveFrom: correctionDate(patch.effectiveFrom, old.effectiveFrom),
      effectiveTo: correctionDate(patch.effectiveTo, old.effectiveTo),
      employeeRate: patch.employeeRate ?? old.employeeRate, employerRate: patch.employerRate ?? old.employerRate,
      baseType: patch.baseType ?? old.baseType, baseDefinition: patch.baseDefinition === undefined ? old.baseDefinition : patch.baseDefinition,
      authority: patch.authority ?? old.authority, referenceNumber: patch.referenceNumber ?? old.referenceNumber,
      sourceUrl: patch.sourceUrl ?? old.sourceUrl, changeReason: patch.changeReason ?? `Correction of version ${old.version}`,
      createdById: request.createdById, lastEditedById: request.createdById, reviewStatus: "DRAFT",
    } });
    // Keep the currently verified rule active until the replacement draft
    // passes its own independent verification and activation.
  } else if (request.entityType === "OTHER_EMPLOYER_CONTRIBUTION_RULE") {
    const nextName = old.name;
    const latest = await tx.otherEmployerContributionRule.findFirst({ where: { name: nextName }, orderBy: { version: "desc" }, select: { version: true } });
    const calculation = patch.calculation ?? old.calculation;
    if (!["PERCENTAGE", "FIXED_MONTHLY"].includes(calculation)) throw new Error("The corrected employer contribution calculation type is invalid.");
    const baseType = patch.baseType ?? old.baseType;
    if (!["BASIC", "ALLOWANCES", "GROSS"].includes(baseType)) throw new Error("The corrected employer contribution base is invalid.");
    const rate = calculation === "PERCENTAGE" ? Number(patch.rate ?? old.rate) : null;
    const fixedAmount = calculation === "FIXED_MONTHLY" ? Number(patch.fixedAmount ?? old.fixedAmount) : null;
    const authority = String(patch.authority ?? old.authority ?? "").trim();
    const sourceUrl = patch.sourceUrl === undefined ? old.sourceUrl : patch.sourceUrl;
    const sourceReference = patch.sourceReference === undefined ? old.sourceReference : patch.sourceReference;
    if (!authority || (!sourceUrl && !sourceReference)) throw new Error("The corrected employer contribution rule must retain an authority and official URL or internal policy reference.");
    if (sourceUrl && !/^https:\/\//i.test(sourceUrl)) throw new Error("The corrected employer contribution source URL must use HTTPS.");
    if (calculation === "PERCENTAGE" && (!Number.isFinite(rate) || rate < 0 || rate > 100)) throw new Error("The corrected contribution rate must be between 0 and 100 percent.");
    if (calculation === "FIXED_MONTHLY" && (!Number.isFinite(fixedAmount) || fixedAmount <= 0)) throw new Error("The corrected fixed monthly amount must be positive.");
    // The old verified rule remains active until the new version is verified.
    created = await tx.otherEmployerContributionRule.create({ data: {
      name: nextName, calculation, rate, fixedAmount, baseType,
      effectiveFrom: correctionDate(patch.effectiveFrom, old.effectiveFrom),
      effectiveTo: correctionDate(patch.effectiveTo, old.effectiveTo),
      authority, sourceUrl, sourceReference,
      version: Number(latest?.version || 0) + 1, isActive: false, isVerified: false,
      createdById: request.createdById, lastEditedById: request.createdById, reviewStatus: "DRAFT",
    } });
  } else if (request.entityType === "STATUTORY_ENROLLMENT") {
    await tx.statutoryEnrollment.update({ where: { id: old.id }, data: { status: StatutoryEnrollmentStatus.ENDED, effectiveTo: old.effectiveFrom > now ? old.effectiveFrom : now, reviewStatus: "SUPERSEDED" } });
    created = await tx.statutoryEnrollment.create({ data: {
      employeeId: old.employeeId, scheme: old.scheme, status: StatutoryEnrollmentStatus.PENDING,
      externalId: patch.externalId === undefined ? old.externalId : patch.externalId,
      effectiveFrom: correctionDate(patch.effectiveFrom, old.effectiveFrom),
      effectiveTo: correctionDate(patch.effectiveTo, old.effectiveTo),
      reason: patch.reason ?? `Correction of assignment ${old.id}`,
      evidenceReference: patch.evidenceReference === undefined ? old.evidenceReference : patch.evidenceReference,
      evidenceUrl: patch.evidenceUrl === undefined ? old.evidenceUrl : patch.evidenceUrl,
      recordedById: request.createdById, lastEditedById: request.createdById,
      reviewStatus: "PENDING_REVIEW", submittedAt: now,
    } });
  } else if (request.entityType === "EMPLOYEE_DEDUCTION_RULE") {
    await tx.employeeDeductionRule.update({ where: { id: old.id }, data: { isActive: false, reviewStatus: "SUPERSEDED" } });
    created = await tx.employeeDeductionRule.create({ data: {
      code: `${old.code}-R${request.id}`, name: patch.name ?? old.name,
      description: patch.description === undefined ? old.description : patch.description,
      calculationType: patch.calculationType ?? old.calculationType,
      amount: patch.amount ?? old.amount, rate: patch.rate === undefined ? old.rate : patch.rate,
      baseType: patch.baseType ?? old.baseType, frequency: patch.frequency ?? old.frequency,
      effectiveFrom: correctionDate(patch.effectiveFrom, old.effectiveFrom),
      effectiveTo: correctionDate(patch.effectiveTo, old.effectiveTo),
      isActive: false, reviewStatus: "DRAFT", createdById: request.createdById,
    } });
    // Carry active employee assignments forward as individual drafts. They
    // must each be independently reviewed before deductions resume.
    const activeAssignments = await tx.employeeDeductionAssignment.findMany({
      where: { ruleId: old.id, status: "ACTIVE", reviewStatus: "APPROVED" },
    });
    for (const assignment of activeAssignments) {
      const replacement = await tx.employeeDeductionAssignment.create({ data: {
        employeeId: assignment.employeeId, ruleId: created.id,
        amountOverride: assignment.amountOverride, rateOverride: assignment.rateOverride,
        effectiveFrom: assignment.effectiveFrom, effectiveTo: assignment.effectiveTo,
        reason: `Reassignment after rule correction request #${request.id}: ${assignment.reason}`,
        authorizationBasis: assignment.authorizationBasis,
        authorizationReference: assignment.authorizationReference,
        authorizedAt: assignment.authorizedAt,
        supportingDocumentRef: assignment.supportingDocumentRef,
        recoveryBalance: assignment.recoveryBalance,
        recoveredAmount: 0, status: "PENDING_REVIEW", reviewStatus: "DRAFT",
        createdById: request.createdById,
      } });
      await tx.auditLog.create({ data: {
        userId: request.createdById, action: "DEDUCTION_ASSIGNMENT_COPIED_FOR_RULE_CORRECTION",
        entity: "EMPLOYEE_DEDUCTION_ASSIGNMENT", entityId: String(replacement.id),
        metadata: { sourceAssignmentId: assignment.id, sourceRuleId: old.id, replacementRuleId: created.id, requestId: request.id },
      } });
    }
  } else if (request.entityType === "EMPLOYEE_DEDUCTION_ASSIGNMENT") {
    await tx.employeeDeductionAssignment.update({ where: { id: old.id }, data: { status: "ENDED", effectiveTo: old.effectiveFrom > now ? old.effectiveFrom : now, reviewStatus: "SUPERSEDED" } });
    created = await tx.employeeDeductionAssignment.create({ data: {
      employeeId: old.employeeId, ruleId: old.ruleId,
      amountOverride: patch.amountOverride === undefined ? old.amountOverride : patch.amountOverride,
      rateOverride: patch.rateOverride === undefined ? old.rateOverride : patch.rateOverride,
      effectiveFrom: correctionDate(patch.effectiveFrom, old.effectiveFrom),
      effectiveTo: correctionDate(patch.effectiveTo, old.effectiveTo),
      reason: patch.reason ?? `Correction of assignment ${old.id}`,
      authorizationBasis: patch.authorizationBasis ?? old.authorizationBasis,
      authorizationReference: patch.authorizationReference ?? old.authorizationReference,
      authorizedAt: correctionDate(patch.authorizedAt, old.authorizedAt),
      supportingDocumentRef: patch.supportingDocumentRef === undefined ? old.supportingDocumentRef : patch.supportingDocumentRef,
      recoveryBalance: patch.recoveryBalance === undefined ? old.recoveryBalance : patch.recoveryBalance,
      recoveredAmount: 0, status: "PENDING_REVIEW", reviewStatus: "DRAFT",
      createdById: request.createdById,
    } });
  }
  if (!created) throw new Error("The replacement configuration could not be created.");
  if (created.effectiveTo && created.effectiveTo <= created.effectiveFrom) throw new Error("The corrected effective end date must be after its start date.");
  if (request.entityType === "TAX_BRACKET") {
    if (Number(created.lowerBound) < 0 || (created.upperBound != null && Number(created.upperBound) <= Number(created.lowerBound)) || Number(created.rate) < 0 || Number(created.rate) > 100 || Number(created.fixedTax || 0) < 0) throw new Error("The corrected tax band has invalid bounds, rate or fixed tax.");
    if (!/^[A-Z0-9_-]{2,40}$/.test(String(created.taxCategory || "GENERAL"))) throw new Error("The corrected tax category is invalid.");
  }
  if (request.entityType === "STATUTORY_CONFIG") {
    if (Number(created.employeeRate) < 0 || Number(created.employeeRate) > 100 || Number(created.employerRate) < 0 || Number(created.employerRate) > 100) throw new Error("Statutory contribution rates must be between 0 and 100.");
  }
  if (request.entityType === "EMPLOYEE_DEDUCTION_RULE") {
    if (!["FIXED", "PERCENTAGE"].includes(created.calculationType) || !["BASIC", "GROSS"].includes(created.baseType) || !["RECURRING", "ONE_TIME"].includes(created.frequency)) throw new Error("The corrected deduction rule has an invalid calculation type, base or frequency.");
    if (created.calculationType === "FIXED" && Number(created.amount) <= 0) throw new Error("A fixed deduction must have a positive amount.");
    if (created.calculationType === "PERCENTAGE" && (!(Number(created.rate) > 0) || Number(created.rate) > 100)) throw new Error("A percentage deduction rate must be greater than zero and no more than 100.");
  }
  if (request.entityType === "EMPLOYEE_DEDUCTION_ASSIGNMENT") {
    if (!created.authorizationReference || String(created.authorizationReference).length < 5 || !created.authorizedAt) throw new Error("The corrected deduction assignment must retain a valid authorization reference and date.");
    const assignedRule = await tx.employeeDeductionRule.findUnique({ where: { id: created.ruleId }, select: { frequency: true } });
    if (created.recoveryBalance != null && (!(Number(created.recoveryBalance) > 0) || assignedRule?.frequency !== "RECURRING")) throw new Error("The recovery balance must be positive and use a recurring rule.");
  }
  return created;
}

async function retireConfigurationVersion(tx, request, config, now) {
  const model = tx[config.model];
  const old = await model.findUnique({ where: { id: request.entityId } });
  if (!old) throw new Error("The configuration record no longer exists.");
  if (request.entityType === "TAX_SCHEDULE") {
    const where = { fiscalYear: old.fiscalYear, taxCategory: old.taxCategory, genderCriteria: old.genderCriteria, maritalStatusCriteria: old.maritalStatusCriteria, scheduleVersion: old.scheduleVersion };
    const rows = await tx.taxBracket.findMany({ where });
    if (!rows.length || rows.some((row) => !row.isVerified)) throw new Error("Only a complete verified tax schedule can be retired through approval.");
    await tx.taxBracket.updateMany({ where, data: { isActive: false, reviewStatus: "RETIRED" } });
    return tx.taxBracket.findFirst({ where, orderBy: { lowerBound: "asc" } });
  }
  if (request.entityType === "TAX_BRACKET") return tx.taxBracket.update({ where: { id: old.id }, data: { isActive: false, reviewStatus: "RETIRED" } });
  if (request.entityType === "OTHER_EMPLOYER_CONTRIBUTION_RULE") return tx.otherEmployerContributionRule.update({ where: { id: old.id }, data: { isActive: false, reviewStatus: "RETIRED" } });
  if (request.entityType === "STATUTORY_CONFIG") return tx.statutoryConfig.update({ where: { id: old.id }, data: { status: StatutoryRuleStatus.CANCELLED, effectiveTo: old.effectiveTo && old.effectiveTo < now ? old.effectiveTo : (old.effectiveFrom > now ? old.effectiveFrom : now), reviewStatus: "RETIRED" } });
  if (request.entityType === "STATUTORY_ENROLLMENT") return tx.statutoryEnrollment.update({ where: { id: old.id }, data: { status: StatutoryEnrollmentStatus.ENDED, effectiveTo: old.effectiveTo && old.effectiveTo < now ? old.effectiveTo : (old.effectiveFrom > now ? old.effectiveFrom : now), reviewStatus: "RETIRED" } });
  if (request.entityType === "EMPLOYEE_DEDUCTION_RULE") return tx.employeeDeductionRule.update({ where: { id: old.id }, data: { isActive: false, reviewStatus: "RETIRED" } });
  if (request.entityType === "EMPLOYEE_DEDUCTION_ASSIGNMENT") return tx.employeeDeductionAssignment.update({ where: { id: old.id }, data: { status: "ENDED", effectiveTo: old.effectiveTo && old.effectiveTo < now ? old.effectiveTo : (old.effectiveFrom > now ? old.effectiveFrom : now), reviewStatus: "RETIRED" } });
  throw new Error("Unsupported configuration type.");
}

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
  } catch (e) { fail(res, 500, e.message || "Could not load configuration change requests"); }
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
  } catch (e) { fail(res, 400, e.message || "Could not create configuration change request"); }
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
  } catch (e) { fail(res, 400, e.message || "Could not resubmit configuration change request"); }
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
  } catch (e) { fail(res, 400, e.message || "Could not delete configuration change request"); }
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
  } catch (e) { fail(res, 400, e.message || "Could not review configuration change request"); }
});


/* =========================================================
   USERS
========================================================= */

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
    console.error(e);
    fail(res, 500, "Could not load users");
  }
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
        employeeId: null,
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
      accountType: "SYSTEM_ACCOUNT",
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
    console.error(e);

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
  } catch (e) { console.error(e); fail(res, 400, "Could not update account email. Check email delivery settings and try again."); }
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
  } catch (e) { console.error(e); fail(res, 400, "Could not resend activation email. Check email delivery settings."); }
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

/* =========================================================
   PAYROLL CSV
========================================================= */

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
      console.error(e);
      fail(res, 500, "Could not export payroll");
    }
  },
);

/* =========================================================
   PERFORMANCE MODULE DISABLED
   The module is removed from navigation, authorization and persistence.
========================================================= */
app.use("/api/performance", auth, (_req, res) => fail(res, 410, "The Performance module has been retired."));

/* =========================================================
   REPORTS / CONCERNS
========================================================= */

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

function applyReportQueryFilters(where, query) {
  const status = String(query.status || "").trim().toUpperCase();
  const priority = String(query.priority || "").trim().toUpperCase();
  const category = String(query.category || "").trim();
  if (status) where.status = status;
  if (priority) where.priority = priority;
  if (category) where.category = { equals: category, mode: "insensitive" };
  if (query.assignedToId !== undefined && query.assignedToId !== "") {
    const assignedToId = num(query.assignedToId);
    if (!Number.isInteger(assignedToId) || assignedToId <= 0) throw new Error("Assigned user filter must be a positive user ID");
    where.assignedToId = assignedToId;
  }
  const dateFilter = {};
  if (query.from) {
    const parsed = parseStrictDate(query.from, "From date");
    if (!parsed.valid) throw new Error(parsed.message);
    dateFilter.gte = dateOnly(query.from);
  }
  if (query.to) {
    const parsed = parseStrictDate(query.to, "To date");
    if (!parsed.valid) throw new Error(parsed.message);
    const end = dateOnly(query.to);
    end.setDate(end.getDate() + 1);
    dateFilter.lt = end;
  }
  if (Object.keys(dateFilter).length) where.createdAt = dateFilter;
  return where;
}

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
  } catch (e) { console.error("SMTP test failed:", e.message); fail(res, 502, e.message || "SMTP test failed"); }
});

const REPORT_BUILDER_FIELDS = {
  payroll: ["employeeCode", "employeeName", "department", "branch", "period", "status", "gross", "tax", "employeeSSF", "employeePF", "otherDeductions", "approvedAdjustments", "adjustedNet"],
  employees: ["employeeCode", "employeeName", "email", "department", "branch", "designation", "status", "joiningDate"],
  payments: ["employeeCode", "employeeName", "period", "paymentDate", "amount", "method", "status", "transactionRef"],
  deductions: ["employeeCode", "employeeName", "period", "deductionName", "amount", "ruleCode"],
};
const REPORT_FIELD_LABELS = { employeeCode: "Employee Code", employeeName: "Employee Name", department: "Department", branch: "Branch", period: "Payroll Period", status: "Status", gross: "Gross Pay", tax: "Income Tax", employeeSSF: "Employee SSF", employeePF: "Employee EPF/PF", otherDeductions: "Other Deductions", approvedAdjustments: "Approved Adjustments", adjustedNet: "Adjusted Net Pay", email: "Email", designation: "Designation", joiningDate: "Joining Date", paymentDate: "Payment Date", amount: "Amount", method: "Payment Method", transactionRef: "Transaction Reference", deductionName: "Deduction", ruleCode: "Rule Code" };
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
  } catch (e) { console.error("Report builder export:", e); if (!res.headersSent) fail(res, 400, e.message || "Could not export report"); else res.end(); }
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
  } catch (e) { fail(res, 400, e.message || "Could not export concerns"); }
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
    fail(res, 400, e.message || "Could not load reports");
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
    console.error(e);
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

/* =========================================================
   EMPLOYEE ACCOUNT LINKING — request and independent Admin review
========================================================= */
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
  } catch (e) { console.error(e); fail(res, 400, "Could not submit account-link request"); }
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
  } catch (e) { console.error(e); fail(res, 400, "Could not review account-link request"); }
});

/* =========================================================
   EMPLOYEE TAX PROFILE — private PAN and current-year prior-employer declaration
========================================================= */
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
  } catch (e) { console.error(e); fail(res, 400, "Could not save employee tax profile"); }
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
  } catch (e) { console.error(e); fail(res, 400, "Could not review employee tax profile"); }
});

/* =========================================================
   NOTIFICATIONS / SETTINGS / SECURITY
========================================================= */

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
  } catch (e) { console.error(e); fail(res, 500, "Could not load pending-work counts"); }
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
  } catch (e) { console.error(e); fail(res, 400, "Could not save settings"); }
});

app.get("/api/settings/security", auth, async (req, res) => {
  res.json({
    passwordChange: true,
    passwordReset: true,
    securityHistory: true,
    accountStatus: req.user.isActive,
  });
});

/* =========================================================
   AUDIT
========================================================= */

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
  } catch (e) { console.error(e); fail(res, 500, "Could not load action-attempt history"); }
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
    console.error(e);
    fail(res, 500, "Could not load audit logs");
  }
});

/* =========================================================
   APPROVALS
========================================================= */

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

/* =========================================================
   COMPATIBILITY / COMPLETION ROUTES
========================================================= */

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
      console.error(e);
      fail(res, 400, "Could not upload photo");
    }
  },
);

/*
 * ==========================================================
 * APPROVE ATTENDANCE REQUEST
 * ==========================================================
 * New preferred endpoint
 * POST /api/attendance/requests/:requestId/approve
 */

/*
 * ==========================================================
 * REJECT ATTENDANCE REQUEST
 * ==========================================================
 *
 * Rejection reason is REQUIRED.
 *
 * POST /api/attendance/requests/:requestId/reject
 * Body:
 * * {
 *   "rejectedReason": "Wrong check-in time"
 * }
 */

/*
 * ==========================================================
 * APPLY AGAIN
 * ==========================================================
 * * Employee / Payroll Manager only.
 * * This creates a NEW AttendanceRequest.
 * * The old rejected request remains in history.
 * * Body:
 * * {
 *   "requestId": 123
 * }
 */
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
      console.error(e);
      fail(res, 400, "Could not apply again");
    }
  },
);
/*
 * ==========================================================
 * ATTENDANCE REQUEST HISTORY
 * ==========================================================
 * * Employee / Payroll Manager:
 *   own requests only
 * * HR / Admin:
 *   all requests
 * * Optional:
 *   ?status=PENDING
 *   ?type=CHECK_IN
 */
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
    console.error(e);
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
      console.error(e);

      fail(res, 400, e.message || "Could not propose leave changes");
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
    console.error(e);

    fail(res, 400, e.message || "Could not accept leave proposal");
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
    console.error(e);

    fail(res, 400, e.message || "Could not decline leave proposal");
  }
});



















































// Backward-compatible organization route aliases.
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
/* =========================================================
   GLOBAL ERROR HANDLER
========================================================= */

app.use((err, _req, res, _next) => {
  console.error(err);

  if (res.headersSent) {
    return;
  }

  res.status(err.status || 500).json({
    error:
      process.env.NODE_ENV === "production"
        ? "Unexpected server error"
        : err.message || "Unexpected server error",
  });
});

export { app, prisma };

if (process.env.NODE_ENV !== "test") {
  const server = app.listen(port, () =>
    console.log(`PayrollPro API running on http://localhost:${port}`),
  );

  const shutdown = async (signal) => {
    console.log(`${signal}: shutting down`);

    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));

  process.on("SIGINT", () => shutdown("SIGINT"));
}
