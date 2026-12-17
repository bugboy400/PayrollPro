import { handleRouteError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
// Route registrations extracted from the original server entry point.
// Keep route behavior and registration order unchanged.
export function registerPayrollPayments(app, context) {
  const {
  PaymentMethod,
  PaymentStatus,
  PayrollStatus,
  Role,
  activePayrollManagerExists,
  adjustmentImpact,
  allow,
  anyPermission,
  audit,
  auth,
  buildPayrollRecordWhere,
  calculatePaymentBalance,
  canAuthorizePaymentReversal,
  canEditPaymentReference,
  canReconcilePayment,
  canReversePayment,
  canVerifyPayment,
  consumePayrollException,
  disputeOutcomeStatus,
  effectivePermissions,
  fail,
  formatNepalNumber,
  fs,
  getPayrollPreflight,
  hasAllowedFileSignature,
  hasPermission,
  notify,
  num,
  parseStrictDate,
  path,
  paymentEvidenceUpload,
  permission,
  prisma,
  privatePaymentDir,
  processPayrollHandler,
  refreshPayrollPaymentStatus,
  validatePaymentVerificationChecks
  } = context;

app.get("/api/payroll-adjustments", auth, anyPermission("PAYROLL_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"), async (req, res) => {
  try {
    const where = req.user.role === Role.EMPLOYEE ? { payrollRecord: { employeeId: req.user.employeeId || -1 } } : {};
    const rows = await prisma.payrollAdjustment.findMany({ where, include: { payrollRecord: { include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } }, period: true } }, events: { orderBy: { createdAt: "asc" } }, recoveryLines: { include: { payrollRecord: { include: { period: true } } } } }, orderBy: { createdAt: "desc" }, take: 1000 });
    res.json(rows.map((row) => ({ ...row, recoveredAmount: row.recoveryLines.reduce((sum, line) => sum + Number(line.amount), 0), outstandingRecovery: Math.max(0, Number(row.amount) - row.recoveryLines.reduce((sum, line) => sum + Number(line.amount), 0)) })));
  } catch (e) { handleRouteError(res, e, "Could not load payroll adjustments", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not load adjustment ledger", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not create payroll adjustment", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not review payroll adjustment", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not resubmit adjustment", req); }
});

app.get("/api/deductions/rules", auth, anyPermission("PAYROLL_CONFIG_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"), async (_req, res) => {
  try { res.json(await prisma.employeeDeductionRule.findMany({ include: { assignments: { include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } } } }, payrollLines: false }, orderBy: [{ createdAt: "desc" }] })); }
  catch (e) { handleRouteError(res, e, "Could not load deduction rules", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not create deduction rule", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not edit deduction rule", req); }
});

app.post("/api/deductions/rules/:id/submit", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try { const id = num(req.params.id), row = await prisma.employeeDeductionRule.findUnique({ where: { id } }); if (!row || !["DRAFT", "RETURNED"].includes(row.reviewStatus) || (row.createdById !== req.user.id && row.lastEditedById !== req.user.id)) return fail(res, 409, "Only the maker can submit a draft or returned rule"); const updated = await prisma.employeeDeductionRule.update({ where: { id }, data: { reviewStatus: "PENDING_REVIEW", submittedAt: new Date(), isActive: false, returnNotes: null } }); await audit(req, "EMPLOYEE_DEDUCTION_RULE_SUBMITTED", "EMPLOYEE_DEDUCTION_RULE", id, {}); res.json(updated); }
  catch (e) { handleRouteError(res, e, "Could not submit deduction rule", req); }
});

