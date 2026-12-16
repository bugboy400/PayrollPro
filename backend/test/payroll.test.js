import test from 'node:test';
import assert from 'node:assert/strict';
import { calculatePayroll, calculateProgressiveTax, validateProgressiveTaxBrackets, selectTaxBracketsForEmployee, taxEligibilityGroupsConflict } from '../src/services/payroll.js';

test('progressive tax calculator is configurable', () => {
  const brackets = [
    { lowerBound: 0, upperBound: 50000, rate: 0 },
    { lowerBound: 50000, upperBound: 100000, rate: 10 },
    { lowerBound: 100000, upperBound: 200000, rate: 20 }
  ];
  assert.equal(calculateProgressiveTax(75000, brackets), 2500);
  assert.equal(calculateProgressiveTax(150000, brackets), 15000);
});

test('verified tax band schedule must start at zero, be contiguous and have one open-ended top band', () => {
  assert.equal(validateProgressiveTaxBrackets([
    { lowerBound: 0, upperBound: 500000, rate: 0 },
    { lowerBound: 500000, upperBound: 1000000, rate: 10 },
    { lowerBound: 1000000, upperBound: null, rate: 20 },
  ]).valid, true);

  assert.match(validateProgressiveTaxBrackets([
    { lowerBound: 1000000, upperBound: null, rate: 1 },
  ]).reason, /start at NPR 0/);

  assert.match(validateProgressiveTaxBrackets([
    { lowerBound: 0, upperBound: 500000, rate: 0 },
    { lowerBound: 600000, upperBound: null, rate: 20 },
  ]).reason, /gap between adjacent bands/);

  assert.match(validateProgressiveTaxBrackets([
    { lowerBound: 0, upperBound: 500000, rate: 0 },
    { lowerBound: 400000, upperBound: null, rate: 20 },
  ]).reason, /overlapping adjacent bands/);

  assert.match(validateProgressiveTaxBrackets([
    { lowerBound: 0, upperBound: 500000, rate: 0 },
    { lowerBound: 500000, upperBound: 1000000, rate: 10 },
  ]).reason, /highest tax band must cover income/);
});

test('payroll calculator computes gross, statutory deductions and net', () => {
  const result = calculatePayroll({
    salary: { basicSalary: 50000, housingAllowance: 5000, transportAllowance: 2000, otherAllowance: 1000, overtimeRate: 300, employeeSSF: 11, employeePF: 10, employerSSF: 20, employerPF: 10 },
    overtimeRequests: [{ durationHours: 5 }],
    taxBrackets: [{ lowerBound: 0, upperBound: 1000000, rate: 0 }],
    statutory: { rules: [
      { scheme: 'SSF', enrollmentStatus: 'APPLICABLE', baseType: 'BASIC', employeeRate: 11, employerRate: 20 },
      { scheme: 'EPF', enrollmentStatus: 'APPLICABLE', baseType: 'BASIC', employeeRate: 10, employerRate: 10 },
    ] }
  });
  assert.equal(result.gross, 59500);
  assert.equal(result.employeeSSF, 5500);
  assert.equal(result.employeePF, 5000);
  assert.equal(result.employerSSF, 10000);
  assert.equal(result.employerPF, 5000);
  assert.equal(result.net, 49000);
});

test('payroll calculator applies configurable unpaid leave deduction', () => {
  const result = calculatePayroll({
    salary: { basicSalary: 60000, housingAllowance: 10000, transportAllowance: 0, otherAllowance: 0, overtimeRate: 0, employeeSSF: 0, employeePF: 0 },
    workingDays: 20,
    unpaidLeaveDays: 2,
    taxBrackets: [{ lowerBound: 0, upperBound: 1000000, rate: 0 }]
  });
  assert.equal(result.unpaidLeaveDeduction, 7000);
  assert.equal(result.gross, 63000);
  assert.equal(result.net, 63000);
});

