import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

type State = 'LEGACY' | 'FROZEN' | 'SIGNED' | 'OPEN' | 'PAUSED';
type FarmKey = { companyCode: string; farmCode: string };
type Control = { state: State; version: number; legacy_write_allowed: boolean; legacy_retired: boolean; cutover_day: string | null; today: string; farms: FarmKey[] };
type Command = { action: string; version?: number; receipt: string; reason: string; date?: string; farms?: FarmKey[]; allowLegacyWrites?: boolean; confirmAllLegacyRowsAreTestData?: true };

export function feedBusinessDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('请选择有效的业务日期');
  }
  return value;
}

export async function readFeedControl(db: EntityManager, lock?: 'share' | 'update'): Promise<Control | null> {
  const clause = lock === 'share' ? 'FOR SHARE' : lock === 'update' ? 'FOR UPDATE' : '';
  const [control] = await db.query(`SELECT state,version,legacy_write_allowed,legacy_retired,cutover_day::text,farms FROM farm_feed_cutover WHERE id=1 ${clause}`);
  if (!control) return null;
  const [{ today }] = await db.query("SELECT (clock_timestamp() AT TIME ZONE 'Asia/Singapore')::date::text AS today");
  return { ...control, today };
}

function legacyAllowed(control: Control | null): boolean {
  return control?.state === 'LEGACY' && !control.legacy_retired && control.legacy_write_allowed && process.env.FARM_FEED_SCOPED_WRITES?.trim() !== '*';
}

export function legacyFeedWritable(control: Control | null): boolean {
  return legacyAllowed(control);
}

export function scopedFeedWritable(control: Control | null, date: string, companyCode: unknown, farmCode: unknown): boolean {
  return control?.state === 'OPEN' && !!control.cutover_day && date >= control.cutover_day && date <= control.today &&
    control.farms.some(farm => farm.companyCode === companyCode && farm.farmCode === farmCode);
}

export async function requireFeedWrite(db: EntityManager, date: string, farm?: FarmKey) {
  const control = await readFeedControl(db, 'share');
  if (!control) throw new ServiceUnavailableException('饲料账尚未完成共享控制预置');
  const writable = farm ? scopedFeedWritable(control, date, farm.companyCode, farm.farmCode) :
    legacyAllowed(control) && date <= control.today;
  if (!writable) throw new ConflictException({
    code: 'FEED_LEDGER_WRITE_CLOSED', message: '所选业务日的饲料账尚未开放登记，请刷新后核对',
  });
}

function normalizeCommand(input: Record<string, unknown>): Command {
  const { action, version, receipt, reason, date, farms } = input;
  if (typeof action !== 'string' || !['BOOTSTRAP','FREEZE','ABORT','SIGN','OPEN','PAUSE','RESUME','ADD_FARMS','RETIRE_TEST_LEDGER'].includes(action) ||
      typeof receipt !== 'string' || !/^[a-zA-Z0-9_.:-]{1,96}$/.test(receipt) ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
    throw new BadRequestException('须提供有效的操作、凭据编号和原因');
  }
  if (action !== 'BOOTSTRAP' && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) {
    throw new BadRequestException('须提供有效的控制版本');
  }
  const command: Command = { action, receipt, reason: reason.trim() };
  if (action !== 'BOOTSTRAP') command.version = version as number;
  if (action === 'BOOTSTRAP') command.allowLegacyWrites = input.allowLegacyWrites === true;
  if (action === 'SIGN') command.date = feedBusinessDate(date);
  if (action === 'RETIRE_TEST_LEDGER') {
    if (input.confirmAllLegacyRowsAreTestData !== true) {
      throw new BadRequestException('须确认旧版饲料账全部为测试数据');
    }
    command.date = feedBusinessDate(date);
    command.confirmAllLegacyRowsAreTestData = true;
  }
  if (action === 'SIGN' || action === 'ADD_FARMS' || action === 'RETIRE_TEST_LEDGER') {
    if (!Array.isArray(farms) || !farms.length || farms.length > 1000) throw new BadRequestException('须提供交接场站清单');
    command.farms = farms.map(farm => {
      if (typeof farm?.companyCode !== 'string' || !farm.companyCode.trim() || farm.companyCode.length > 64 ||
          typeof farm?.farmCode !== 'string' || !farm.farmCode.trim() || farm.farmCode.length > 64) {
        throw new BadRequestException('交接场站的公司或农场编码无效');
      }
      return { companyCode: farm.companyCode, farmCode: farm.farmCode };
    }).sort((a, b) => a.companyCode.localeCompare(b.companyCode) || a.farmCode.localeCompare(b.farmCode));
    if (new Set(command.farms.map(farm => JSON.stringify(farm))).size !== command.farms.length) {
      throw new BadRequestException('交接场站不可重复');
    }
  }
  return command;
}

