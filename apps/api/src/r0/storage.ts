import { InternationalTrials1798131600000 } from '../database/migrations/r0/1798131600000-InternationalTrials';
import { internationalCandidate } from './trial-registry';
import { Expansion1798128000000 } from '../database/migrations/r0/1798128000000-Expansion';
import { expansionTables, verifyExpansion, expansionAccess } from './expansion-schema';
import { Trading1798124400000 } from '../database/migrations/r0/1798124400000-Trading';
import { Operations1798120800000 } from '../database/migrations/r0/1798120800000-Operations';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { Governance1798117200000 } from '../database/migrations/r0/1798117200000-Governance';

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export type Settings = Readonly<Record<string, string | undefined>>;
export function setting(input: Settings, key: string, limit = 1024) {
  const value = input['R0_' + key];
  check(
    value && value.trim() && value === value.trim() && !/\p{Cc}/u.test(value) && value.length <= limit,
    '无效的专库配置项 ' + key,
  );
  return value;
}

export function connection(input: Settings, installer = false, operations = false, trading = false, expansion = false, international = false) {
  expansion = expansion || international;
  trading = trading || expansion;
  const host = setting(input, 'HOST');
  const database = setting(input, 'DATABASE', 63);
  const port = Number(setting(input, 'PORT'));
  const username = setting(input, 'USER', 63);
  const role = setting(input, 'RUNTIME_ROLE', 63);
  check(
    ['127.0.0.1', 'r0-db'].includes(host) &&
      /^phoenix_r0_[a-z0-9_]+$/.test(database) &&
      Number.isInteger(port) &&
      port > 0 &&
      port < 65536,
    '仅允许 R0 专库',
  );
  check(
    /^r0_[a-z0-9_]+$/.test(role) && (installer ? username !== role : username === role),
    '安装与运行身份必须隔离',
  );
  return new DataSource({
    type: 'postgres',
    host,
    database,
    port,
    username,
    password: setting(input, 'PASSWORD'),
    synchronize: false,
    migrationsRun: false,
    logging: false,
    entities: [],
    migrationsTableName: 'r0_migrations',
    migrations: installer
      ? [
          Governance1798117200000,
          ...(operations || trading ? [Operations1798120800000] : []),
          ...(trading ? [Trading1798124400000] : []),
          ...(expansion ? [Expansion1798128000000] : []),
          ...(international ? [InternationalTrials1798131600000] : []),
        ]
      : [],
    schema: 'public',
    extra: {
      options: '-c search_path=public,pg_temp',
      statement_timeout: 15000,
      connectionTimeoutMillis: 4000,
    },
  });
}

export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function identity(input: Settings) {
  const instance = setting(input, 'INSTANCE').toLowerCase();
  const key = setting(input, 'KEY');
  check(
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(instance) && /^[0-9a-f]{64}$/.test(key),
    '专库标识或独立密钥不正确',
  );
  return { instance, keyCheck: digest(Buffer.from(key, 'hex')) };
}

export const dictionary = {
  SYS_CURRENCY: ['LAK', 'CNY', 'USD', 'THB', 'VND'],
  UNIT: ['枚', 'kg', '包', '盒', '箱'],
  INV_STOCK_STATUS: ['AVAILABLE', 'RESERVED', 'QUARANTINE', 'DAMAGED', 'FROZEN'],
  HOUSE_TYPE: ['LAYER'],
  MATERIAL_TYPE: ['饲料', '包材', '兽药'],
  PURPOSE: ['原料', '成品', '待检', '异常保管'],
  QUALITY: ['需检验', '免检'],
};
export const operationDictionary = {
  R1_FLOCK_EVENT: ['死亡', '淘汰', '转群', '出售', '盘亏', '盘盈', '限制'],
  R1_INSPECTION: ['放行', '隔离破损', '销毁', '冻结', '退回复检'],
};
export const appendOnly = ['r0_events', 'r0_versions', 'r0_people', 'r0_receipts', 'r0_exports', 'r0_files'];
export const mutable = [
  'r0_users',
  'r0_sessions',
  'r0_records',
  'r0_requests',
  'r0_inbox',
  'r0_outbox',
  'r0_numbers',
  'r0_quality',
];
export const readable = [...appendOnly, ...mutable, 'r0_migrations', 'r0_installation', 'biz_projects'];

export async function limitedRole(db: EntityManager, role: string) {
  const [user] = await db.query(
    `SELECT rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR
    rolreplication OR rolbypassrls OR EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid) OR
    EXISTS(SELECT FROM pg_database WHERE datname=current_database() AND datdba=r.oid)) AS ok
    FROM pg_roles r WHERE rolname=$1`,
    [role],
  );
  check(user?.ok, '运行身份必须独立且受限');
}

