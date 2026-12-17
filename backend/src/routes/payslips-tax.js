import { handleRouteError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
// Route registrations extracted from the original server entry point.
// Keep route behavior and registration order unchanged.
export function registerPayslipsTax(app, context) {
  const {
  PDFDocument,
  PayrollStatus,
  Role,
  StatutoryEnrollmentStatus,
  StatutoryScheme,
  anyPermission,
  audit,
  auth,
  buildStatutoryOverlapWhere,
  dateOnly,
  fail,
  formatNepalNumber,
  getFiscalYearLabel,
  hasPermission,
  isEmployee,
  isMakerCheckerConflict,
  notify,
  num,
  parseStrictDate,
  permission,
  prisma,
  sendPayslipPdf,
  taxEligibilityGroupsConflict,
  validatePercentage,
  validateProgressiveTaxBrackets,
  writeStatutoryAudit
  } = context;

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
    logger.error("Payroll history statement:", e);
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
    logger.error("Payslip PDF:", e);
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
    logger.error("Payroll record PDF:", e);
    if (!res.headersSent) fail(res, 500, "Could not generate payslip PDF");
  }
});

app.get("/api/payroll-contributions", auth, anyPermission("PAYSLIP_VIEW", "PAYROLL_CONFIG_VIEW"), async (req, res) => {
  try {
    const where = { payrollRecord: { is: { period: { is: { status: { in: [PayrollStatus.PROCESSED, PayrollStatus.HR_APPROVED, PayrollStatus.ADMIN_APPROVED, PayrollStatus.PAID, PayrollStatus.LOCKED] } } } } } };
    if (req.user.role === Role.EMPLOYEE) {
      if (!req.user.employeeId) return fail(res, 404, "Employee profile not found");
      where.employeeId = req.user.employeeId;
    } else if (req.query.employeeId) where.employeeId = num(req.query.employeeId);
    const rows = await prisma.payrollContribution.findMany({ where, include: { payrollRecord: { include: { period: true } }, deposits: true }, orderBy: [{ createdAt: "desc" }] });
    res.json(rows);
  } catch (e) { logger.error("Contribution ledger:", e); fail(res, 500, "Could not load contribution records"); }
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
  } catch (e) { logger.error("Contribution deposit:", e); handleRouteError(res, e, "Could not record deposit", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not confirm deposit", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not delete rejected statutory assignment", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not return statutory assignment", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not review statutory enrollment", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not create employer contribution rule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not update employer contribution rule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not submit employer contribution rule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not return employer contribution rule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not verify rule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not delete employer contribution draft", req); }
});

app.get("/api/tax-fiscal-years", auth, permission("PAYROLL_CONFIG_VIEW"), async (_req, res) => {
  try {
    const company = await prisma.companyProfile.findFirst();
    if (!company) return fail(res, 404, "Organization fiscal-year settings are not configured.");
    const startMonth = Number(company.taxYearStartMonth || 7);
    const now = new Date();
    const startYear = now.getMonth() + 1 >= startMonth ? now.getFullYear() : now.getFullYear() - 1;
    const years = Array.from({ length: 7 }, (_, index) => startYear - 3 + index).map((year) => ({ value: getFiscalYearLabel(year, company.currency || "NPR"), startYear: year, startMonth }));
    res.json({ current: getFiscalYearLabel(startYear, company.currency || "NPR"), startMonth, years });
  } catch (e) { handleRouteError(res, e, "Could not load organization fiscal years", req); }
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
    logger.error(e);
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
  } catch (e) { handleRouteError(res, e, "Could not submit tax rule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not return tax rule", req); }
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
  } catch (e) { logger.error(e); handleRouteError(res, e, "Could not verify tax bracket", req); }
});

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
  } catch (e) { logger.error(e); handleRouteError(res, e, "Could not create tax schedule", req); }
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
  } catch (e) { logger.error(e); handleRouteError(res, e, "Could not update tax schedule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not submit tax schedule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not return tax schedule", req); }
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
  } catch (e) { logger.error(e); handleRouteError(res, e, "Could not verify tax schedule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not delete tax schedule", req); }
});
}
