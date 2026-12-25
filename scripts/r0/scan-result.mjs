import { readFileSync } from 'node:fs';

import { pathToFileURL } from 'node:url';

export function assess(report, kind) {
  if (!['image', 'source'].includes(kind) || !Array.isArray(report?.Results) ||
    report.SchemaVersion !== 2 || !report.Results.length) throw new Error('missing Trivy evidence');
  const counts = { vulnerabilities: 0, secrets: 0, configuration: 0 };
  let packages = 0;
  const advisories = new Set();
  let critical = 0;
  let lockfile = false;
  for (const row of report.Results) {
    packages += (row.Packages || []).length;
    if (row.Target === 'pnpm-lock.yaml' && row.Packages?.length) lockfile = true;
    counts.vulnerabilities += (row.Vulnerabilities || []).length;
    for (const finding of row.Vulnerabilities || []) {
      if (finding.VulnerabilityID) advisories.add(finding.VulnerabilityID);
      if (finding.Severity === 'CRITICAL') critical++;
    }
    counts.secrets += (row.Secrets || []).length;
    counts.configuration += (row.Misconfigurations || []).filter(f => f.Status === 'FAIL').length;
  }
  if (!packages || (kind === 'source' && !lockfile)) throw new Error('missing package inventory');
  return { kind, packages, ...counts, critical, advisoryCount: advisories.size, passed: Object.values(counts).every(n => n === 0) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = assess(JSON.parse(readFileSync(0, 'utf8')), process.argv[2]);
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
  } catch {
    console.error('R0_HOLD=incomplete_scan');
    process.exitCode = 2;
  }
}
