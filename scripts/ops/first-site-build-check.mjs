// Compare the actual Next standalone artifact with the API boot setting before opening traffic.
import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const flags = manifest.headers.filter(rule => rule.source === '/(.*)')
  .flatMap(rule => rule.headers).filter(h => h.key.toLowerCase() === 'x-phoenix-web-first-site');
const expected = process.env.PHOENIX_FIRST_SITE_HOUSE?.trim() ? '1' : '0';
if (flags.length !== 1 || flags[0].value !== expected || process.env.PHOENIX_WEB_FIRST_SITE !== expected) {
  throw new Error('FIRST_SITE_BUILD_MISMATCH');
}
console.log('Web artifact and API mode agree', expected);
