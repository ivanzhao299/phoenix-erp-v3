// Identifiers for isolated technical tests. These are not an acceptance roster.
export const syntheticCases = Object.freeze(['P01','P02','N13','N14',
  ...Array.from({length:46}, (_, i) => 'Z' + String(i+1).padStart(2,'0'))]);
export const retiredTables = Object.freeze(['sys_settings','sys_cron_heartbeat','wms_zones',
  'brd_immune_plans','brd_withdrawal_alerts','pkg_label_print_logs','pkg_qc_inspections',
  'qa_inspections','qa_non_conformance']);
