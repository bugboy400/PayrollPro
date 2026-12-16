function decimal(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function round2(value) {
  return Math.round((decimal(value) + Number.EPSILON) * 100) / 100;
}

export function validateProgressiveTaxBrackets(brackets = []) {
  if (!Array.isArray(brackets) || brackets.length === 0) {
    return { valid: false, reason: "No verified tax bands are configured." };
  }

  const sorted = brackets
    .map((bracket) => ({
      lowerBound: Number(bracket.lowerBound),
      upperBound: bracket.upperBound == null ? null : Number(bracket.upperBound),
    }))
    .sort((a, b) => a.lowerBound - b.lowerBound);

  if (sorted.some((band) => !Number.isFinite(band.lowerBound) || band.lowerBound < 0 || (band.upperBound !== null && (!Number.isFinite(band.upperBound) || band.upperBound <= band.lowerBound)))) {
    return { valid: false, reason: "A tax band has invalid lower or upper bounds." };
  }

  if (Math.abs(sorted[0].lowerBound) > 0.005) {
    return { valid: false, reason: "The tax schedule must start at NPR 0.00. Add the applicable lower bands, including a zero-rate band when the law provides a tax-free threshold." };
  }

  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index];
    const isLast = index === sorted.length - 1;

    if (!isLast && current.upperBound === null) {
      return { valid: false, reason: "Only the highest tax band may have an open-ended upper limit." };
    }

    if (isLast && current.upperBound !== null) {
      return { valid: false, reason: "The highest tax band must cover income above its lower limit (open-ended upper limit)." };
    }

    if (!isLast && Math.abs(current.upperBound - sorted[index + 1].lowerBound) > 0.005) {
      return {
        valid: false,
        reason: current.upperBound < sorted[index + 1].lowerBound
          ? "The tax schedule contains a gap between adjacent bands. Correct the bounds before processing payroll."
          : "The tax schedule contains overlapping adjacent bands. Correct the bounds before processing payroll.",
      };
    }
  }

  return { valid: true, reason: null };
}


export function taxEligibilityGroupsConflict(left = {}, right = {}) {
  const lg = String(left.genderCriteria || "ANY").toUpperCase();
  const rg = String(right.genderCriteria || "ANY").toUpperCase();
  const lm = String(left.maritalStatusCriteria || "ANY").toUpperCase();
  const rm = String(right.maritalStatusCriteria || "ANY").toUpperCase();
  const genderOverlap = lg === "ANY" || rg === "ANY" || lg === rg || (lg === "OTHER" && rg === "OTHER");
  const maritalOverlap = lm === "ANY" || rm === "ANY" || lm === rm || (lm === "OTHER" && rm === "OTHER");
  const leftSpecificity = (lg === "ANY" ? 0 : 1) + (lm === "ANY" ? 0 : 1);
  const rightSpecificity = (rg === "ANY" ? 0 : 1) + (rm === "ANY" ? 0 : 1);
  return genderOverlap && maritalOverlap && leftSpecificity === rightSpecificity;
}

