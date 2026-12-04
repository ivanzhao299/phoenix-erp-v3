import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { ClsService } from 'nestjs-cls';
import { DataSource, EntityManager } from 'typeorm';
import { createHash } from 'node:crypto';
import { BackgroundTaskService } from '../background-control/background-task.service';
import { OrgOwnershipService } from '../org/services/org-ownership.service';
import type { DataScopeContext } from '../org/services/data-scope.service';
import {
  eggDailyWarehouseCandidates,
  verifyCsjsCustodyCorrection,
  type EggDailyCustodyCorrection,
} from './egg-daily-custody';
import {
  buildEggDay,
  EggDayColumn,
  EggDayFact,
  eggDayWindow,
  laoInventoryDay,
} from './egg-daily-report';

type ReportColumn = ReturnType<typeof buildEggDay>['columns'][number];
const custodyChangedDuringRead = Symbol('custodyChangedDuringRead');

interface Farm {
  code: string;
  name: string;
  company: string;
  warehouses: string[];
  complete: boolean;
}

function sealScope(farm: Farm) {
  return createHash('sha256')
    .update(JSON.stringify([farm.company, farm.complete, farm.warehouses]))
    .digest('hex');
}

@Injectable()
export class EggDailyService {
  private readonly logger = new Logger(EggDailyService.name);
  constructor(
    private readonly db: DataSource,
    private readonly cls: ClsService,
    private readonly backgroundTasks: BackgroundTaskService,
  ) {}
  @Interval('egg-daily-commit-times', 60_000)
  async persistCommitTimes() {
    await this.backgroundTasks.runScheduled('wms.egg-daily-commit-times', 'LOCAL', () => this.persistAdmittedCommitTimes());
  }

  private async persistAdmittedCommitTimes() {
    try {
      const [status] = await this.db.query(
        "SELECT to_regprocedure('egg_daily_resolve_commits()') IS NOT NULL AS ready",
      );
      if (status.ready)
        await this.db.query('SELECT egg_daily_resolve_commits()');
    } catch (error) {
      this.logger.warn(
        'Could not persist daily egg inventory commit timestamps',
        error,
      );
    }
  }

