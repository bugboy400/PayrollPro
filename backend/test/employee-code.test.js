import test from "node:test";
import assert from "node:assert/strict";
import { generateEmployeeCode, initialsFromName } from "../src/lib/employee-code.js";

test("employee initials are normalized from first and last names", () => {
  assert.equal(initialsFromName("  hemanta ", " prabin "), "HP");
});

test("employee code reserves the next department sequence", async () => {
  const existing = new Set();
  const tx = {
    department: {
      update: async ({ data }) => ({ id: 7, code: "IT", nextEmployeeNo: 13 }),
    },
    employee: {
      findUnique: async ({ where }) => existing.has(where.employeeCode) ? { id: 1 } : null,
    },
  };
  assert.equal(await generateEmployeeCode(tx, 7, "Sita", "Devi"), "IT-0012-SD");
});

test("employee code avoids an existing legacy code collision", async () => {
  const existing = new Set(["HR-0004-AB"]);
  const tx = {
    department: {
      update: async () => ({ id: 3, code: "HR", nextEmployeeNo: 5 }),
    },
    employee: {
      findUnique: async ({ where }) => existing.has(where.employeeCode) ? { id: 1 } : null,
    },
  };
  assert.equal(await generateEmployeeCode(tx, 3, "Asha", "Bista"), "HR-0004-AB-2");
});
