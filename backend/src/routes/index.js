import { registerSystem } from './system.js';
import { registerPeople } from './people.js';
import { registerTimeLeave } from './time-leave.js';
import { registerSalaryStatutory } from './salary-statutory.js';
import { registerPayrollPayments } from './payroll-payments.js';
import { registerPayslipsTax } from './payslips-tax.js';
import { registerGovernanceReports } from './governance-reports.js';

export function registerRoutes(app, context) {
  registerSystem(app, context);
  registerPeople(app, context);
  registerTimeLeave(app, context);
  registerSalaryStatutory(app, context);
  registerPayrollPayments(app, context);
  registerPayslipsTax(app, context);
  registerGovernanceReports(app, context);
}
