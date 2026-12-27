import { useState, type FormEvent } from 'react';
import { request, useOffline } from './client';
import { money } from './trial-panel';

export type Rate = {
  id: string; code: string; version: number; rate: string; stage: string; unitId: string;
  fromCurrency: string; use: string; from: string; until: string;
};
type Gains = {first:string; mark:string; reverse:string; last:string; realized:string};
type Result = {
  currency: string; foreign: string; digits: number; fromDigits: number; paid: string;
  stages: (Rate & {raw: string; local: string; at: string})[];
  receivable: Gains; payable: Gains;
};
const times = [
  ['initialAt','交易','交易'], ['firstAt','首次收付','收付'],
  ['markAt','期末','期末'], ['lastAt','尾款','收付'],
] as const;

export function FxPreview({ warehouse, rows, report }: {
  warehouse: string; rows: Rate[]; report: (e: unknown) => void;
}) {
  const active = rows.filter(r => r.stage === 'ACTIVE');
  const units = new Map(active.filter(r => r.use === '交易').map(r => [r.unitId,r.fromCurrency]));
  const offline = useOffline();
  const [result, show] = useState<Result>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  if (!units.size) return null;
  async function calculate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (offline || busy) return;
    const form = new FormData(e.currentTarget);
    const unitId = form.get('previewUnit');
    show(undefined);
    wait(true);
    fail('');
    try {
      const at = Object.fromEntries(times.map(([key]) => {
        const time = new Date(String(form.get(key)) + 'Z');
        if (!Number.isFinite(time.getTime())) throw new Error('请填写有效的 UTC 时刻');
        return [key, time.toISOString()];
      }));
      const prices = times.map(([key, , use]) => {
        const row = active.find(r => r.unitId === unitId && r.use === use && r.from <= at[key] && at[key] < r.until);
        return row ? {id:row.id,version:row.version,rate:row.rate} : null;
      });
      const response = await request<{preview:Result}>('fxBoard', {
        warehouse, preview:'settlement', unitId, ...at, prices,
        principal:form.get('principal'), firstAmount:form.get('firstAmount'),
      });
      show(response.preview);
    } catch (e) {
      if ((e as {status?:number}).status === 401) report(e);
      fail(e instanceof Error ? e.message : '试算失败，请刷新报价');
    } finally {
      wait(false);
    }
  }
  return (
    <details className="box">
      <summary>分次收付与汇差试算</summary>
      <p>按当前核准的直接报价计算。时刻均为 UTC，试算不记账，不替代历史单据。</p>
      <form onSubmit={calculate} onChange={() => { show(undefined); fail(''); }}>
        <fieldset disabled={busy}>
          <label>试算原币
            <select name="previewUnit" required>
              {[...units].map(([id,label]) => <option value={id} key={id}>{label}</option>)}
            </select>
          </label>
          <label>原币总额<input name="principal" inputMode="decimal" required /></label>
          <label>首次收付原额<input name="firstAmount" inputMode="decimal" required /></label>
          {times.map(([key,label]) => <label key={key}>{label}时刻（UTC）
            <input type="datetime-local" name={key} step="1" required />
          </label>)}
          <button type="submit" disabled={offline || busy}>按核准报价试算</button>
        </fieldset>
      </form>
      {error && <p role="alert" className="bad">{error}</p>}
      {result && !offline && <div role="status">
        {result.stages.map((s,i) => <p key={times[i][0]}>
          {times[i][1]} · {s.at} · {s.code} 第 {s.version} 版 · {money(s.raw,result.fromDigits)} {result.foreign}
          {' × '}{s.rate} = {money(s.local,result.digits)} {result.currency}
        </p>)}
        <strong>累计收付折合 {money(result.paid,result.digits)} {result.currency}</strong>
        {[result.receivable,result.payable].map((g,i) => <p key={i}>
          {i === 0 ? '应收' : '应付'}累计已实现损益 {money(g.realized,result.digits)}
          {' · 首次 '}{money(g.first,result.digits)} · 期末重估 {money(g.mark,result.digits)}
          {' · 次期转回 '}{money(g.reverse,result.digits)} · 尾款 {money(g.last,result.digits)}
        </p>)}
      </div>}
    </details>
  );
}