  private async farms(m: EntityManager, correction?: EggDailyCustodyCorrection | null): Promise<Farm[]> {
    const s = this.cls.get<DataScopeContext>('dataScope');
    if (!s) throw new ForbiddenException('缺少库存查看范围');
    const identities = await new OrgOwnershipService(
      m,
    ).listScopedFarmIdentities({
      isGlobal: s.isGlobal,
      allowedCompanyCodes: s.allowedCompanyCodes,
      breedingCompanyCodes: s.allowedBreedingCompanyCodes,
      farmCodes: s.allowedBreedingFarmCodes ?? s.allowedFarmCodes,
      siteCodes: s.allowedBreedingSiteCodes ?? s.allowedSiteCodes,
    });
    if (!identities.length) return [];
    const rows = await m.query(
      `
      WITH custody AS (
        SELECT * FROM egg_daily_farm_warehouses
        UNION SELECT DISTINCT company_code,warehouse_code,farm_code FROM egg_daily_events WHERE farm_code IS NOT NULL
        UNION SELECT $4::text,$5::text,$6::text WHERE $6::text IS NOT NULL
      )
      SELECT f."farmCode" AS code,f."farmName" AS name,f."companyCode" AS company,
        coalesce(array_agg(DISTINCT w.warehouse_code ORDER BY w.warehouse_code)
          FILTER(WHERE w.warehouse_code IS NOT NULL AND ($1 OR w.warehouse_code=ANY($3::text[]))),'{}') AS warehouses,
        coalesce(bool_and($1 OR w.warehouse_code=ANY($3::text[])),false) AS complete
      FROM jsonb_to_recordset($2::jsonb) AS f("farmCode" text,"farmName" text,"companyCode" text)
      LEFT JOIN custody w ON w.company_code=f."companyCode" AND w.farm_code=f."farmCode"
      GROUP BY f."farmCode",f."farmName",f."companyCode" ORDER BY f."farmCode"`,
      [s.isGlobal, JSON.stringify(identities), s.allowedWarehouseCodes ?? [],
        correction?.company ?? null, correction?.warehouse ?? null, correction?.farm ?? null],
    );
    return rows.filter((f: Farm) => s.isGlobal || f.warehouses.length > 0);
  }
  async options() {
    return this.db.transaction('REPEATABLE READ', async (m) => {
      await m.query('SET TRANSACTION READ ONLY');
      const [{ now }] = await m.query('SELECT clock_timestamp() AS now');
      const today = laoInventoryDay(now);
      const correction = await verifyCsjsCustodyCorrection(m, this.cls.get('dataScope'), today);
      const farms = await this.farms(m, correction);
      return { data: { today, farms: farms.map((f) => ({ code: f.code, name: f.name })) } };
    });
  }
  private async grades(m: EntityManager, f: Farm, date: string, asOf: Date) {
    const rows: Array<{
      house: string;
      grade: string | null;
      shell: string;
      uncertain: boolean;
      active: boolean;
    }> = await m.query(
      `
      WITH catalog AS (
        SELECT DISTINCT ON(house_code) house_code,active,schedules,
          h.transaction_ref IS NOT NULL AND c.committed_at IS NULL AS uncertain
        FROM egg_daily_house_history h LEFT JOIN egg_daily_commits c USING(transaction_ref)
        WHERE farm_code=$1 AND coalesce(c.committed_at,h.effective_at)<$3
        ORDER BY house_code,coalesce(c.committed_at,h.effective_at) DESC,h.id DESC
      ), applicable AS (
        SELECT h.house_code,h.uncertain,h.active,p.schedule,count(p.schedule) OVER(PARTITION BY h.house_code) AS matches
        FROM catalog h LEFT JOIN LATERAL (
          SELECT s AS schedule FROM jsonb_array_elements(h.schedules) s WHERE (s->>'start')::date<=$2
            AND ((s->>'end') IS NULL OR (s->>'end')::date>=$2)
        ) p ON true WHERE ($4 OR
          CASE WHEN nullif(p.schedule->>'warehouse','') IS NOT NULL THEN (p.schedule->>'warehouse')=ANY($5::text[])
          ELSE EXISTS(SELECT 1 FROM production_cutover_scopes pc WHERE pc.house_code=h.house_code
            AND pc.company_code=$6 AND pc.state='ACTIVE' AND pc.first_production_date<=$2 AND pc.warehouse_code=ANY($5::text[]))
          OR EXISTS(SELECT 1 FROM egg_daily_batches b JOIN egg_daily_events e USING(batch_no)
            WHERE b.receipt_house=h.house_code AND e.company_code=$6 AND e.warehouse_code=ANY($5::text[])
            AND coalesce((SELECT committed_at FROM egg_daily_commits WHERE transaction_ref=e.commit_ref),e.recorded_at)<$3
            AND e.movement='TEMP_PRODUCTION_INBOUND') END)
      )
      SELECT a.house_code AS house,i.item->>'gradeCode' AS grade,a.schedule->>'shell' AS shell,a.uncertain,a.active
      FROM applicable a LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN a.matches=1 AND
        jsonb_typeof(a.schedule->'items')='array' THEN a.schedule->'items' ELSE '[]' END) i(item) ON true`,
      [f.code, date, asOf, f.complete, f.warehouses, f.company],
    );
    const columns: EggDayColumn[] = rows
      .filter((x) => x.active && x.grade && x.shell !== 'UNKNOWN')
      .map((x) => ({ grade: x.grade!, shell: x.shell }));
    return {
      columns,
      uncertain: rows.some((r) => r.uncertain),
      missing: new Set(
        rows
          .filter((r) => r.active && (!r.grade || r.shell === 'UNKNOWN'))
          .map((r) => r.house),
      ).size,
    };
  }
  async report(farmCode: string, date: string) {
    const { data } = await this.read(farmCode, date);
    const { columns, total, ...header } = data;
    return {
      data: {
        ...header,
        total: { ...total, details: undefined },
        columns: columns.map((c: ReportColumn) => ({
          ...c,
          details: undefined,
        })),
      },
    };
  }

