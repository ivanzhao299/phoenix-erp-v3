import assert from 'node:assert/strict';
import test from 'node:test';
import { operatorKey, prepareOperatorConfig } from './feed-cutover-operator-config.mjs';

test('appends to an existing roster and preserves neighboring records', () => {
  const source = '# comment\nUNCHANGED="placeholder\nmultiline"\n' + operatorKey + '=" 12,34 "\nOTHER=value\n';
  assert.deepEqual(prepareOperatorConfig(source, ' 12,34 ', '96'), {
    source: source.replace(operatorKey + '=" 12,34 "', operatorKey + '=12,34,96'),
    value: '12,34,96',
    changed: true,
  });
});

test('initializes the key and is byte-preserving when the user is already configured', () => {
  const original = 'UNCHANGED=value';
  const result = prepareOperatorConfig(original, '', '96');
  assert.equal(result.source, original + '\n' + operatorKey + '=96\n');
  assert.deepEqual(prepareOperatorConfig(result.source, '96', '96'), { ...result, changed: false });
});

test('fails closed for invalid identities, malformed rosters and duplicate dotenv records', () => {
  for (const userId of ['0', '096', '96,97', '9223372036854775808']) {
    assert.throws(() => prepareOperatorConfig('', '', userId), /USER_ID/);
  }
  assert.throws(() => prepareOperatorConfig('', '12,,34', '96'), /EXISTING_ROSTER/);
  const duplicate = operatorKey + '=12\n' + operatorKey + '=34\n';
  assert.throws(() => prepareOperatorConfig(duplicate, '34', '96'), /AMBIGUOUS_RECORD/);
});

test('a roster-like line inside a multiline value remains untouched', () => {
  const source = 'OTHER="start\n' + operatorKey + '=12\nend"\n';
  const result = prepareOperatorConfig(source, '', '96');
  assert.equal(result.source, source + operatorKey + '=96\n');
  assert.equal(result.value, '96');
});
