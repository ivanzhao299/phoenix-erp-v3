import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const pendingByScope = {
  'flock-ar-company-1208': /^(?:1796731200000-FlockArCurrencyPolicies|1796731300000-FlockArCompanyFxControls 1796731400000-FlockArRuntimeActivations)$/,
  'flock-ar-manual-fx-1209': /^1796821200000-FlockArManualFxRanges$/,
  'dongpeng-1207': /^1796644800000-DongpengTestBaselineInventory$/,
  'flock-ar-fx-1205': /^1796475600000-FlockArFxPilot$/,
  'feed-ledger-1202': /^1796131000000-FarmFeedCutoverControl 1796131100000-FeedOutboundSnapshots 1796131200000-RetireLegacyFarmFeedLedger$/,
  'egg-inventory-daily-1202': /^1796130000000-EggInventoryDaily$/,
  'egg-test-case-1203': /^1796302800000-EggTestCaseCorrection$/,
  'packaging-shift-close-1128': /^1795800000000-PackagingShiftCloseSnapshot$/,
  'procurement-ap-1128': /^1795719000000-EnsureFinanceApPaymentAllocations$/,
  'egg-source-operations-1127': /^1795659000000-EggSourceOperationReceipts$/,
  'egg-source-retirement-1127': /^1795658900000-EggSourceCutoverEvidence$/,
  'egg-source-standard-1127': /^1795658800000-EggSourceStandardGrants$/,
  'egg-source-permissions-1126': /^1795651200000-EggSourceIndependentPermissions$/,
  'egg-source-house-1126': /^1795654800000-EggSourceHouseContract$/,
  'inventory-1127': /^1795658500000-InventoryStocktakeSubmissions 1795658600000-WarehouseDailyCloseCapture 1795658700000-TransferCostEvidence$/,
  'egg-source-legacy-creation-1126': /^1795658400000-EggSourceLegacyCreationGate$/,
};
export function parseInspectionReceipt(stdout, target, run, scope='egg-source-permissions-1126') {
  if (!Object.hasOwn(pendingByScope,scope)) throw new Error('INSPECTION_RECEIPT_INVALID_SCOPE');
  if (!/^[a-f0-9]{40}$/.test(target) || !/^[1-9][0-9]*-[1-9][0-9]*$/.test(run)) {
    throw new Error('INSPECTION_RECEIPT_INVALID_IDENTITY');
  }
  const lines = stdout.split(/\r?\n/);
  function read(key, expected) {
    const matches = lines.filter(line => line.startsWith(key + '='));
    const value = matches[0]?.slice(key.length + 1).trim();
    if (matches.length !== 1 || !expected.test(value)) throw new Error('INSPECTION_RECEIPT_INVALID_' + key);
    return value;
  }
  const ledgerSha256 = read('LEDGER_SHA256', /^[a-f0-9]{64}$/);
  const scopedInspectionSha256 = read('SCOPED_INSPECTION_SHA256', /^[a-f0-9]{64}$/);
  read('PENDING_MIGRATION_FILES', pendingByScope[scope]);
  read('VET_BACKUP_VOLUME', /^VERIFIED$/);
  read('INSPECT', /^COMPLETE$/);
  return { target, run, ledgerSha256, scopedInspectionSha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { REMOTE_STDOUT, INSPECTION_TARGET, INSPECTION_RUN, INSPECTION_SCOPE } = process.env;
  const receipt = parseInspectionReceipt(REMOTE_STDOUT ?? '', INSPECTION_TARGET, INSPECTION_RUN, INSPECTION_SCOPE);
  writeFileSync(process.argv[2], JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 });
}