  /**
   * An advisory inventory reconciliation view. It deliberately reads the
   * capture ledger and never assigns custody or changes the sealed report.
   */
  private async attributionRows(
    m: EntityManager,
    farm: Farm,
    date: string,
    asOf: Date,
    correction: EggDailyCustodyCorrection | null,
  ) {
    const window = eggDayWindow(date)!;
    const s = this.cls.get<DataScopeContext>('dataScope')!;
    return (await m.query(
      `WITH retired_intakes AS (
        SELECT $1::text AS company_code,$8::text AS warehouse_code,unnest($10::text[]) AS batch_no
      ), event_times AS MATERIALIZED (
        SELECT e.id,e.company_code,e.warehouse_code,e.batch_no,e.unit,e.kind,e.quantity,e.transaction_ref,e.reference,
          coalesce(c.committed_at,CASE WHEN e.commit_ref IS NOT NULL AND current_setting('track_commit_timestamp')='on'
            THEN pg_xact_commit_timestamp(e.commit_ref::xid) END,e.recorded_at) AS effective_at
        FROM egg_daily_events e
        LEFT JOIN egg_daily_commits c ON c.transaction_ref=e.commit_ref
        LEFT JOIN egg_daily_farm_warehouses w ON w.company_code=e.company_code AND w.warehouse_code=e.warehouse_code
        WHERE e.company_code=$1 AND ($6 OR e.warehouse_code=ANY($3::text[]))
          AND e.farm_code IS NULL AND coalesce(CASE WHEN e.warehouse_code=$8 THEN $9::text END,w.farm_code) IS NULL
          AND (e.warehouse_code IS DISTINCT FROM $8 OR NOT (e.batch_no=ANY($10::text[])))
          AND e.kind IN ('BASE','PHYSICAL') AND e.quantity<>0
      ), ev AS (
        SELECT * FROM event_times WHERE effective_at<$4
      ), eligible_warehouses AS (
        SELECT DISTINCT e.company_code,e.warehouse_code FROM ev e
      ), candidates AS (
        ${eggDailyWarehouseCandidates}
      ), candidate_counts AS (
        SELECT c.company_code,c.warehouse_code,count(DISTINCT c.farm_code)::int AS candidate_count,
          bool_or(c.farm_code=$2) AS selected_candidate
        FROM candidates c JOIN ${OrgOwnershipService.FARM_TABLE} f ON f.company_code=c.company_code AND f.farm_code=c.farm_code
        GROUP BY c.company_code,c.warehouse_code
      ), grouped AS (
        SELECT e.warehouse_code,e.batch_no,e.unit,
          coalesce(sum(e.quantity) FILTER(WHERE e.kind='BASE' OR (e.kind='PHYSICAL' AND e.effective_at<$5)),0)::text AS opening,
          coalesce(sum(e.quantity) FILTER(WHERE e.kind='PHYSICAL' AND e.effective_at >= $5 AND e.effective_at<$4),0)::text AS change,
          coalesce(sum(e.quantity) FILTER(WHERE e.kind IN ('BASE','PHYSICAL')),0)::text AS balance,
          bool_or(e.kind='PHYSICAL' AND e.quantity<>0 AND e.effective_at >= $5 AND e.effective_at<$4) AS activity,
          max(e.effective_at) FILTER(WHERE e.kind='PHYSICAL') AS latest_at,
          (array_agg(e.transaction_ref ORDER BY e.effective_at DESC,e.id DESC) FILTER(WHERE e.kind='PHYSICAL'))[1] AS latest_tx,
          (array_agg(nullif(e.reference,'') ORDER BY e.effective_at DESC,e.id DESC) FILTER(WHERE e.kind='PHYSICAL'))[1] AS latest_reference
        FROM ev e GROUP BY e.warehouse_code,e.batch_no,e.unit
      ), classified AS (
        SELECT g.*,coalesce(cc.candidate_count,0)::int AS candidate_count,
          coalesce((coalesce(cc.selected_candidate,false) OR coalesce(g.warehouse_code=ANY($7::text[]),false)),false) AS selected_farm
        FROM grouped g
        LEFT JOIN candidate_counts cc ON cc.company_code=$1 AND cc.warehouse_code=g.warehouse_code
      )
      SELECT c.warehouse_code AS warehouse,c.batch_no AS batch,c.unit,c.opening,c.change,c.balance,
        coalesce(c.activity,false) AS activity,
        CASE WHEN c.candidate_count=0 THEN 'NO_CANDIDATE' ELSE 'CONFLICTING_CANDIDATES' END AS reason,
        c.candidate_count AS "candidateCount",c.latest_at AS "latestAt",
        coalesce(c.latest_reference,ledger_ref.reference,intake_ref.reference) AS reference,c.selected_farm AS "selectedFarm"
      FROM classified c
      LEFT JOIN LATERAL (
        SELECT nullif(le.reference,'') AS reference FROM egg_daily_events le
        LEFT JOIN egg_daily_commits lc ON lc.transaction_ref=le.commit_ref
        WHERE le.company_code=$1 AND le.warehouse_code IS NOT DISTINCT FROM c.warehouse_code
          AND le.batch_no=c.batch_no AND le.unit IS NOT DISTINCT FROM c.unit
          AND le.transaction_ref=c.latest_tx AND le.kind='LEDGER'
          AND coalesce(lc.committed_at,CASE WHEN le.commit_ref IS NOT NULL AND current_setting('track_commit_timestamp')='on'
            THEN pg_xact_commit_timestamp(le.commit_ref::xid) END,le.recorded_at)<$4
          AND nullif(le.reference,'') IS NOT NULL ORDER BY le.id DESC LIMIT 1
      ) ledger_ref ON true
      LEFT JOIN LATERAL (
        SELECT nullif(b.production_ref,'') AS reference FROM egg_daily_batches b
        WHERE b.batch_no=c.batch_no AND b.company_code=$1
          AND b.warehouse_code IS NOT DISTINCT FROM c.warehouse_code
          AND nullif(b.production_ref,'') IS NOT NULL LIMIT 1
      ) intake_ref ON true
      WHERE (c.balance::numeric<>0 OR c.activity)
      ORDER BY c.warehouse_code,c.batch_no,c.unit NULLS FIRST`,
      [farm.company, farm.code, s.allowedWarehouseCodes ?? [], asOf, window.start, s.isGlobal, farm.warehouses,
        correction?.warehouse ?? null, correction?.farm ?? null, correction?.retired ?? []],
    )) as Array<{
      warehouse: string | null; batch: string; unit: string | null; opening: string;
      change: string; balance: string; activity: boolean;
      reason: 'NO_CANDIDATE' | 'CONFLICTING_CANDIDATES'; candidateCount: number;
      latestAt: Date | string | null; reference: string | null; selectedFarm: boolean;
    }>;
  }

