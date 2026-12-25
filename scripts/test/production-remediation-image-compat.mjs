// Inspect an already-loaded release image. Runs no API bootstrap or business action.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const [candidate, image] = process.argv.slice(2);
assert.match(candidate || '', /^[a-f0-9]{40}$/);
assert.match(image || '', /^sha256:[a-f0-9]{64}$/);
const root = fileURLToPath(new URL('../../', import.meta.url));
const docker = (...args) => execFileSync('docker', args, {encoding:'utf8', cwd:root}).trim();
const git = (...args) => execFileSync('git', args, {encoding:'utf8', cwd:root}).trim();
const revision = docker('image','inspect',image,'--format','{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}');
assert.equal(revision, image+' '+candidate);
// Main #709 reviewed 34 top-level migrations. Four more belong to this integration.
// Keep the list independent of the candidate. R0 uses its own data source and cold-install gate.
const modules = git('diff','--name-only','6bb88544275dfef591cb96c0078f73e88496433b',candidate,'--','apps/api/src/database/migrations')
  .split('\n').filter(file => /^apps\/api\/src\/database\/migrations\/\d{13}-\w+\.ts$/.test(file))
  .map(file=>file.split('/').pop().slice(0,-3));
assert.deepEqual(modules, [
  '1795400100000-ProductionDocumentContinuations',
  '1795400200000-ProductionFinanceReview',
  '1795400300000-CutoverStateReceipts',
  '1795478400000-EggWithdrawalReview',
  '1795500000000-VetMaterialAllocation',
  '1795500100000-VetMaterialIdentity',
  '1795564800000-EggSourceChanges',
  '1795564900000-EggCollectionProductionDay',
  '1795565000000-ApprovedEggProductDomainExtension',
  '1795565100000-LegacyMobileProductionSummary',
  '1795565200000-FarmMedicineInboundReceipts',
  '1795565300000-ScopedFarmFeedLedger',
  '1795651200000-EggSourceIndependentPermissions',
  '1795654800000-EggSourceHouseContract',
  '1795658400000-EggSourceLegacyCreationGate',
  '1795658500000-InventoryStocktakeSubmissions',
  '1795658600000-WarehouseDailyCloseCapture',
  '1795658700000-TransferCostEvidence',
  '1795658800000-EggSourceStandardGrants',
  '1795658900000-EggSourceCutoverEvidence',
  '1795659000000-EggSourceOperationReceipts',
  '1795719000000-EnsureFinanceApPaymentAllocations',
  '1795800000000-PackagingShiftCloseSnapshot',
  '1796130000000-EggInventoryDaily',
  '1796131000000-FarmFeedCutoverControl',
  '1796131100000-FeedOutboundSnapshots',
  '1796131200000-RetireLegacyFarmFeedLedger',
  '1796302800000-EggTestCaseCorrection',
  '1796475600000-FlockArFxPilot',
  '1796644800000-DongpengTestBaselineInventory',
  '1796731200000-FlockArCurrencyPolicies',
  '1796731300000-FlockArCompanyFxControls',
  '1796731400000-FlockArRuntimeActivations',
  '1796821200000-FlockArManualFxRanges',
  '1797390000000-F05ScopeResolver',
  '1797989403782-ProductionHandoverCustody',
  '1797991676658-ProductionCustodySplit',
  '1798078208917-StockCostOwnership',
], 'expected reviewed post-20 extension set');
const code = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createHash} = require('node:crypto');
require('reflect-metadata');
const base = '/app/dist/';
const contract = require(base+'common/database/api-bootstrap-schema-contract.json');
const guard = require(base+'common/guards/menu.guard.js');
const registry = require(base+'common/guards/menu-registry.service.js');
const finance = require(base+'modules/sales-v2/controllers/production-finance-review.controller.js');
assert.equal(typeof registry.hydrateMenuRegistry,'function');
const policy = Reflect.getMetadata(guard.REQUIRE_MENU_KEY,finance.ProductionFinanceReviewController);
assert.ok([policy,...(policy.altPermissions||[])].some(rule=>rule.menu==='MENU_PROD_FIN_REVIEW' && rule.perm==='V'));
const hashes = {};
for (const stem of JSON.parse(process.argv[1])) {
  const file = base+'database/migrations/'+stem+'.js';
  const [stamp,name] = stem.split('-');
  assert.equal(typeof require(file)[name+stamp],'function');
  hashes[stem] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
console.log(JSON.stringify({contract,hashes}));
`;
const result = JSON.parse(docker('run','--rm','--pull=never','--network','none','--read-only','--user','phoenix',
  '--entrypoint','node',image,'-e',code,JSON.stringify(modules)));
assert.deepEqual(result.contract,JSON.parse(git('show',candidate+':apps/api/src/common/database/api-bootstrap-schema-contract.json')));
console.log(JSON.stringify({candidate,image,bootstrapContract:true,financeReadPermission:'MENU_PROD_FIN_REVIEW:V',compiled:result.hashes}));
