#!/usr/bin/env node

import { changedFiles, reviewText } from './changed-for-review.mjs';

const baseRef = process.env.FREEZE_BASE_REF || process.env.GITHUB_BASE_REF || 'main';
const headRef = process.env.FREEZE_HEAD_REF || 'HEAD';
const allowFreezeTouch = process.env.ALLOW_FREEZE_TOUCH === 'true';

const frozenPathChecks = [
  {
    name: 'migration files',
    pattern: /(^|\/)(migrations?\/|.*migration.*\.(sql|ts|js|mjs)$|apps\/api\/src\/database\/migrations\/)/i,
  },
  {
    name: 'api/web application paths',
    pattern: /^apps\/(api|web)\//i,
  },
  {
    name: 'entity paths',
    pattern: /(^|\/)(entities\/|.*\.entity\.ts$)/i,
  },
  {
    name: 'database/typeorm paths',
    pattern: /(^|\/)(data-source|typeorm|database)(\/|\.|$)/i,
  },
  {
    name: 'procurement core business',
    pattern: /apps\/(api|web)\/src\/.*(procurement|purchase|prc)/i,
  },
  {
    name: 'sales/POS core business',
    pattern: /apps\/(api|web)\/src\/.*(sales|sal-|sal_|pos|store-pos)/i,
  },
  {
    name: 'finance core business',
    pattern: /apps\/(api|web)\/src\/.*(finance|fin-|fin_|cash|ledger|invoice|payable|receivable)/i,
  },
  {
    name: 'permission/RBAC/Auth business logic',
    pattern: /apps\/api\/src\/.*(auth|rbac|permission|permissions|role|roles|guard|jwt|datascope|data-scope)/i,
  },
  {
    name: 'Chanjet/Yonyou integration business',
    pattern: /apps\/api\/src\/.*(chanjet|yonyou|webhook|signature|nonce|timestamp)/i,
  },
  {
    name: 'production deploy chain',
    pattern: /(^|\/)(docker-compose\.yml|nginx\/|deploy\/|apps\/api\/Dockerfile|apps\/web\/Dockerfile)$/i,
  },
];

const contentChecks = [
  {
    name: 'destructive schema change',
    pattern: /\bdrop\s+column\b/i,
  },
  {
    name: 'table DDL',
    pattern: /\b(create|alter|drop)\s+table\b|queryRunner\.(createTable|dropTable|addColumn|dropColumn|renameColumn)/i,
  },
  {
    name: 'entity declaration',
    pattern: /@Entity\s*\(|class\s+\w+Entity\b/i,
  },
];

function isDocsOnlyText(file) {
  return file.startsWith('docs/') || file.endsWith('.md') || file.endsWith('.mdx');
}

function isOpsTooling(file) {
  return file.startsWith('scripts/ci/') || file.startsWith('scripts/ops/');
}

const files = changedFiles(baseRef, headRef);
const violations = [];
let frozenPathHits = 0;
let contentHits = 0;
let skippedDocsOnlyTextScan = 0;

for (const file of files) {
  for (const check of frozenPathChecks) {
    if (check.pattern.test(file)) {
      frozenPathHits += 1;
      violations.push({ file, check: check.name });
    }
  }

  if (isDocsOnlyText(file)) {
    skippedDocsOnlyTextScan += 1;
    continue;
  }

  if (isOpsTooling(file)) {
    continue;
  }

  const content = reviewText(file);
  if (content === null) continue;
  for (const check of contentChecks) {
    if (check.pattern.test(content)) {
      contentHits += 1;
      violations.push({ file, check: check.name });
    }
  }
}

console.log(`check-freeze-boundaries: ${files.length} changed file(s) inspected`);
console.log(`check-freeze-boundaries: ${skippedDocsOnlyTextScan} docs-only text scan(s) skipped`);
console.log(`check-freeze-boundaries: ${frozenPathHits} frozen path hit(s)`);
console.log(`check-freeze-boundaries: ${contentHits} content hit(s)`);

if (violations.length) {
  for (const v of violations) {
    console.error(`FREEZE_BOUNDARY: ${v.check}: ${v.file}`);
  }

  if (!allowFreezeTouch) {
    console.error('Result: FAIL. Frozen boundary touched without ALLOW_FREEZE_TOUCH=true.');
    process.exit(1);
  }

  console.warn('Result: WARN. Frozen boundary touched with explicit override.');
  process.exit(0);
}

console.log('Result: PASS. No frozen boundary touched.');