  private async attribution(
    m: EntityManager,
    farm: Farm,
    date: string,
    asOf: Date,
    correction: EggDailyCustodyCorrection | null,
  ) {
    const allRows = await this.attributionRows(m, farm, date, asOf, correction);
    const farmRows = allRows.filter((row) => row.selectedFarm).map(({ selectedFarm: _, ...row }) => row);
    const companyRows = allRows.filter((row) => !row.selectedFarm).map(({ selectedFarm: _, ...row }) => row);
    const version = createHash('sha256').update(JSON.stringify([
      farm.company, farm.code, date, asOf.toISOString(), farmRows, companyRows,
    ])).digest('hex');
    return { farmRows, companyRows, version };
  }

  async attributionDetail(
    farmCode: string, date: string, asOfText: string, version: string,
    scope: string, offsetText = '0',
  ) {
    const window = eggDayWindow(date);
    const asOf = new Date(asOfText);
    if (!window || !farmCode || farmCode.length > 100 || !Number.isFinite(asOf.getTime()) ||
      asOf.toISOString() !== asOfText ||
      asOf < window.start || asOf > window.end || !['farm', 'company'].includes(scope) ||
      !/^\d{1,8}$/.test(offsetText) || !/^[a-f0-9]{64}$/.test(version)) {
      throw new BadRequestException('明细参数无效');
    }
    return this.db.transaction('REPEATABLE READ', async (m) => {
      await m.query('SET TRANSACTION READ ONLY');
      const correction = await verifyCsjsCustodyCorrection(m, this.cls.get('dataScope'), date);
      const farm = (await this.farms(m, correction)).find((f) => f.code === farmCode);
      if (!farm) throw new ForbiddenException('无该鸡场库存查看范围');
      const [{ now }] = await m.query('SELECT clock_timestamp() AS now');
      if (asOf > now || date > laoInventoryDay(now)) throw new BadRequestException('不可查询未来时点');
      const result = await this.attribution(m, farm, date, asOf, correction?.company === farm.company ? correction : null);
      if (result.version !== version) throw new ConflictException('日报数据已更新，请刷新日报');
      const rows = scope === 'farm' ? result.farmRows : result.companyRows;
      const offset = Number(offsetText);
      return { data: { rows: rows.slice(offset, offset + 50), count: rows.length, offset } };
    });
  }
  async details(
    farmCode: string,
    date: string,
    version: string,
    key: string,
    metric: string,
    offsetText = '0',
  ) {
    if (
      ![
        'opening',
        'production',
        'otherIn',
        'out',
        'adjustment',
        'closing',
        'lifts',
        'age',
        'internal',
      ].includes(metric) ||
      typeof key !== 'string' ||
      key.length > 160 ||
      !/^\d{1,8}$/.test(offsetText)
    ) {
      throw new BadRequestException('明细参数无效');
    }
    const { data } = await this.read(farmCode, date);
    if (data.version !== version)
      throw new ConflictException('日报数据已更新，请刷新日报');
    const c: ReportColumn | undefined = data.columns.find(
      (col: ReportColumn) => col.key === key,
    );
    if (!c) throw new BadRequestException('分类不存在');
    const source = (
      metric === 'lifts' || metric === 'age' ? 'closing' : metric
    ) as keyof ReportColumn['details'];
    const rows = [...(c.details[source] ?? [])];
    if (metric === 'age')
      rows.sort((a, b) => (a.eggDate ?? '').localeCompare(b.eggDate ?? ''));
    const offset = Number(offsetText);
    return {
      data: {
        rows: rows.slice(offset, offset + 50),
        count: rows.length,
        offset,
      },
    };
  }
  private async read(farmCode: string, date: string) {
    const window = eggDayWindow(date);
    if (!window || !farmCode || farmCode.length > 100)
      throw new BadRequestException('请选择有效鸡场和日期');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.readWithCustody(farmCode, date, window);
      } catch (error) {
        if (error !== custodyChangedDuringRead) throw error;
      }
    }
    throw new ConflictException('日报数据已更新，请刷新日报');
  }

  private async readWithCustody(farmCode: string, date: string, window: NonNullable<ReturnType<typeof eggDayWindow>>) {
    return this.db.transaction(async (m) => {
      const dataScope = this.cls.get<DataScopeContext>('dataScope');
      const verified = await verifyCsjsCustodyCorrection(m, dataScope, date);
      const farm = (await this.farms(m, verified)).find((f) => f.code === farmCode);
      if (!farm) throw new ForbiddenException('无该鸡场库存查看范围');
      const correction = verified?.company === farm.company ? verified : null;
      const scope = sealScope(farm);
      // Preserve the cutoff lock's READ COMMITTED behavior for postings finishing during closure.
      const verifySameCustody = async () => {
        const current = await verifyCsjsCustodyCorrection(m, dataScope, date);
        const currentCorrection = current?.company === farm.company ? current : null;
        if (JSON.stringify(correction) !== JSON.stringify(currentCorrection))
          throw custodyChangedDuringRead;
        if (currentCorrection?.farm === farmCode) {
          const currentFarm = (await this.farms(m, currentCorrection)).find((item) => item.code === farmCode);
          if (!currentFarm || sealScope(currentFarm) !== scope) throw custodyChangedDuringRead;
        }
      };
      const [{ now }]: Array<{ now: Date }> = await m.query(
        'SELECT clock_timestamp() AS now',
      );
      if (date > laoInventoryDay(now))
        throw new BadRequestException('不可查询未来营业日');
      const closed = now >= window.end;
      if (closed) {
        // Preserve the sealed report for any previously authorized view, even if custody expands its scope.
        const priorFarm = correction?.farm === farm.code
          ? (await this.farms(m)).find((item) => item.code === farm.code)
          : undefined;
        const priorScope = priorFarm ? sealScope(priorFarm) : scope;
        const [saved] = await m.query(
          `SELECT report FROM egg_daily_sealed WHERE farm_code=$1 AND business_date=$2 AND scope_key=ANY($3::text[])
           ORDER BY array_position($3::text[],scope_key) LIMIT 1`,
          [farm.code, date, [priorScope, scope]],
        );
        if (saved) {
          const diagnostics = await this.attribution(m, farm, date, window.end, correction);
          await verifySameCustody();
          return {
            data: {
              ...saved.report,
              attribution: {
                farmCount: diagnostics.farmRows.length,
                companyCount: diagnostics.companyRows.length,
                version: diagnostics.version,
              },
            },
          };
        }
        // Finish any posting already assigning its timestamp before fixing the cutoff.
        await m.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('egg-daily-cutoff',0))",
        );
      }
      await m.query('SELECT egg_daily_resolve_commits()');
      const asOf = closed ? window.end : now;
      const [{ started, installed }] = await m.query(
        'SELECT started_at AS started,installed_at AS installed FROM egg_daily_epoch',
      );
      const reconstructed = window.start < new Date(installed);
      const covered = window.start >= new Date(started);
      const config = await this.grades(m, farm, date, asOf);
      const facts: Array<EggDayFact & { uncertain: boolean }> = await m.query(
        `
        WITH events AS MATERIALIZED (
          SELECT e.batch_no,e.warehouse_code,e.unit,e.transaction_ref,e.quantity,e.kind,e.id,e.reference,
            coalesce(c.committed_at,e.recorded_at) AS recorded_at,
            e.commit_ref IS NOT NULL AND c.committed_at IS NULL AND e.kind='PHYSICAL' AS uncertain,
            CASE WHEN e.movement='TEMP_PRODUCTION_INBOUND' AND b.production_ref IS DISTINCT FROM e.reference
            THEN 'UNMATCHED_PRODUCTION_ENTRY' ELSE e.movement END AS report_type
          FROM egg_daily_events e JOIN egg_daily_batches b USING(batch_no)
          LEFT JOIN egg_daily_commits c ON c.transaction_ref=e.commit_ref LEFT JOIN egg_daily_farm_warehouses w ON w.company_code=e.company_code AND w.warehouse_code=e.warehouse_code
          WHERE e.company_code=$1 AND coalesce(e.farm_code,CASE WHEN e.warehouse_code=$6 THEN $7::text END,w.farm_code)=$2
            AND e.warehouse_code=ANY($3::text[]) AND coalesce(c.committed_at,e.recorded_at)<$5
            AND (e.warehouse_code IS DISTINCT FROM $6 OR NOT (e.batch_no=ANY($8::text[])))
        ), activity AS (
          SELECT e.batch_no,e.warehouse_code,e.unit,bool_or(e.uncertain) AS uncertain,'opening' AS tx,'' AS at,sum(e.quantity) AS opening,0::numeric AS physical,'[]'::jsonb AS movements
          FROM events e WHERE (e.recorded_at<$4 OR e.kind='BASE') AND e.kind IN ('BASE','PHYSICAL')
          GROUP BY e.batch_no,e.warehouse_code,e.unit HAVING sum(e.quantity)<>0
          UNION ALL
          SELECT e.batch_no,e.warehouse_code,e.unit,bool_or(e.uncertain),e.transaction_ref,min(e.recorded_at)::text,0,
            coalesce(sum(e.quantity) FILTER(WHERE e.kind='PHYSICAL'),0),
            coalesce(jsonb_agg(jsonb_build_object('type',e.report_type,'qty',e.quantity,'ref',e.reference) ORDER BY e.id)
              FILTER(WHERE e.kind='LEDGER'),'[]'::jsonb)
          FROM events e WHERE e.recorded_at>=$4 AND e.kind<>'BASE' GROUP BY e.batch_no,e.warehouse_code,e.unit,e.transaction_ref
        ) SELECT b.grade,b.shell,b.batch_no AS batch,a.warehouse_code AS warehouse,b.egg_date::text AS "eggDate",
          a.unit,a.uncertain,a.tx AS transaction,a.at,a.opening::text,a.physical::text,a.movements
          FROM activity a JOIN egg_daily_batches b USING(batch_no) ORDER BY b.batch_no,a.warehouse_code,a.at,a.tx`,
        [farm.company, farm.code, farm.warehouses, window.start, asOf,
          correction?.warehouse ?? null, correction?.farm ?? null, correction?.retired ?? []],
      );
      const diagnostics = await this.attribution(m, farm, date, asOf, correction);
      const [custody] = closed
        ? [{ changed: false }]
        : await m.query(
            `SELECT EXISTS(
              SELECT 1 FROM egg_daily_events e LEFT JOIN egg_daily_farm_warehouses w USING(company_code,warehouse_code)
              LEFT JOIN egg_daily_commits c ON c.transaction_ref=e.commit_ref
              CROSS JOIN LATERAL (SELECT coalesce(CASE WHEN e.warehouse_code=$5 THEN $6::text END,w.farm_code) AS farm_code) mapped
              WHERE e.company_code=$1 AND e.warehouse_code=ANY($2::text[]) AND e.farm_code IS NOT NULL
                AND (e.farm_code=$3 OR mapped.farm_code=$3) AND e.farm_code IS DISTINCT FROM mapped.farm_code
                AND (e.warehouse_code IS DISTINCT FROM $5 OR NOT (e.batch_no=ANY($7::text[])))
                AND e.kind IN ('BASE','PHYSICAL') AND coalesce(c.committed_at,e.recorded_at)<$4
              GROUP BY e.warehouse_code,e.batch_no,e.farm_code HAVING sum(e.quantity)>0
            ) AS changed`,
            [farm.company, farm.warehouses, farm.code, asOf,
              correction?.warehouse ?? null, correction?.farm ?? null, correction?.retired ?? []],
          );
      await verifySameCustody();
      const result = buildEggDay(date, config.columns, facts);
      if (config.uncertain || facts.some((f) => f.uncertain))
        result.issues.push(
          '部分事务缺少数据库实际提交时间，按捕捉时刻暂算，跨截止日需核对',
        );
      if (custody.changed)
        result.issues.push(
          '有仓库的当前归属与在库批次归属不一致，实物仍按原入库或调拨记录归场',
        );
      if (config.missing)
        result.issues.push(
          `${config.missing} 个鸡舍缺少唯一有效的批准分级，保留已入库的实际分类`,
        );
      if (!farm.warehouses.length)
        result.issues.push('该场尚无可唯一归属的作业仓');
      if (!covered)
        result.issues.push('该整日早于实物流水覆盖起点，不能作为完整日报');
      if (reconstructed)
        result.issues.push(
          '含安装前测试数据：按已有捕捉时刻回算，无法验证跨截止事务的完成时间',
        );
      const version = createHash('sha256')
        .update(JSON.stringify([scope, date, result]))
        .digest('hex');
      const report = {
        ...result,
        version,
        date,
        farm: farm.name,
        scope: farm.complete ? '全场' : '授权仓小计',
        closed,
        covered,
        reconstructed,
        asOf: asOf.toISOString(),
        start: window.start.toISOString(),
        end: window.end.toISOString(),
        attribution: {
          farmCount: diagnostics.farmRows.length,
          companyCount: diagnostics.companyRows.length,
          version: diagnostics.version,
        },
      };
      const persistedReport = { ...report, attribution: undefined };
      if (
        closed &&
        covered &&
        !diagnostics.farmRows.length &&
        !result.issues.length &&
        farm.warehouses.length
      ) {
        const [saved] = await m.query(
          `INSERT INTO egg_daily_sealed(farm_code,business_date,scope_key,report) VALUES($1,$2,$3,$4::jsonb)
          ON CONFLICT(farm_code,business_date,scope_key) DO NOTHING RETURNING report`,
          [farm.code, date, scope, JSON.stringify(persistedReport)],
        );
        if (!saved) {
          const [prior] = await m.query(
            'SELECT report FROM egg_daily_sealed WHERE farm_code=$1 AND business_date=$2 AND scope_key=$3',
            [farm.code, date, scope],
          );
          return { data: { ...prior.report, attribution: report.attribution } };
        }
      }
      return { data: report };
    });
  }
}