export async function changeFeedControl(db: EntityManager, input: Record<string, unknown>, operator: string) {
  const command = normalizeCommand(input);
  const { action, version, receipt } = command;
  return db.transaction(async tx => {
    const inserted = action === 'BOOTSTRAP'
      ? await tx.query(
        "INSERT INTO farm_feed_cutover(id,state,legacy_write_allowed) VALUES(1,'LEGACY',$1) ON CONFLICT DO NOTHING RETURNING id",
        [command.allowLegacyWrites === true && process.env.FARM_FEED_SCOPED_WRITES?.trim() !== '*'],
      )
      : [];
    const control = await readFeedControl(tx, 'update');
    if (!control) throw new ServiceUnavailableException('须先预置饲料账控制记录');
    const [prior] = await tx.query(
      'SELECT response, operator=$2 AND request=$3::jsonb AS matches FROM farm_feed_cutover_audit WHERE receipt=$1',
      [receipt, operator, JSON.stringify(command)],
    );
    if (prior) {
      if (!prior.matches) throw new ConflictException('此凭据编号对应其他操作');
      return prior.response;
    }
    if (action === 'BOOTSTRAP' ? !inserted.length : control.version !== version) {
      throw new ConflictException('饲料账控制记录已存在或版本已变，请复核后重试');
    }
    let state = control.state;
    let date = control.cutover_day;
    let farms = control.farms;
    let legacyRetired = control.legacy_retired;
    let legacyWriteAllowed = control.legacy_write_allowed;
    const invalidTransition = () => new ConflictException('当前状态或业务日不允许此切换操作');

    switch (action) {
      case 'BOOTSTRAP':
        break;
      case 'FREEZE':
        if (state !== 'LEGACY') throw invalidTransition();
        state = 'FROZEN';
        break;
      case 'ABORT':
        if (state !== 'FROZEN') throw invalidTransition();
        state = 'LEGACY';
        break;
      case 'SIGN': {
        if (state !== 'FROZEN' || !command.date || command.date <= control.today) throw invalidTransition();
        const [oldRow] = await tx.query('SELECT 1 FROM farm_feed_ledger WHERE ledger_date >= $1 LIMIT 1', [command.date]);
        if (oldRow) throw new ConflictException('拟定切换日或之后已有旧账，请核对原回执');
        date = command.date;
        farms = command.farms!;
        state = 'SIGNED';
        break;
      }
      case 'RETIRE_TEST_LEDGER': {
        if (state !== 'FROZEN' || command.date !== control.today) throw invalidTransition();
        const [pilotDay] = await tx.query(`SELECT 1 FROM jsonb_to_recordset($1::jsonb)
          AS selected("companyCode" text,"farmCode" text)
          JOIN farm_feed_days d ON d.company_code=selected."companyCode" AND d.farm_code=selected."farmCode"
          WHERE d.ledger_date >= $2::date LIMIT 1`, [JSON.stringify(command.farms), control.today]);
        if (pilotDay) throw new ConflictException('所选场当天或以后已有新版现场账，请先核对试点记录');
        date = command.date;
        farms = command.farms!;
        legacyRetired = true;
        legacyWriteAllowed = false;
        state = 'OPEN';
        break;
      }
      case 'OPEN':
      case 'RESUME':
        if (state !== (action === 'OPEN' ? 'SIGNED' : 'PAUSED') || !date || date > control.today) throw invalidTransition();
        state = 'OPEN';
        break;
      case 'PAUSE':
        if (state !== 'OPEN') throw invalidTransition();
        state = 'PAUSED';
        break;
      case 'ADD_FARMS':
        if (!date) throw invalidTransition();
        if (command.farms!.some(farm => farms.some(existing =>
          existing.companyCode === farm.companyCode && existing.farmCode === farm.farmCode))) {
          throw new ConflictException('交接清单已包含该场站');
        }
        farms = farms.concat(command.farms!);
        break;
    }
    if (command.farms) {
      const [{ eligible }] = await tx.query(`SELECT COUNT(*)::integer AS eligible FROM jsonb_to_recordset($1::jsonb)
        AS x("companyCode" text,"farmCode" text) JOIN brd_farms f
        ON f.company_code=x."companyCode" AND f.farm_code=x."farmCode" WHERE f.status='ACTIVE'`,
      [JSON.stringify(command.farms)]);
      if (eligible !== command.farms.length) throw new BadRequestException('交接清单含停用或无效的公司和农场');
    }
    if (action !== 'BOOTSTRAP') {
      await tx.query('UPDATE farm_feed_cutover SET state=$1,cutover_day=$2,farms=$3,legacy_retired=$4,legacy_write_allowed=$5,version=version+1 WHERE id=1',
        [state, date, JSON.stringify(farms), legacyRetired, legacyWriteAllowed]);
    }
    const response = { state, date, version: action === 'BOOTSTRAP' ? 0 : control.version + 1, receipt, legacyRetired };
    await tx.query('INSERT INTO farm_feed_cutover_audit(receipt,operator,request,response) VALUES($1,$2,$3,$4)',
      [receipt, operator, JSON.stringify(command), JSON.stringify(response)]);
    return response;
  });
}
