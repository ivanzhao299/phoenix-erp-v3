import test from 'node:test';
import assert from 'node:assert/strict';
import { changedFiles, eventRange, reviewText } from './changed-for-review.mjs';
import { readFileSync } from 'node:fs';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
test('the event selects the exact base even after main advances', () => {
  for (const [name, payload] of [['push',{before:a,after:b}],['pull_request',{pull_request:{base:{sha:a}}}],
    ['pull_request_review',{pull_request:{base:{sha:a}}}],
    ['merge_group',{merge_group:{base_sha:a,head_sha:b}}]]) {
    assert.deepEqual(eventRange(name,payload,b),[a,b]);
    assert.throws(() => eventRange(name,{},b));
    assert.throws(() => eventRange(name,payload,a));
  }
  assert.throws(() => eventRange('push',{before:'0'.repeat(40),after:b},b));
  assert.throws(() => eventRange('push',{before:a,after:a},b));
});
test('every Git read is mandatory, including index, working tree and untracked paths', () => {
  for (let fail = 0; fail < 7; fail++) {
    let i = 0;
    const run = args => {
      if (i++ === fail) throw Error('spawnSync git EPERM');
      if (args[0] === 'rev-parse') return args.at(-1).includes('main') ? a : b;
      return '';
    };
    assert.throws(() => changedFiles('main','HEAD',{},run), /EPERM/);
  }
});
test('diff paths preserve whitespace, deleted paths, Unicode and renames', () => {
  const output = ['旧文件.ts\0new name.ts\0','new name.ts\0',' dir/test.ts\0','本地.ts\0'];
  const run = args => {
    if (args[0] === 'rev-parse') return args.at(-1).includes('main') ? a : b;
    assert.ok(args.includes('-z'));
    if (args[0] === 'diff') assert.ok(args.includes('--no-renames'));
    return output.shift();
  };
  assert.deepEqual(changedFiles('main','HEAD',{},run),[' dir/test.ts','new name.ts','旧文件.ts','本地.ts']);
  assert.throws(() => changedFiles('main','HEAD',{},args => args[0] === 'rev-parse' ? b : 'truncated'));
  assert.throws(() => reviewText('../file'));
  assert.throws(() => reviewText('.git/config'));
});
test('both gates use the shared collector, and security findings do not print matching source text', () => {
  for (const name of ['check-security-regression','check-freeze-boundaries']) {
    const source = readFileSync(new URL('./'+name+'.mjs',import.meta.url),'utf8');
    assert.match(source,/changedFiles\(baseRef, headRef\)/);
    assert.match(source,/reviewText\(file\)/);
    assert.doesNotMatch(source,/f\.text|HEAD~1|execFileSync|isExistingReadableFile/);
  }
});