app.post("/api/deductions/rules/:id/review", auth, permission("PAYROLL_APPROVE"), async (req, res) => {
  try { const id = num(req.params.id), decision = String(req.body.decision || "").toUpperCase(), notes = String(req.body.notes || "").trim(), row = await prisma.employeeDeductionRule.findUnique({ where: { id } }); if (!row || row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted deduction rules can be reviewed"); if (row.createdById === req.user.id || row.lastEditedById === req.user.id) return fail(res, 403, "The maker or last editor cannot review their own deduction rule"); if (!["APPROVE", "RETURN", "REJECT"].includes(decision) || (decision !== "APPROVE" && notes.length < 8)) return fail(res, 400, "Choose a decision and provide meaningful notes for return or rejection"); const status = decision === "APPROVE" ? "APPROVED" : decision === "RETURN" ? "RETURNED" : "REJECTED"; const updated = await prisma.employeeDeductionRule.update({ where: { id }, data: { reviewStatus: status, isActive: decision === "APPROVE", reviewedById: req.user.id, reviewedAt: new Date(), returnNotes: decision === "RETURN" ? notes : null } }); await audit(req, `EMPLOYEE_DEDUCTION_RULE_${decision}`, "EMPLOYEE_DEDUCTION_RULE", id, { notes }); await notify(row.createdById, `Deduction rule ${status.toLowerCase()}`, `${row.code} · ${row.name} was ${status.toLowerCase()}.${notes ? ` Reviewer note: ${notes}` : ""}`, "PAYROLL"); res.json(updated); }
  catch (e) { handleRouteError(res, e, "Could not review deduction rule", req); }
});

app.get("/api/deductions/assignments", auth, anyPermission("PAYROLL_CONFIG_VIEW", "PAYROLL_PROCESS", "PAYROLL_APPROVE"), async (req, res) => {
  try { const where = req.user.role === Role.EMPLOYEE ? { employeeId: req.user.employeeId || -1 } : {}; res.json(await prisma.employeeDeductionAssignment.findMany({ where, include: { rule: true, employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } } }, orderBy: { createdAt: "desc" } })); }
  catch (e) { handleRouteError(res, e, "Could not load employee deductions", req); }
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
  catch (e) { handleRouteError(res, e, "Could not create employee deduction assignment", req); }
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
  } catch (e) { handleRouteError(res, e, "Could not edit employee deduction assignment", req); }
});

app.post("/api/deductions/assignments/:id/submit", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try { const id = num(req.params.id), row = await prisma.employeeDeductionAssignment.findUnique({ where: { id } }); if (!row || !["DRAFT", "RETURNED"].includes(row.reviewStatus) || (row.createdById !== req.user.id && row.lastEditedById !== req.user.id)) return fail(res, 409, "Only the maker can submit a draft or returned assignment"); const updated = await prisma.employeeDeductionAssignment.update({ where: { id }, data: { reviewStatus: "PENDING_REVIEW", status: "PENDING_REVIEW", submittedAt: new Date(), returnNotes: null } }); await audit(req, "EMPLOYEE_DEDUCTION_ASSIGNMENT_SUBMITTED", "EMPLOYEE_DEDUCTION_ASSIGNMENT", id, {}); res.json(updated); }
  catch (e) { handleRouteError(res, e, "Could not submit assignment", req); }
});

app.post("/api/deductions/assignments/:id/resubmit", auth, permission("PAYROLL_PROCESS"), async (req, res) => {
  try { const id = num(req.params.id), row = await prisma.employeeDeductionAssignment.findUnique({ where: { id } }); if (!row || row.reviewStatus !== "RETURNED" || (row.createdById !== req.user.id && row.lastEditedById !== req.user.id)) return fail(res, 409, "Only the original maker can resubmit a returned assignment"); const updated = await prisma.employeeDeductionAssignment.update({ where: { id }, data: { reviewStatus: "PENDING_REVIEW", status: "PENDING_REVIEW", submittedAt: new Date(), reviewedById: null, reviewedAt: null, returnNotes: null } }); await audit(req, "EMPLOYEE_DEDUCTION_ASSIGNMENT_RESUBMITTED", "EMPLOYEE_DEDUCTION_ASSIGNMENT", id, {}); res.json(updated); }
  catch (e) { handleRouteError(res, e, "Could not resubmit assignment", req); }
});

