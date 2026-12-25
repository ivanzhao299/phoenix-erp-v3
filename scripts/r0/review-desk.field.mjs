import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trace } from './scope-trace.mjs';
const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
test('H1 trace binds the original decisions and separates 50 site from 19 commerce cases', () => {
  const table = trace();
  assert.equal(read('docs/closure/scope-trace.csv'), table);
  const rows = table.trim().split('\n').slice(1).map(line => line.split(','));
  assert.ok(rows.every(row => row.length === 11 && row.at(-1) === 'H1 已确认，H2 未签收'));
  assert.equal(rows.filter(row => row[2] === 'T30').length, 19);
  assert.ok(rows.find(r => r[0] === 'N07')[6].includes('sales.md#S1'));
  assert.ok(rows.find(r => r[0] === 'S01')[6].includes('system-settings.md#S1'));
  for (const [path, phrase] of [['docs/closure/cases.csv','N13'], ['docs/r0/inventory.md','I6'],
    ['docs/r0/system-settings.md','90 天'], ['docs/r0/master-data.md','M5'],
    ['docs/r1/finance.md','成本'], ['docs/closure/approval.json','H2']]) {
    assert.ok(read(path).includes(phrase));
    assert.throws(() => trace(file => file === path ? read(file).replace(phrase,'') : read(file)));
  }
});
