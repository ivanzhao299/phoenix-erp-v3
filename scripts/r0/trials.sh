# The caller must own a newly installed, disposable fixture. These are not release approvals.
enable_trials() {
  [[ "$purpose:$R0_DATABASE" == r0preview:phoenix_r0_preview || "$purpose:$R0_DATABASE" == r0accept:phoenix_r0_first ]] || return 2
  [[ $(local_db -c 'SELECT count(*) FROM r3_trial') == 0 ]] || return 2
  if [[ -z $1 ]]; then echo R3_TRIALS=OFF; return; fi
  [[ $1 =~ ^3[1-7](,3[1-7])*$ ]] || return 2
  local ids
  IFS=, read -ra ids <<< "$1"
  [[ $(printf '%s\n' "${ids[@]}" | sort -u | wc -l) == "${#ids[@]}" ]] || return 2
  local_db -c "INSERT INTO r3_trial(module,instance,candidate,enabled)
   SELECT m,instance,CASE WHEN m IN ('35','37') THEN 'Capital1798135200000'
       WHEN m IN ('33','34') THEN 'International1798131600000' ELSE 'Expansion1798128000000' END,true
   FROM r0_installation CROSS JOIN unnest(string_to_array('$1',',')) AS m"
  echo "R3_TRIALS=$1"
}
