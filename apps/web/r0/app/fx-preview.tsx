import { useState, type FormEvent } from 'react';
import { request, useOffline } from './client';
import { money } from './trial-panel';

export type Rate = {
  id: string; code: string; version: number; rate: string; stage: string; unitId: string;
  fromCurrency: string; use: string; from: string; until: string;
};
type Gains = {first:string; mark:string; reverse:string; last:string; realized:string};
type Boundary = { period:string; zone:string; markAt:string; reverseAt:string; nextPeriod:string };
type Result = {
  boundary: Boundary;
  currency: string; foreign: string; digits: number; fromDigits: number; paid: string;
  stages: (Rate & {raw: string; local: string; at: string; released: string; remaining: string;
    carrying: string; gain: string; payableGain: string})[];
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
  const [parts, setParts] = useState(0);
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
      const period = form.get('previewPeriod');
      const boundary = await request<Boundary>('fxBoard', { warehouse, preview:'boundary', period });
      const at = Object.fromEntries(times.map(([key]) => {
        if (key === 'markAt') return [key, boundary.markAt];
        const time = new Date(String(form.get(key)) + 'Z');
        if (!Number.isFinite(time.getTime())) throw new Error('请填写有效的 UTC 时刻');
        return [key, time.toISOString()];
      }));
      function price(use: string, when: string) {
        const row = active.find(r => r.unitId === unitId && r.use === use && r.from <= when && when < r.until);
        return row ? {id:row.id,version:row.version,rate:row.rate} : null;
      }
      const prices = times.map(([key, , use]) => price(use, at[key]));
      const installments = Array.from({length: parts}, (_, i) => {
        const instant = new Date(String(form.get('partAt' + i)) + 'Z');
        if (!Number.isFinite(instant.getTime())) throw new Error('请核对中间收付时刻');
        const when = instant.toISOString();
        return { at:when, amount:form.get('partAmount' + i), price:price('收付', when) };
      });
      const response = await request<{preview:Result}>('fxBoard', {
        warehouse, preview:'settlement', unitId, period, ...at, prices, installments,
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
      <p>按公司时区确定月末。交易和首次收付在所选月份，尾款在次月。时间用 UTC 填写，试算不记账。</p>
      <form onSubmit={calculate} onChange={() => { show(undefined); fail(''); }}>
        <fieldset disabled={busy}>
          <label>试算原币
            <select name="previewUnit" required>
              {[...units].map(([id,label]) => <option value={id} key={id}>{label}</option>)}
            </select>
          </label>
          <label>原币总额<input name="principal" inputMode="decimal" required /></label>
          <label>首次收付原额<input name="firstAmount" inputMode="decimal" required /></label>
          <label>公司重估期间<input type="month" name="previewPeriod" required /></label>
          {times.filter(([key]) => key !== 'markAt').map(([key,label]) => <label key={key}>{label}时刻（UTC）
            <input type="datetime-local" name={key} step="1" required />
          </label>)}
          {Array.from({length:parts}, (_, i) => (
            <fieldset key={i}>
              <legend>中间收付第 {i+1} 笔</legend>
              <label>中间收付原额<input name={'partAmount'+i} inputMode="decimal" required /></label>
              <label>中间收付时刻（UTC）<input type="datetime-local" name={'partAt'+i} step="1" required /></label>
            </fieldset>
          ))}
          <button type="button" disabled={parts >= 30}
            onClick={() => { setParts(parts+1); show(undefined); fail(''); }}>增加中间收付</button>
          {parts > 0 && <button type="button"
            onClick={() => { setParts(parts-1); show(undefined); fail(''); }}>移除末笔中间收付</button>}
          <button type="submit" disabled={offline || busy}>按核准报价试算</button>
        </fieldset>
      </form>
      {error && <p role="alert" className="bad">{error}</p>}
      {result && !offline && <div role="status">
        <p>{result.boundary.period} 期末（{result.boundary.zone}）{result.boundary.markAt}</p>
        <p>{result.boundary.nextPeriod} 转回时刻 {result.boundary.reverseAt}</p>
        {result.stages.map((s,i) => <p key={i}>
          {i === 1 ? '首次收付' : i === result.stages.length - 1 ? '尾款' : s.use} · {s.at} · {s.code} 第 {s.version} 版 · {money(s.raw,result.fromDigits)} {result.foreign}
          {' × '}{s.rate} = {money(s.local,result.digits)} {result.currency}
          {s.use === '收付' && <><br />冲销账面 {money(s.released,result.digits)}
            {' · 应收损益 '}{money(s.gain,result.digits)} · 应付损益 {money(s.payableGain,result.digits)}
            {' · 未结原币 '}{money(s.remaining,result.fromDigits)} · 未结账面 {money(s.carrying,result.digits)}</>}
          {s.use === '期末' && <><br />重估前账面 {money(s.carrying,result.digits)} · 重估后账面 {money(s.local,result.digits)}</>}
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