export const stockLogs = ['r1_steps', 'r1_lots', 'inv_ledger', 'r1_runs'];
export const stockRead = [...stockLogs, 'r1_documents', 'inv_batches'];
export const booksRead = ['r2_journal', 'r2_values', 'r2_file_scope'];
async function verifyAccess(db: EntityManager, role: string, operations: boolean, trading: boolean, expansion: boolean) {
  const tables = operations ? [...readable, ...stockRead, ...(trading ? booksRead : [])] : readable;
  const registered = expansion ? await expansionTables(db) : [];
  const extra = expansion ? await expansionAccess(db) : { read: [], insert: [] };
  const writable = operations ? [...mutable, 'r1_documents'] : mutable;
  await limitedRole(db, role);
  const [access] = await db.query(
    `SELECT
    has_database_privilege($1::name,current_database(),'CONNECT') AND
    NOT has_database_privilege($1::name,current_database(),'CREATE,TEMP') AND
    has_schema_privilege($1::name,'public','USAGE') AND NOT has_schema_privilege($1::name,'public','CREATE')
    AND has_sequence_privilege($1::name,'public.r0_code','USAGE')
    AND NOT has_sequence_privilege($1::name,'public.r0_code','UPDATE')
    AND NOT has_sequence_privilege($1::name,'public.r0_migrations_id_seq','SELECT,UPDATE,USAGE')
    AND NOT has_sequence_privilege($1::name,'public.r0_events_seq_seq','SELECT,UPDATE,USAGE')
    AS safe`,
    [role],
  );
  check(access.safe, '运行账户具有额外权限或缺少必要权限');
  // Inspect column grants as well. A table-level check alone misses UPDATE(key_check).
  const [shape] = await db.query(
    `SELECT count(DISTINCT c.relname)::int AS total, bool_and(
    has_table_privilege($1::name,c.oid,'SELECT')=(c.relname = ANY($5::text[])) AND
    has_column_privilege($1::name,c.oid,a.attnum,'SELECT')=(c.relname = ANY($5::text[])) AND
    NOT has_table_privilege($1::name,c.oid,'DELETE,TRUNCATE,TRIGGER,REFERENCES,SELECT WITH GRANT OPTION') AND
    NOT CASE WHEN current_setting('server_version_num')::int >= 170000
      THEN has_table_privilege($1::name,c.oid,'MAINTAIN') ELSE false END AND
    NOT has_column_privilege($1::name,c.oid,a.attnum,'REFERENCES,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,SELECT WITH GRANT OPTION') AND
    has_column_privilege($1::name,c.oid,a.attnum,'INSERT') = (c.relname = ANY($3::text[])) AND
    has_column_privilege($1::name,c.oid,a.attnum,'UPDATE') =
      (c.relname = ANY($4::text[]) OR (c.relname='r0_installation' AND a.attname='first_company'))
    ) AS ok
    FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($2::text[])
    AND c.relkind=CASE WHEN c.relname IN ('biz_projects','inv_batches','r3_hourly','r3_latest') THEN 'v'::"char" ELSE 'r'::"char" END`,
    [
      role,
      [...tables, ...registered],
      [...appendOnly, ...writable, ...(operations ? stockLogs : []), ...(trading ? booksRead : []), ...extra.insert],
      writable,
      [...tables, ...extra.read],
    ],
  );
  check(shape.total === tables.length + registered.length && shape.ok, '专库对象或列授权不一致');
}