app.post("/api/deductions/assignments/:id/review", auth, permission("PAYROLL_APPROVE"), async (req, res) => {
  try { const id = num(req.params.id), decision = String(req.body.decision || "").toUpperCase(), notes = String(req.body.notes || "").trim(), row = await prisma.employeeDeductionAssignment.findUnique({ where: { id }, include: { rule: true } }); if (!row || row.reviewStatus !== "PENDING_REVIEW") return fail(res, 409, "Only submitted assignments can be reviewed"); if (row.createdById === req.user.id || row.lastEditedById === req.user.id) return fail(res, 403, "The maker or last editor cannot review their own assignment"); if (decision === "APPROVE" && (!row.rule?.isActive || row.rule?.reviewStatus !== "APPROVED")) return fail(res, 409, "The deduction rule must still be active and approved"); if (!["APPROVE", "RETURN", "REJECT"].includes(decision) || (decision !== "APPROVE" && notes.length < 8)) return fail(res, 400, "Choose a decision and provide meaningful notes for return or rejection"); const status = decision === "APPROVE" ? "APPROVED" : decision === "RETURN" ? "RETURNED" : "REJECTED"; const updated = await prisma.employeeDeductionAssignment.update({ where: { id }, data: { reviewStatus: status, status: decision === "APPROVE" ? "ACTIVE" : status, reviewedById: req.user.id, reviewedAt: new Date(), returnNotes: decision === "RETURN" ? notes : null } }); await audit(req, `EMPLOYEE_DEDUCTION_ASSIGNMENT_${decision}`, "EMPLOYEE_DEDUCTION_ASSIGNMENT", id, { notes }); await notify(row.createdById, `Employee deduction assignment ${status.toLowerCase()}`, `Assignment #${id} was ${status.toLowerCase()}.${notes ? ` Reviewer note: ${notes}` : ""}`, "PAYROLL"); res.json(updated); }
  catch (e) { handleRouteError(res, e, "Could not review assignment", req); }
});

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
    logger.error(e);
    fail(res, 500, "Could not load payroll");
  }
});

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
  } catch (e) { logger.error(e); fail(res, 400, "Could not request emergency authorization."); }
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
  } catch (e) { logger.error(e); fail(res, 400, "Could not approve emergency authorization."); }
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
    const preflight = await getPayrollPreflight(year, month);
    const period = await prisma.payrollPeriod.findUnique({ where: { year_month: { year, month } }, select: { id: true, status: true, records: { select: { employeeId: true } } } });
    preflight.summary = {
      ...preflight.summary,
      existingPeriodStatus: period?.status || null,
      processedEmployeeIds: period?.records?.map((record) => record.employeeId) || [],
      remainingEmployeeIds: (preflight.summary?.eligibleEmployeeIds || []).filter((id) => !(period?.records || []).some((record) => record.employeeId === id)),
    };
    res.json(preflight);
  } catch (error) {
    logger.error("Payroll preflight failed:", error);
    fail(res, 500, "Could not complete the payroll configuration preflight. No payroll run was created.");
  }
});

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
    return handleRouteError(res, error, "Could not reprocess payroll.", req);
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
    return handleRouteError(res, error, "Could not delete payroll run.", req);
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
  } catch (error) { handleRouteError(res, error, "Could not recover payroll period", req); }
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
  } catch (error) { handleRouteError(res, error, "Could not cancel failed payroll period", req); }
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
        paymentBatch = await tx.paymentBatch.create({ data: { payrollPeriodId: period.id, reference: method === PaymentMethod.BANK_TRANSFER ? (String(req.body.batchReference || req.body.transactionRef || "").trim() || null) : null, notes: String(req.body.notes || "").trim() || null, initiatedById: req.user.id } });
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
              transactionRef: method === PaymentMethod.BANK_TRANSFER || method === PaymentMethod.CHEQUE ? (String(req.body.transactionRef || "").trim() || null) : null,
              methodDetails: req.body.methodDetails && typeof req.body.methodDetails === "object" ? req.body.methodDetails : undefined,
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
      logger.error("Payment batch initiation:", e);
      handleRouteError(res, e, "Could not initiate payment batch", req);
    }
  },
);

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
      const created = await tx.paymentRecord.create({ data: { payrollRecordId: current.id, amount, method, replacementOfId, paymentDate: req.body.paymentDate ? new Date(req.body.paymentDate) : new Date(), transactionRef: method === PaymentMethod.BANK_TRANSFER || method === PaymentMethod.CHEQUE ? (String(req.body.transactionRef || "").trim() || null) : null, methodDetails: req.body.methodDetails && typeof req.body.methodDetails === "object" ? req.body.methodDetails : undefined, notes: String(req.body.notes || "").trim() || null, initiatedById: req.user.id, status: PaymentStatus.PROCESSING, events: { create: { actorId: req.user.id, action: replacementOfId ? "REPLACEMENT_PAYMENT_INITIATED" : "PARTIAL_PAYMENT_INITIATED", toStatus: PaymentStatus.PROCESSING, details: { amount, remainingBefore: balance.remaining, method, replacementOfId, emergencyAuthorizationId: exception.exceptionId || null, emergencyApprovedById: exception.approvedById || null } } } } });
      return { payment: created, remaining: balance.remaining };
    }, { isolationLevel: "Serializable" });
    const employeeUser = await prisma.user.findUnique({ where: { employeeId: record.employeeId }, select: { id: true } });
    if (employeeUser) await notify(employeeUser.id, "Salary payment initiated", `A payment of NPR ${formatNepalNumber(amount, 2)} has been initiated for payroll ${record.period.year}-${String(record.period.month).padStart(2, "0")}.`, "PAYMENT").catch(() => {});
    await audit(req, "PARTIAL_PAYMENT_INITIATED", "PAYMENT", payment.id, { payrollRecordId: record.id, amount, remainingBefore: remaining });
    res.status(201).json(payment);
  } catch (e) { logger.error(e); handleRouteError(res, e, "Could not initiate additional payment", req); }
});