test('monthly withholding annualizes progressive tax and credits year-to-date withholding', () => {
  const brackets = [
    { lowerBound: 0, upperBound: 600000, rate: 1 },
    { lowerBound: 600000, upperBound: 1000000, rate: 10 },
    { lowerBound: 1000000, upperBound: null, rate: 20 },
  ];
  const firstMonth = calculatePayroll({
    salary: { basicSalary: 100000, housingAllowance: 0, transportAllowance: 0, otherAllowance: 0, overtimeRate: 0 },
    taxBrackets: brackets,
    remainingMonths: 12,
  });
  assert.equal(firstMonth.annualTaxableIncome, 1200000);
  assert.equal(firstMonth.annualTaxLiability, 86000);
  assert.equal(firstMonth.tax, 7166.67);

  const secondMonth = calculatePayroll({
    salary: { basicSalary: 100000, housingAllowance: 0, transportAllowance: 0, otherAllowance: 0, overtimeRate: 0 },
    taxBrackets: brackets,
    taxableIncomeYTD: 100000,
    taxPaidYTD: firstMonth.tax,
    remainingMonths: 11,
  });
  assert.equal(secondMonth.annualTaxableIncome, 1200000);
  assert.equal(secondMonth.tax, 7166.67);
});

test('annual salary basis is converted to monthly payroll amounts', () => {
  const result = calculatePayroll({
    salary: { salaryBasis: 'ANNUAL', basicSalary: 720000, housingAllowance: 60000, transportAllowance: 24000, otherAllowance: 12000, overtimeRate: 250 },
    taxBrackets: [{ lowerBound: 0, upperBound: 10000000, rate: 0 }],
    policy: { enableIncomeTax: false, enableSSF: false, enableEPF: false, enableOvertime: false },
    overtimeRequests: [{ durationHours: 20 }],
  });
  assert.equal(result.salaryBasis, 'ANNUAL');
  assert.equal(result.basic, 60000);
  assert.equal(result.allowances, 8000);
  assert.equal(result.overtime, 0);
  assert.equal(result.tax, 0);
  assert.equal(result.employeeSSF, 0);
  assert.equal(result.employeePF, 0);
  assert.equal(result.net, 68000);
});

test('company policy can independently disable income tax and statutory schemes', () => {
  const result = calculatePayroll({
    salary: { basicSalary: 50000, housingAllowance: 0, transportAllowance: 0, otherAllowance: 0, overtimeRate: 0 },
    taxBrackets: [{ lowerBound: 0, upperBound: null, rate: 30 }],
    statutory: { rules: [
      { scheme: 'SSF', enrollmentStatus: 'APPLICABLE', baseType: 'BASIC', employeeRate: 11, employerRate: 20 },
      { scheme: 'EPF', enrollmentStatus: 'APPLICABLE', baseType: 'BASIC', employeeRate: 10, employerRate: 10 },
    ] },
    policy: { enableIncomeTax: false, enableSSF: false, enableEPF: true },
  });
  assert.equal(result.tax, 0);
  assert.equal(result.employeeSSF, 0);
  assert.equal(result.employeePF, 5000);
});

test('employee salary basis inherits the company default when no override is set', () => {
  const result = calculatePayroll({
    salary: { basicSalary: 840000, housingAllowance: 120000, transportAllowance: 0, otherAllowance: 0, overtimeRate: 0, salaryBasis: null },
    policy: { salaryBasis: 'ANNUAL', enableIncomeTax: false, enableSSF: false, enableEPF: false },
  });
  assert.equal(result.basic, 70000);
  assert.equal(result.allowances, 10000);
  assert.equal(result.gross, 80000);
});

test('custom salary earnings and deductions are included and tax flags are respected', () => {
  const result = calculatePayroll({
    salary: {
      basicSalary: 50000, housingAllowance: 0, transportAllowance: 0, otherAllowance: 0, overtimeRate: 0,
      customComponents: [
        { name: 'Meal allowance', type: 'EARNING', amount: 3000, taxable: false, statutory: false },
        { name: 'Performance bonus', type: 'EARNING', amount: 5000, taxable: true, statutory: true },
        { name: 'Loan recovery', type: 'DEDUCTION', amount: 2000 },
      ],
    },
    policy: { enableIncomeTax: false, enableSSF: false, enableEPF: false },
  });
  assert.equal(result.customEarnings, 8000);
  assert.equal(result.customDeductions, 2000);
  assert.equal(result.gross, 58000);
  assert.equal(result.taxableIncome, 55000);
  assert.equal(result.net, 56000);
});

test('custom salary components reject invalid values', () => {
  assert.throws(() => calculatePayroll({
    salary: { basicSalary: 50000, customComponents: [{ name: 'Bad deduction', type: 'DEDUCTION', amount: -1 }] },
  }), /non-negative amount/);
});

