import test from 'node:test';
import assert from 'node:assert/strict';
import { PERMISSIONS, ADMIN_ONLY_PERMISSION_CODES } from '../src/lib/permission-catalog.js';

const codes = PERMISSIONS.map(([code]) => code);

test('permission catalog has unique codes and contains migration-defined capabilities', () => {
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.includes('ORG_MANAGE'));
  assert.ok(codes.includes('TAX_PROFILE_REVIEW'));
  assert.ok(codes.includes('ACCOUNT_LINK_REVIEW'));
});

test('administrative permissions are declared in the canonical catalog', () => {
  for (const code of ADMIN_ONLY_PERMISSION_CODES) assert.ok(codes.includes(code), `${code} must exist in PERMISSIONS`);
});