app.get("/api/payments", auth, allow(Role.ADMIN, Role.HR, Role.PAYROLL_MANAGER, Role.EMPLOYEE), async (req, res) => {
  try {
    const mineOnly = req.query.scope === "mine" || req.user.role === Role.EMPLOYEE;
    if (mineOnly && !req.user.employeeId) return fail(res, 403, "This account is not linked to an employee record.");
    const isStaff = !mineOnly;
    const where = mineOnly ? { payrollRecord: { employeeId: req.user.employeeId } } : {};
    if (req.query.periodId) where.payrollRecord = { ...(where.payrollRecord || {}), periodId: num(req.query.periodId) };
    if (req.query.status) where.status = req.query.status;
    const rows = await prisma.paymentRecord.findMany({ where, include: { payrollRecord: { include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } }, period: true, payments: { select: { amount: true, status: true } } } }, evidence: true, batch: { include: { evidence: { where: { isCurrent: true } } } }, events: { orderBy: { createdAt: "asc" }, include: { actor: { select: { email: true, role: true } } } }, disputes: true, initiatedBy: { select: { email: true, role: true } }, verifiedBy: { select: { email: true, role: true } }, reconciledBy: { select: { email: true, role: true } }, replacementOf: { select: { id: true, status: true } }, replacements: { select: { id: true, status: true } } }, orderBy: { createdAt: "desc" }, take: 1000 });
    res.json(isStaff ? rows : rows.map((row) => ({ ...row, batch: row.batch ? { ...row.batch, evidence: [] } : null })));
  } catch (e) { logger.error(e); fail(res, 500, "Could not load payment records"); }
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
  } catch (e) { logger.error(e); if (req.file?.path) fs.unlink(req.file.path, () => {}); fail(res, 400, "Could not upload shared batch evidence"); }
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
      if (!req.user.employeeId || payment.payrollRecord.employeeId !== req.user.employeeId) { fs.unlink(req.file.path, () => {}); return fail(res, 403, "Only the employee receiving this payment may upload receipt evidence."); }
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
  } catch (e) { logger.error(e); if (req.file?.path) fs.unlink(req.file.path, () => {}); fail(res, 400, "Could not upload payment evidence"); }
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
  } catch (e) { logger.error(e); fail(res, 400, "Could not verify payment"); }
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
  } catch (error) { logger.error("Employee payment confirmation failed:", error); handleRouteError(res, error, "Could not confirm payment", req); }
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
  } catch (e) { logger.error(e); fail(res, 409, e.message || "Could not reverse payment"); }
});

app.patch("/api/payments/:id/reference", auth, async (req, res) => {
  try {
    if (![Role.PAYROLL_MANAGER, Role.ADMIN].includes(req.user.role)) return fail(res, 403, "Only the payment initiator or Admin may update a transaction reference.");
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true } });
    if (!payment) return fail(res, 404, "Payment not found");
    if (payment.method === PaymentMethod.CASH) return fail(res, 400, "Cash payments use a cash voucher number recorded in the cash-disbursement form, not a bank transaction reference.");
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
    const details = { date: String(date), amount, recipient: String(recipient).trim(), handedOverBy: String(handedOverBy).trim(), witness: String(witness || "").trim() || null, remarks: String(req.body.remarks || "").trim() || null, voucherReference: String(voucherReference || `CASH-${new Date(date).getFullYear()}-${String(payment.id).padStart(6, "0")}`).trim(), employerDeclaredHandedOver: true };
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.paymentRecord.update({ where: { id: payment.id }, data: { cashDisbursement: details } });
      await tx.paymentEvent.create({ data: { paymentId: payment.id, actorId: req.user.id, action: "CASH_DISBURSEMENT_RECORDED", details } });
      return row;
    });
    await audit(req, "CASH_DISBURSEMENT_RECORDED", "PAYMENT", payment.id, details);
    res.json(updated);
  } catch (e) { handleRouteError(res, e, "Could not record cash disbursement", req); }
});

app.post("/api/payments/:id/cash-acknowledgment", auth, async (req, res) => {
  try {
    const payment = await prisma.paymentRecord.findUnique({ where: { id: num(req.params.id) }, include: { payrollRecord: true } });
    if (!payment || payment.method !== PaymentMethod.CASH || !req.user.employeeId || payment.payrollRecord.employeeId !== req.user.employeeId) return fail(res, 404, "Cash payment not found for your account");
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
  } catch (e) { handleRouteError(res, e, "Could not acknowledge cash receipt", req); }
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
}