test('company policy can disable configured employee deductions without changing the saved salary setup', () => {
  const result = calculatePayroll({
    salary: {
      basicSalary: 50000, housingAllowance: 0, transportAllowance: 0, otherAllowance: 0, overtimeRate: 0,
      customComponents: [{ name: 'Loan recovery', type: 'DEDUCTION', amount: 2500 }],
    },
    policy: { enableIncomeTax: false, enableSSF: false, enableEPF: false, enableOtherDeductions: false },
  });
  assert.equal(result.customDeductions, 2500);
  assert.equal(result.otherDeductions, 0);
  assert.equal(result.net, 50000);
});

test('mixed annual basic salary and monthly allowances normalize independently', () => {
  const result = calculatePayroll({
    salary: {
      basicSalary: 900000,
      basicSalaryBasis: 'ANNUAL',
      housingAllowance: 12000,
      transportAllowance: 6000,
      otherAllowance: 3500,
      allowancesSalaryBasis: 'MONTHLY',
    },
    taxBrackets: [{ lowerBound: 0, upperBound: 10000000, rate: 0 }],
  });
  assert.equal(result.basic, 75000);
  assert.equal(result.allowances, 21500);
  assert.equal(result.gross, 96500);
});

test('verified other employer contributions are calculated separately from employee net pay', () => {
  const result = calculatePayroll({
    salary: { basicSalary: 50000 },
    taxBrackets: [{ lowerBound: 0, upperBound: 1000000, rate: 0 }],
    otherEmployerRules: [{ id: 4, name: 'Employer welfare', calculation: 'PERCENTAGE', baseType: 'BASIC', rate: 2, version: 1, authority: 'Example authority', sourceUrl: 'https://example.gov' }],
  });
  assert.equal(result.employerOtherContributions, 1000);
  assert.equal(result.net, 50000);
});


test("tax schedule eligibility selects the most specific matching gender and marital group", () => {
  const general = { taxCategory: "GENERAL", genderCriteria: "ANY", maritalStatusCriteria: "ANY", scheduleVersion: 1, lowerBound: 0, upperBound: null, rate: 10 };
  const female = { ...general, genderCriteria: "FEMALE", rate: 12 };
  const marriedFemale = { ...female, maritalStatusCriteria: "MARRIED", rate: 15 };
  assert.deepEqual(selectTaxBracketsForEmployee([general, female, marriedFemale], "GENERAL", "Female", "Married"), [marriedFemale]);
  assert.deepEqual(selectTaxBracketsForEmployee([general, female, marriedFemale], "GENERAL", "Male", "Single"), [general]);
});

test("tax schedule eligibility supports other marital statuses and rejects ambiguous same-specificity matches", () => {
  const other = { taxCategory: "GENERAL", genderCriteria: "ANY", maritalStatusCriteria: "OTHER", scheduleVersion: 1, lowerBound: 0, upperBound: null, rate: 10 };
  assert.deepEqual(selectTaxBracketsForEmployee([other], "GENERAL", "Other", "Widowed"), [other]);
  const conflict = [other, { ...other, genderCriteria: "FEMALE", maritalStatusCriteria: "ANY" }];
  assert.throws(() => selectTaxBracketsForEmployee(conflict, "GENERAL", "Female", "Widowed"), /More than one tax schedule matches/);
});


test('progressive schedule taxes only the income falling inside each configured band', () => {
  const bands = [
    { lowerBound: 0, upperBound: 500000, rate: 1 },
    { lowerBound: 500000, upperBound: 700000, rate: 10 },
    { lowerBound: 700000, upperBound: 1000000, rate: 20 },
    { lowerBound: 1000000, upperBound: null, rate: 30 },
  ];
  assert.equal(calculateProgressiveTax(600000, bands), 15000);
  assert.equal(calculateProgressiveTax(1200000, bands), 145000);
});


test('tax eligibility prevents ambiguous equal-specificity overlapping groups', () => {
  assert.equal(taxEligibilityGroupsConflict({ genderCriteria: "FEMALE", maritalStatusCriteria: "ANY" }, { genderCriteria: "ANY", maritalStatusCriteria: "MARRIED" }), true);
  assert.equal(taxEligibilityGroupsConflict({ genderCriteria: "ANY", maritalStatusCriteria: "ANY" }, { genderCriteria: "FEMALE", maritalStatusCriteria: "ANY" }), false);
  assert.equal(taxEligibilityGroupsConflict({ genderCriteria: "FEMALE", maritalStatusCriteria: "ANY" }, { genderCriteria: "FEMALE", maritalStatusCriteria: "MARRIED" }), false);
});
