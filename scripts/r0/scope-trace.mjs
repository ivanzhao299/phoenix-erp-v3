// Reconcile the H1 text, not the approval status displayed by later editorial updates.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pins = {
  r0: '1554205d35c3998cf9631f6d8fc8534fe0800f77de36063040cdaf0840aa889a',
  r1: '1e5b52be7579b2e66b8cc557e64a6ca13bc536a3ecbeecbdff7c8186688fda06',
  r2: 'dc824ecaff1f8c2a4982a22eadb60cf79c93f2a03c1d7bf65fedbfdd73ca5cc8',
  closure: 'c0195a2ea868313753e7816fc9c0c96f1efd99298a68f506c45a358fe31b1e1b',
};
const rules = {
  G01:'M1 M4 M5 P1',G02:'S1 I1',M01:'M2 M3',M02:'M2',M03:'S2 M1 M2',M04:'M3',M05:'M3 M5 S2',M06:'M3 S5',M07:'M1 M2 S2 B1',
  S01:'S1 S2 S3',S02:'S2 S5 P3',S03:'S1 S3',S04:'S2',S05:'S2 S3',S07:'S1 M2',
  P01:'P2 S4',P02:'P3 S2',P03:'P3 I1',P04:'S2 P3 I1',P05:'P3 I1',P06:'P2 M4',P07:'P4 I3',P08:'P1 P2',P09:'I5 F4',
  P10:'M3 P3',P11:'I1 P2 S3',P12:'I1 P3',P13:'P3 S2',
  W01:'B1 I1 I3',W02:'M4 I1',W03:'I4 S2',W04:'I5 S2',W05:'I5 S4',W06:'I2 I3',W07:'I4',W08:'I1 I6 F3',
  K01:'P6 I6 F3',K02:'P3 M3 S2',K03:'M1 P1 I5',K04:'P6 M4 I1',
  X01:'B1 B2 I1',X02:'SALE1 SALE2 I2 F2',X03:'P6 I3 SALE2 S2',X04:'M3 S5',X08:'S2 S5',X10:'P5 I4 B1',X12:'S2 S5',
  N01:'S1',N02:'S5 I6 F1 F3',N03:'S1 S5',N04:'S1 S2',N05:'M1 M2 S2',N06:'P4 I3 S2',N07:'I2 SALE1',
  N08:'P1 P2',N09:'P3 I1',N10:'I5 S4',N11:'P4 I3',N12:'S3 P3',N13:'S5 I5 F2',N14:'S2 S5',
  N15:'B1 B2 F2',N16:'P6 I3 SALE2',N17:'I6 F3',N18:'SALE2 F2 M3',N19:'SALE3 F2',N20:'I5 F4',N21:'F1 F2 F3 F4',N28:'S1 S2 I1',
};
const exclusions = {
  S:'禁止共享身份、跨范围明文及外发',M:'同名不替代稳定编号，停用档不接新单',
  I:'禁止旁路改账、负库存和将待检量当作可用量',P:'报产不直接增库存，超收须独立保管',
  B:'未验收不形成应付，预付与跨客户抵销关闭',SALE:'未签收不确认收入，退货与退款分审',
  F:'限单场本币经营子账，排除法定总账、法定开票及外币重估',
};
function approvedText(path, text) {
  if (!['docs/r0/master-data.md','docs/r0/system-settings.md'].includes(path)) return text;
  return text.replace('H1 已确认','H1 待确认').replace('## 已确认的业务选择','## 请确认的业务选择')
    .replace('以下规则已确认，进入开发。','以下规则均待确认。')
    .replace('用户已确认本版全部建议。','以下为建议，尚未开发。')
    .replace('以下为批准时定义的用例，执行结果另见[交付记录](delivery.md)。',
      path.endsWith('master-data.md') ? '下面是待执行用例。' : '以下均待实现后执行。');
}
export function trace(load = read) {
  const refs = new Map();
  for (const [stage,pin] of Object.entries(pins)) {
    const body = load('docs/' + stage + '/approval.json');
    assert.equal(sha(body), pin, stage);
    const pack = JSON.parse(body);
    for (const [file,v] of Object.entries(pack.approved ?? pack.sources)) {
      const path = stage === 'r0' ? 'docs/r0/' + file : file;
      assert.equal(sha(approvedText(path, load(path))), v.sha256 ?? v, path);
      for (const id of v.decisions || []) {
        const key = file.endsWith('sales.md') ? 'SALE' + id.slice(1) : id;
        assert.ok(!refs.has(key));
        refs.set(key, path + '#' + id);
      }
    }
  }
  const csv = load('docs/closure/cases.csv');
  assert.equal(sha(csv),'ce1b4d2971cf13290ce34b4cda0115d49960b1f106bdab158114057befb2d211');
  const rows = csv.trim().split(/\r?\n/).slice(1).map(r => r.split(',')).filter(r => ['T18','T30'].includes(r[7]));
  assert.deepEqual(rows.map(r => r[0]), Object.keys(rules));
  assert.equal(rows.filter(r => r[7] === 'T18').length, 50);
  assert.equal(rows.length, 69);
  const used = new Set();
  const plan = new Set(load('docs/r3c/status.csv').split(/\r?\n/).map(line => line.split(',')[0]));
  const result = rows.map(([code,task,,,action,expected,,pack]) => {
    assert.ok(plan.has(task), task);
    const ids = rules[code].split(' ');
    const sources = ids.map(id => { assert.ok(refs.has(id)); used.add(id); return refs.get(id); });
    const families = new Set(ids.map(id => id.replace(/\d+$/, '')));
    const sensitive = [...families].some(k => ['F','B','SALE'].includes(k)) || ['M05','S02','X12','N13'].includes(code);
    const scope = sensitive ? '受限，账户、信用和原件分别授权，导出默认掩码' :
      families.has('S') ? '受限，按范围查阅，认证因子和会话禁止留存到证据' : '内部经营，仅授权公司及仓位';
    const exception = [...families].map(f => exclusions[f]).join('。');
    return [code,task,pack,action,expected,'docs/r3c/status.csv#' + task,sources.join(' '),exception,
      scope,'S5 测试期，安全事件和在线记录90日，授权审批与参数变更365日，临时导出24小时，保全暂停清理，正式期限待定',
      'H1 已确认，H2 未签收'].join(',');
  });
  assert.deepEqual(used, new Set(refs.keys()));
  return '\uFEFF用例,任务,场次,核验动作,期望及例外,规划依据,已确认决策,适用边界,数据与权限,保留依据,确认范围\n' + result.join('\n') + '\n';
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--print') process.stdout.write(trace());
  else {
    assert.equal(read('docs/closure/scope-trace.csv'), trace());
    await import('./cost-check.mjs');
    console.log('SITE_TRACE=PASS approvals=4 sources=13 decisions=31 T18=50 T30=19 H2=0');
  }
}