async function verifyOperations(db: EntityManager, role: string) {
  const [access] = await db.query(
    `SELECT has_sequence_privilege($1::name,'public.r1_no','USAGE')
    AND NOT has_sequence_privilege($1::name,'public.r1_no','SELECT,UPDATE,USAGE WITH GRANT OPTION')
    AND NOT has_sequence_privilege($1::name,'public.inv_ledger_seq_seq','SELECT,UPDATE,USAGE')
    AND EXISTS(SELECT FROM pg_constraint WHERE conrelid='inv_ledger'::regclass
       AND confrelid='r1_steps'::regclass AND contype='f' AND condeferrable AND condeferred AND convalidated
       AND pg_get_constraintdef(oid)='FOREIGN KEY (doc, version) REFERENCES r1_steps(doc, version) DEFERRABLE INITIALLY DEFERRED')
    AS ok, pg_get_viewdef('public.inv_batches'::regclass) AS definition`,
    [role],
  );
  check(access.ok, '库存序列或流水版本约束不一致');
  check(
    access.definition.replace(/\s+/g, ' ') ===
      ' SELECT lot, location, status, sum(qty) AS qty FROM inv_ledger GROUP BY lot, location, status HAVING (sum(qty) <> 0);',
    '库存视图不一致',
  );
  const indexes = await db.query(`SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
    WHERE indisvalid AND indisunique AND indisready AND indrelid IN
    ('inv_ledger'::regclass,'r1_lots'::regclass,'r1_steps'::regclass,'r1_runs'::regclass,'r1_documents'::regclass,'r0_users'::regclass)`);
  for (const spec of [
    "r1_office ON public.r0_users USING btree (office) WHERE (office = ANY (ARRAY['CONFIG'::text, 'CONTROL'::text]))",
    "r1_occupied ON public.r1_documents USING btree (anchor) WHERE ((kind = 'flock'::text) AND (stage = ANY (ARRAY['ACTIVE'::text, 'CLEAN'::text])))",
    'r1_reverse_once ON public.inv_ledger USING btree (reversal) WHERE (reversal IS NOT NULL)',
    'inv_ledger_doc_version_leg_key ON public.inv_ledger USING btree (doc, version, leg)',
    'r1_lots_doc_line_key ON public.r1_lots USING btree (doc, line)',
    'r1_steps_pkey ON public.r1_steps USING btree (doc, version)',
    'r1_runs_pkey ON public.r1_runs USING btree (warehouse, day)',
    "r1_opened ON public.r1_documents USING btree (anchor) WHERE ((kind = 'opening'::text) AND (stage = 'POSTED'::text))",
    "r1_sealed ON public.r1_documents USING btree (anchor, ((data ->> 'day'::text))) WHERE ((kind = 'close'::text) AND (stage = 'SEALED'::text))",
  ])
    check(
      indexes.some((i: { definition: string }) => i.definition === 'CREATE UNIQUE INDEX ' + spec),
      '库存唯一索引不一致',
    );
}
async function verifyTrading(db: EntityManager, expansion: boolean) {
  const [result] = await db.query(
    `SELECT
   (SELECT array_agg(enumlabel::text ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid='public.r2_book'::regtype)=
      ARRAY['CASH','AP','AR','STOCK','FIELD','CROP','TRANSIT','SALES','COGS','OPEN','DUE_IN','DUE_OUT','LOSS'${expansion ? ",'EXPENSE','CASH_TRANSIT'" : ''}]
   AND (SELECT count(*)=2 FROM pg_attribute WHERE attrelid IN ('r2_values'::regclass,'r2_journal'::regclass)
        AND attname='amount' AND attnotnull AND format_type(atttypid,atttypmod)='numeric(28,0)')
   AND (SELECT count(*)=2 FROM pg_constraint WHERE conrelid IN ('r2_values'::regclass,'r2_journal'::regclass)
       AND convalidated AND pg_get_constraintdef(oid)='FOREIGN KEY (doc, version) REFERENCES r1_steps(doc, version)')
   AND (SELECT count(*)=3 FROM pg_constraint WHERE conrelid IN ('r2_values'::regclass,'r2_journal'::regclass,'r2_file_scope'::regclass)
       AND contype='p' AND convalidated AND pg_get_constraintdef(oid) IN ('PRIMARY KEY (doc, version, line)','PRIMARY KEY (lot)','PRIMARY KEY (file)'))
   AND (SELECT count(*)=3 FROM pg_constraint WHERE conrelid='r2_journal'::regclass AND convalidated AND
       pg_get_constraintdef(oid) IN ('CHECK ((amount > (0)::numeric))','CHECK ((debit <> credit))','CHECK ((line > 0))'))
   AND EXISTS(SELECT FROM pg_constraint WHERE conrelid='r2_values'::regclass AND convalidated
       AND pg_get_constraintdef(oid)='CHECK ((amount >= (0)::numeric))')
   AND EXISTS(SELECT FROM pg_constraint WHERE conrelid='r2_journal'::regclass AND convalidated
      AND pg_get_constraintdef(oid)=$1)
   AND (SELECT count(*)=3 FROM pg_index WHERE indrelid='r1_documents'::regclass AND indisunique AND indisvalid AND indisready
      AND pg_get_indexdef(indexrelid)=ANY($2::text[]))
   AS ok`,
    [
      "CHECK ((((debit = 'CASH'::r2_book) OR (credit = 'CASH'::r2_book)) = (account IS NOT NULL)))",
      [
        "CREATE UNIQUE INDEX r2_open_cash ON public.r1_documents USING btree (anchor) WHERE ((kind = 't.open'::text) AND (stage = 'POSTED'::text))",
        "CREATE UNIQUE INDEX r2_external ON public.r1_documents USING btree (company, kind, (((data -> 'trade'::text) ->> 'external'::text))) WHERE (((data -> 'trade'::text) ->> 'external'::text) IS NOT NULL)",
        "CREATE UNIQUE INDEX r2_month ON public.r1_documents USING btree (company, (((data -> 'trade'::text) ->> 'period'::text))) WHERE ((kind = 't.month'::text) AND (stage = 'SEALED'::text))",
      ],
    ],
  );
  check(result?.ok, '经营账簿结构不一致');
}
async function verifyStructure(db: EntityManager, operations: boolean, trading: boolean, expansion: boolean) {
  const [schema] = await db.query(
    `SELECT
    NOT EXISTS(SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema')
      AND nspname !~ '^pg_') AND
    NOT EXISTS(SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace) AND
    NOT EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
      AND relkind NOT IN ('i','I') AND relname <> ALL($1::text[])) AS isolated`,
    [
      [
        ...readable,
        ...(trading ? booksRead : []),
        ...(expansion ? await expansionTables(db) : []),
        ...(operations ? [...stockRead, 'r1_no', 'inv_ledger_seq_seq'] : []),
        'r0_code',
        'r0_migrations_id_seq',
        'r0_events_seq_seq',
      ],
    ],
  );
  check(schema.isolated, '专库存在未登记对象');
  const unique = await db.query(`SELECT pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i WHERE i.indisvalid AND i.indisunique AND i.indisready AND
      i.indrelid IN ('public.r0_users'::regclass,'public.r0_records'::regclass)`);
  for (const [index, table, columns, field] of [
    ['r0_invitation', 'r0_users', 'invite_hash', 'invite_hash'],
    ['r0_key', 'r0_records', 'company, kind, key_name', 'key_name'],
    ['r0_barcode', 'r0_records', 'company, barcode', 'barcode'],
  ]) {
    const expected = `CREATE UNIQUE INDEX ${index} ON public.${table} USING btree (${columns}) WHERE (${field} IS NOT NULL)`;
    check(
      unique.some((i: { definition: string }) => i.definition === expected),
      '专库唯一索引不一致',
    );
  }
}

