#!/usr/bin/env node

import { changedFiles, reviewText } from './changed-for-review.mjs';

const baseRef = process.env.SECURITY_BASE_REF || process.env.GITHUB_BASE_REF || 'main';
const headRef = process.env.SECURITY_HEAD_REF || 'HEAD';
const allowSecurityTouch = process.env.ALLOW_SECURITY_TOUCH === 'true';

const fileAllowlist = [
  /^docs\//,
  /^\.github\/pull_request_template\.md$/,
  /^\.github\/workflows\/ci-/,
  /^scripts\/ci\//,
];

const sourceFile = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

const checks = [
  {
    name: 'public auth bypass decorator',
    pattern: /@(Public|SkipAuth|AllowAnonymous)\b|['"`](isPublic|skipAuth|allowAnonymous)['"`]\s*[:,]/,
    severity: 'fail',
  },
  {
    name: 'JWT fallback/env drift',
    pattern: /\b(FALLBACK_SECRET|DEV_ONLY_INSECURE_FALLBACK|process\.env\.JWT(?!_SECRET(?:_PREV)?\b)|JWT_SECRET\s*\|\|)/,
    severity: 'fail',
  },
  {
    name: 'sensitive logging',
    pattern: /console\.(log|warn|error|info|debug)\([^;\n]*(password|token|authorization|cookie|secret|signature|nonce|jwt|access_token)/i,
    severity: 'fail',
  },
  {
    name: 'Chanjet callback/signature critical path',
    pattern: /(chanjet|yonyou|callback|webhook|signature|nonce|timestamp)/i,
    severity: 'fail',
    pathPattern: /^apps\/api\/src\//,
  },
];

const files = changedFiles(baseRef, headRef).filter((file) => sourceFile.test(file));
const findings = [];

for (const file of files) {
  if (fileAllowlist.some((pattern) => pattern.test(file))) continue;

  const content = reviewText(file);
  if (content === null) continue;
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    for (const check of checks) {
      if (check.pathPattern && !check.pathPattern.test(file)) continue;
      if (check.pattern.test(lines[i])) {
        findings.push({
          file,
          line: i + 1,
          check: check.name,
        });
      }
    }
  }
}

console.log(`check-security-regression: ${files.length} changed source file(s) inspected`);

if (findings.length) {
  for (const f of findings) {
    console.error(`SECURITY_REGRESSION: ${f.check}: ${f.file}:${f.line}`);
  }

  if (!allowSecurityTouch) {
    console.error('Result: FAIL. Security-sensitive change requires review or ALLOW_SECURITY_TOUCH=true.');
    process.exit(1);
  }

  console.warn('Result: WARN. Security-sensitive change allowed by explicit override.');
  process.exit(0);
}

console.log('Result: PASS. No security regression signal found in changed source files.');
