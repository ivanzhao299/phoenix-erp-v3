import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const [, , destination, inventory] = process.argv;
const canonicalLegacy = readdirSync('apps/api/migrations').filter(file => /^2026.*\.sql$/.test(file)).sort();
const retiredTypeorm = JSON.parse(readFileSync('scripts/ci/retired-typeorm-migrations.json', 'utf8'));
const canonicalTypeorm = JSON.parse(inventory);
if (!Array.isArray(canonicalTypeorm) || !canonicalTypeorm.length) throw Error('missing candidate migrations');
writeFileSync(destination, JSON.stringify({ canonicalTypeorm, canonicalLegacy, retiredTypeorm }));