export async function verifyGovernance(db: EntityManager, input: Settings, runtime = true) {
  const role = setting(input, 'RUNTIME_ROLE', 63);
  const { instance, keyCheck } = identity(input);
  const [marker] = await db.query(
    `SELECT current_user AS actor, instance, key_check FROM public.r0_installation
    WHERE singleton AND database_name=current_database() AND database_name=$1`,
    [setting(input, 'DATABASE')],
  );
  check(marker?.instance === instance && marker.key_check === keyCheck, '专库身份不匹配');
  check(
    marker.actor === setting(input, 'USER') && (runtime ? marker.actor === role : marker.actor !== role),
    '运行账户不匹配',
  );
  const history = await db.query('SELECT name, timestamp FROM public.r0_migrations ORDER BY id');
  const international = history.length === 5 && history[4].name === internationalCandidate &&
    String(history[4].timestamp) === '1798131600000';
  const expansion =
    (history.length === 4 || international) &&
    history[3].name === 'Expansion1798128000000' &&
    String(history[3].timestamp) === '1798128000000';
  const trading =
    (history.length === 3 || expansion) &&
    history[2].name === 'Trading1798124400000' &&
    String(history[2].timestamp) === '1798124400000';
  const operations =
    (history.length === 2 || trading) &&
    history[1].name === 'Operations1798120800000' &&
    String(history[1].timestamp) === '1798120800000';
  check(
    (history.length === 1 || operations) &&
      history[0].name === 'Governance1798117200000' &&
      String(history[0].timestamp) === '1798117200000',
    '专库迁移账本不匹配',
  );
  await verifyStructure(db, operations, trading, expansion);
  await verifyAccess(db, role, operations, trading, expansion);
  if (trading) await verifyTrading(db, expansion);
  if (expansion) await verifyExpansion(db);
  if (operations) await verifyOperations(db, role);
  const [health] = await db.query(`SELECT
    (SELECT count(*)=2 AND count(DISTINCT person)=2 AND count(DISTINCT office)=2
      FROM public.r0_users WHERE office IN ('CONFIG','CONTROL')) AS offices,
    EXISTS(SELECT FROM public.r0_records WHERE kind='group' AND code='GROUP' AND company='ROOT' AND state='ACTIVE') AS root,
    EXISTS(SELECT FROM public.r0_events WHERE actor='install' AND verb='first-use' AND target='ROOT' AND outcome='OK') AS logged`);
  check(health.offices && health.root && health.logged, '专库基础数据不完整');
  const rows = await db.query(`SELECT code, data FROM public.r0_records WHERE kind='dict' AND company='ROOT'
    AND data->>'system'='1' AND state='ACTIVE'`);
  const seeds = Object.entries(operations ? { ...dictionary, ...operationDictionary } : dictionary).flatMap(
    ([group, values]) => values.map((value) => ({ group, value })),
  );
  check(
    rows.length === seeds.length &&
      seeds.every(({ group, value }) =>
        rows.some(
          (r: { code: string; data: Record<string, string> }) =>
            r.code === group + '.' + value && r.data.group === group && r.data.value === value,
        ),
      ),
    '系统字典不一致',
  );
  return operations;
}