export function selectTaxBracketsForEmployee(brackets = [], taxCategory = "GENERAL", gender = "", maritalStatus = "") {
  const category = String(taxCategory || "GENERAL").toUpperCase();
  const employeeGender = String(gender || "").trim().toUpperCase();
  const employeeMarital = String(maritalStatus || "").trim().toUpperCase();
  const candidates = brackets.filter((row) => {
    if (String(row.taxCategory || "GENERAL").toUpperCase() !== category) return false;
    const g = String(row.genderCriteria || "ANY").toUpperCase();
    const m = String(row.maritalStatusCriteria || "ANY").toUpperCase();
    const genderMatches = g === "ANY" || g === employeeGender || (g === "OTHER" && ["OTHER", "PREFER NOT TO SAY"].includes(employeeGender));
    const maritalMatches = m === "ANY" || m === employeeMarital || (m === "OTHER" && ["DIVORCED", "WIDOWED", "OTHER"].includes(employeeMarital));
    return genderMatches && maritalMatches;
  });
  if (!candidates.length) return [];
  const specificity = (row) => (String(row.genderCriteria || "ANY").toUpperCase() === "ANY" ? 0 : 1) + (String(row.maritalStatusCriteria || "ANY").toUpperCase() === "ANY" ? 0 : 1);
  const best = Math.max(...candidates.map(specificity));
  const selected = candidates.filter((row) => specificity(row) === best);
  const groups = new Set(selected.map((row) => `${row.genderCriteria || "ANY"}:${row.maritalStatusCriteria || "ANY"}:${row.scheduleVersion || 1}`));
  if (groups.size > 1) throw new Error("More than one tax schedule matches this employee's gender and marital-status eligibility. Resolve the conflicting verified schedules before payroll.");
  return selected;
}

export function calculateProgressiveTax(taxableIncome, brackets = []) {
  const income = Math.max(0, decimal(taxableIncome));

  if (!income || !Array.isArray(brackets) || brackets.length === 0) {
    return 0;
  }

  const sorted = brackets
    .map((bracket) => ({
      lowerBound: Math.max(0, decimal(bracket.lowerBound)),
      upperBound:
        bracket.upperBound == null
          ? null
          : Math.max(0, decimal(bracket.upperBound)),
      rate: Math.max(0, decimal(bracket.rate)) / 100,
      fixedTax: Math.max(0, decimal(bracket.fixedTax)),
    }))
    .sort((a, b) => a.lowerBound - b.lowerBound);

  let tax = 0;

  for (const bracket of sorted) {
    if (income <= bracket.lowerBound) {
      continue;
    }

    const upper =
      bracket.upperBound == null
        ? income
        : Math.min(income, bracket.upperBound);

    const taxableInBracket = Math.max(
      0,
      upper - bracket.lowerBound,
    );

    tax += taxableInBracket * bracket.rate;

    if (
      bracket.fixedTax > 0 &&
      income > bracket.lowerBound
    ) {
      tax += bracket.fixedTax;
    }

    if (
      bracket.upperBound != null &&
      income <= bracket.upperBound
    ) {
      break;
    }
  }

  return round2(tax);
}

export function calculateStatutoryBase({
  baseType,
  basic = 0,
  allowances = 0,
  gross = 0,
  baseDefinition = null,
}) {
  const basicAmount = Math.max(0, decimal(basic));
  const allowanceAmount = Math.max(0, decimal(allowances));
  const grossAmount = Math.max(0, decimal(gross));

  switch (String(baseType || "").toUpperCase()) {
    case "BASIC":
      return round2(basicAmount);

    case "GROSS":
      return round2(grossAmount);

    case "BASIC_PLUS_ALLOWANCES":
      return round2(
        basicAmount + allowanceAmount,
      );

    case "CUSTOM": {
      if (
        !baseDefinition ||
        typeof baseDefinition !== "object" ||
        Array.isArray(baseDefinition)
      ) {
        throw new Error(
          "CUSTOM statutory base requires a valid baseDefinition",
        );
      }

      const components = {
        BASIC: basicAmount,
        ALLOWANCES: allowanceAmount,
        GROSS: grossAmount,
      };

      let result = 0;

      if (Array.isArray(baseDefinition.components)) {
        for (const rawComponent of baseDefinition.components) {
          const component = String(rawComponent || "").toUpperCase();

          if (!(component in components)) {
            throw new Error(
              `Unsupported statutory base component: ${component}`,
            );
          }

          result += components[component];
        }
      }

      if (Array.isArray(baseDefinition.subtract)) {
        for (const rawComponent of baseDefinition.subtract) {
          const component = String(rawComponent || "").toUpperCase();

          if (!(component in components)) {
            throw new Error(
              `Unsupported statutory base component: ${component}`,
            );
          }

          result -= components[component];
        }
      }

      return round2(Math.max(0, result));
    }

    default:
      throw new Error(
        `Unsupported statutory base type: ${String(baseType)}`,
      );
  }
}

