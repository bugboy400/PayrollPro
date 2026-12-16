import test from 'node:test';
import assert from 'node:assert/strict';
import { buildXlsx } from '../src/lib/xlsx.js';

test('Excel report builder returns an OOXML ZIP workbook', () => {
  const file = buildXlsx({ headers: ['Employee', 'Net Pay'], rows: [['E001', 25000.5]] });
  assert.ok(Buffer.isBuffer(file));
  assert.equal(file.readUInt32LE(0), 0x04034b50);
  assert.ok(file.length > 500);
});