export function calculateContribution({
  base = 0,
  employeeRate = 0,
  employerRate = 0,
}) {
  const contributionBase = Math.max(
    0,
    decimal(base),
  );

  return {
    base: round2(contributionBase),

    employee: round2(
      contributionBase *
        (Math.max(0, decimal(employeeRate)) / 100),
    ),

    employer: round2(
      contributionBase *
        (Math.max(0, decimal(employerRate)) / 100),
    ),
  };
}

function emptyStatutoryResult() {
  return {
    employee: 0,
    employer: 0,
    base: 0,
    ruleVersion: null,
    configId: null,
    enrollmentId: null,
  };
}

export function calculatePayroll({
  salary,
  overtimeRequests = [],
  unpaidLeaveDays = 0,
  workingDays = 0,
  taxBrackets = [],
  statutory = {},
  taxableIncomeYTD = 0,
  taxPaidYTD = 0,
  remainingMonths = 12,
  policy = {},
  otherEmployerRules = [],
}) {
  if (!salary) {
    throw new Error("Salary structure is required");
  }

  const legacySalaryBasis = String(salary.salaryBasis || policy.salaryBasis || "MONTHLY").toUpperCase();
  const basicSalaryBasis = String(salary.basicSalaryBasis || legacySalaryBasis).toUpperCase();
  const allowancesSalaryBasis = String(salary.allowancesSalaryBasis || legacySalaryBasis).toUpperCase();
  if (![basicSalaryBasis, allowancesSalaryBasis].every((basis) => ["MONTHLY", "ANNUAL"].includes(basis))) {
    throw new Error("Salary component basis must be MONTHLY or ANNUAL");
  }
  const basicDivisor = basicSalaryBasis === "ANNUAL" ? 12 : 1;
  const allowancesDivisor = allowancesSalaryBasis === "ANNUAL" ? 12 : 1;
  const basic = round2(decimal(salary.basicSalary) / basicDivisor);

  const housingAllowance = round2(decimal(salary.housingAllowance) / allowancesDivisor);
  const transportAllowance = round2(decimal(salary.transportAllowance) / allowancesDivisor);
  const otherAllowance = round2(decimal(salary.otherAllowance) / allowancesDivisor);

  const allowances = round2(
    housingAllowance +
      transportAllowance +
      otherAllowance,
  );

  /*
   * Overtime is intentionally calculated from
   * approved OvertimeRequest records.
   *
   * Attendance does NOT contain overtimeHours.
   */
  const overtimeEnabled = policy.enableOvertime !== false;
  const overtimeHours = overtimeEnabled && Array.isArray(overtimeRequests)
    ? overtimeRequests.reduce(
        (total, request) =>
          total + decimal(request.durationHours),
        0,
      )
    : 0;

  const overtimeRate = round2(
    decimal(salary.overtimeRate),
  );

  const overtime = round2(
    overtimeHours * overtimeRate,
  );

  const divisor = decimal(workingDays);

  const unpaidDays = Math.max(
    0,
    decimal(unpaidLeaveDays),
  );

  const unpaidLeaveDeduction =
    divisor > 0
      ? round2(
          ((basic + allowances) / divisor) *
            unpaidDays,
        )
      : 0;

  const customComponents = Array.isArray(salary.customComponents) ? salary.customComponents : [];
  const normalizedComponents = customComponents.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`Salary component ${index + 1} is invalid`);
    const name = String(item.name || "").trim().slice(0, 80);
    const type = String(item.type || "EARNING").toUpperCase();
    const amount = decimal(item.amount);
    if (!name || !["EARNING", "DEDUCTION"].includes(type) || amount < 0 || !Number.isFinite(amount)) throw new Error(`Salary component ${index + 1} must have a name, valid type, and non-negative amount`);
    return { name, code: String(item.code || name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")).slice(0, 40), type, amount: round2(amount / (String(item.salaryBasis || allowancesSalaryBasis).toUpperCase() === "ANNUAL" ? 12 : 1)), salaryBasis: String(item.salaryBasis || allowancesSalaryBasis).toUpperCase(), taxable: item.taxable !== false, statutory: item.statutory !== false };
  });
  const customEarnings = round2(normalizedComponents.filter((x) => x.type === "EARNING").reduce((sum, x) => sum + x.amount, 0));
  const customDeductions = round2(normalizedComponents.filter((x) => x.type === "DEDUCTION").reduce((sum, x) => sum + x.amount, 0));
  const customTaxableEarnings = round2(normalizedComponents.filter((x) => x.type === "EARNING" && x.taxable).reduce((sum, x) => sum + x.amount, 0));
  const customStatutoryEarnings = round2(normalizedComponents.filter((x) => x.type === "EARNING" && x.statutory).reduce((sum, x) => sum + x.amount, 0));
  const statutoryAllowances = round2(allowances + customStatutoryEarnings);
  const statutoryGross = round2(Math.max(0, basic + statutoryAllowances + overtime - unpaidLeaveDeduction));
  const gross = round2(Math.max(0, basic + allowances + customEarnings + overtime - unpaidLeaveDeduction));

  const statutoryResult = {
    ssf: emptyStatutoryResult(),
    epf: emptyStatutoryResult(),
  };

  const rules = Array.isArray(statutory.rules)
    ? statutory.rules.filter((rule) => {
        const scheme = String(rule?.scheme || "").toUpperCase();
        if (scheme === "SSF" && policy.enableSSF === false) return false;
        if (scheme === "EPF" && policy.enableEPF === false) return false;
        return true;
      })
    : [];

  for (const item of rules) {
    if (!item) continue;

    const scheme = String(
      item.scheme || "",
    ).toUpperCase();

    if (scheme !== "SSF" && scheme !== "EPF") {
      continue;
    }

    const enrollmentStatus = String(
      item.enrollmentStatus || "APPLICABLE",
    ).toUpperCase();

    /*
     * No enrollment means the employee is not
     * automatically assumed to be enrolled.
     */
    if (
      enrollmentStatus === "NOT_APPLICABLE" ||
      enrollmentStatus === "EXEMPT" ||
      enrollmentStatus === "SUSPENDED" ||
      enrollmentStatus === "ENDED"
    ) {
      continue;
    }

    if (enrollmentStatus === "PENDING") {
      throw new Error(
        `${scheme} statutory enrollment is pending`,
      );
    }

    if (enrollmentStatus !== "APPLICABLE") {
      continue;
    }

    if (!item.baseType) {
      throw new Error(
        `${scheme} statutory rule has no base type`,
      );
    }

    const base = calculateStatutoryBase({
      baseType: item.baseType,
      basic,
      allowances: statutoryAllowances,
      gross: statutoryGross,
      baseDefinition: item.baseDefinition,
    });

    const contribution =
      calculateContribution({
        base,
        employeeRate: item.employeeRate,
        employerRate: item.employerRate,
      });

    statutoryResult[
      scheme.toLowerCase()
    ] = {
      employee: contribution.employee,
      employer: contribution.employer,
      base: contribution.base,

      ruleVersion:
        item.version == null
          ? null
          : Number(item.version),

      configId:
        item.configId == null
          ? null
          : Number(item.configId),

      enrollmentId:
        item.enrollmentId == null
          ? null
          : Number(item.enrollmentId),
    };
  }

  const employeeSSF =
    statutoryResult.ssf.employee;

  const employerSSF =
    statutoryResult.ssf.employer;

  const employeePF =
    statutoryResult.epf.employee;

  const employerPF =
    statutoryResult.epf.employer;

  const otherEmployerContributions = (Array.isArray(otherEmployerRules) ? otherEmployerRules : []).map((rule) => {
    const baseKey = String(rule.baseType || "BASIC").toUpperCase();
    const base = baseKey === "GROSS" ? gross : baseKey === "ALLOWANCES" ? allowances : basic;
    const amount = rule.calculation === "FIXED_MONTHLY"
      ? decimal(rule.fixedAmount || 0)
      : base * decimal(rule.rate || 0) / 100;
    return { ruleId: rule.id, name: rule.name, base, rate: rule.rate == null ? null : Number(rule.rate), amount: round2(Math.max(0, amount)), version: rule.version, authority: rule.authority, sourceUrl: rule.sourceUrl };
  });
  const employerOtherContributions = round2(otherEmployerContributions.reduce((sum, item) => sum + item.amount, 0));

  /*
   * Tax is calculated after employee statutory
   * contributions and before other deductions.
   */
  const taxableIncome = round2(Math.max(0, basic + allowances + overtime + customTaxableEarnings - unpaidLeaveDeduction - employeeSSF - employeePF));

  const monthsRemaining = Math.max(1, Math.min(12, Math.floor(decimal(remainingMonths) || 12)));
  const annualTaxableIncome = round2(Math.max(0, decimal(taxableIncomeYTD)) + taxableIncome * monthsRemaining);
  const annualTaxLiability = calculateProgressiveTax(annualTaxableIncome, taxBrackets);
  const taxDueForRemainingYear = Math.max(0, annualTaxLiability - Math.max(0, decimal(taxPaidYTD)));
  const tax = policy.enableIncomeTax === false ? 0 : round2(taxDueForRemainingYear / monthsRemaining);

  /*
   * These remain explicit so additional
   * deductions/adjustments can be introduced
   * later without changing the calculation shape.
   */
  const otherDeductions = policy.enableOtherDeductions === false ? 0 : customDeductions;
  const adjustment = 0;

  const net = round2(
    gross -
      employeeSSF -
      employeePF -
      tax -
      otherDeductions +
      adjustment,
  );

  return {
    basic,
    salaryBasis: legacySalaryBasis,
    basicSalaryBasis,
    allowancesSalaryBasis,
    salaryBasisDivisor: basicDivisor,

    housingAllowance,
    transportAllowance,
    otherAllowance,
    customComponents: normalizedComponents,
    customEarnings,
    customDeductions,
    customTaxableEarnings,
    customStatutoryEarnings,

    allowances,

    overtimeHours: round2(
      overtimeHours,
    ),

    overtime,

    unpaidLeaveDeduction,

    gross,

    employeeSSF,
    employerSSF,

    employeePF,
    employerPF,
    employerOtherContributions,
    otherEmployerContributions,

    taxableIncome,
    annualTaxableIncome,
    annualTaxLiability,
    taxableIncomeYTD: round2(Math.max(0, decimal(taxableIncomeYTD))),
    taxPaidYTD: round2(Math.max(0, decimal(taxPaidYTD))),
    remainingMonths: monthsRemaining,
    tax,
    taxEnabled: policy.enableIncomeTax !== false,
    overtimeEnabled,
    statutoryPolicy: { enableSSF: policy.enableSSF !== false, enableEPF: policy.enableEPF !== false },

    otherDeductions,
    adjustment,

    net,

    ssfRuleVersion:
      statutoryResult.ssf.ruleVersion,

    epfRuleVersion:
      statutoryResult.epf.ruleVersion,

    ssfBase:
      statutoryResult.ssf.base,

    epfBase:
      statutoryResult.epf.base,

    ssfConfigId:
      statutoryResult.ssf.configId,

    epfConfigId:
      statutoryResult.epf.configId,

    ssfEnrollmentId:
      statutoryResult.ssf.enrollmentId,

    epfEnrollmentId:
      statutoryResult.epf.enrollmentId,
  };
}