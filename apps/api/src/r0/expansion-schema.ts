import type { EntityManager } from 'typeorm';
import { trialEnabled, internationalInstalled } from './trial-registry';

export const expansionObjects = [
  'r3_trial', 'r3_channel', 'r3_merchant', 'r3_lease', 'r3_readings', 'r3_latest', 'r3_hourly',
];

export async function declineInstalled(db:EntityManager) {
  const [row]=await db.query(`SELECT (SELECT database_name='phoenix_r0_preview' FROM public.r0_installation) AND EXISTS(
    SELECT FROM pg_class c JOIN pg_class b ON b.oid='public.r3_channel'::regclass
    WHERE c.oid=to_regclass('public.r3_decline_proof') AND c.relkind='r' AND c.relowner=b.relowner
      AND NOT c.relrowsecurity AND NOT c.relhasrules AND NOT c.relhassubclass) AS present`);
  return row.present === true;
}

export async function expansionTables(db:EntityManager) {
  return (await declineInstalled(db)) ? [...expansionObjects,'r3_decline_proof'] : expansionObjects;
}

const declines = [
  'CREATE UNIQUE INDEX r3_channel_final_key ON public.r3_channel USING btree (ticket, merchant, reference, direction, currency, amount, outcome, verified_at)',
  'CREATE UNIQUE INDEX r3_decline_proof_pkey ON public.r3_decline_proof USING btree (ticket)',
  'CREATE UNIQUE INDEX r3_decline_proof_evidence_key ON public.r3_decline_proof USING btree (evidence)',
  'r3_decline_proof:ticket:uuid!,merchant:text!,reference:text!,direction:text!,currency:text!,amount:numeric(28,0)!,outcome:text!,verified_at:timestamp with time zone!,evidence:text!,attested:timestamp with time zone!',
  'r3_decline_proof:FOREIGN KEY (ticket, merchant, reference, direction, currency, amount, outcome, verified_at) REFERENCES r3_channel(ticket, merchant, reference, direction, currency, amount, outcome, verified_at)',
  'r3_decline_proof:PRIMARY KEY (ticket)',
  'r3_decline_proof:UNIQUE (evidence)',
  'r3_decline_proof:CHECK ((attested >= verified_at))',
  "r3_decline_proof:CHECK ((direction = 'PAY'::text))",
  "r3_decline_proof:CHECK ((outcome = 'FAILED'::text))",
  "r3_decline_proof:CHECK ((evidence ~ '^[0-9a-f]{64}$'::text))",
];

// Database access follows registered packages, including read-only history after suspension.
// No runtime role may bind a merchant, confirm a channel transaction or edit a trial.
export async function expansionAccess(db: EntityManager) {
  const rows: { module: string; enabled: boolean }[] = await db.query('SELECT module, enabled FROM r3_trial');
  const read = ['r3_trial'];
  const insert: string[] = [];
  if (rows.some(r => r.module === '31')) {
    read.push('r3_channel', 'r3_merchant');
    if (await declineInstalled(db)) read.push('r3_decline_proof');
  }
  const device = rows.find(r => r.module === '36');
  if (device) read.push('r3_lease', 'r3_readings', 'r3_latest', 'r3_hourly');
  if (device?.enabled && await trialEnabled(db, '36')) insert.push('r3_lease', 'r3_readings');
  return { read, insert };
}

// PostgreSQL 18 canonical definitions. Check expressions, keys and predicates, not just object names.
const required = [
  'CREATE INDEX r3_lease_time ON public.r3_lease USING btree (binding, issued DESC)',
  'CREATE INDEX r3_sample ON public.r3_readings USING btree (binding, sample)',
  "CREATE UNIQUE INDEX r3_bank_reference ON public.r1_documents USING btree (company, (((data -> 'trade'::text) ->> 'external'::text))) WHERE ((kind = ANY (ARRAY['t.payment'::text, 't.disburse'::text, 't.sendMoney'::text, 't.receiveMoney'::text, 't.refundMoney'::text, 't.reversePayment'::text, 't.recoverSpend'::text])) AND (((data -> 'trade'::text) ->> 'external'::text) IS NOT NULL))",
  'CREATE UNIQUE INDEX r3_channel_pkey ON public.r3_channel USING btree (merchant, reference)',
  'CREATE UNIQUE INDEX r3_channel_ticket_direction_key ON public.r3_channel USING btree (ticket, direction)',
  'CREATE UNIQUE INDEX r3_lease_pkey ON public.r3_lease USING btree (id)',
  'CREATE UNIQUE INDEX r3_merchant_merchant_key ON public.r3_merchant USING btree (merchant)',
  'CREATE UNIQUE INDEX r3_merchant_pkey ON public.r3_merchant USING btree (shop)',
  "CREATE UNIQUE INDEX r3_payment_proof ON public.r1_documents USING btree (company, (((data -> 'trade'::text) ->> 'providerRef'::text))) WHERE (((data -> 'trade'::text) ->> 'providerRef'::text) IS NOT NULL)",
  'CREATE UNIQUE INDEX r3_readings_pkey ON public.r3_readings USING btree (stream, event_key, revision)',
  "CREATE UNIQUE INDEX r3_shift ON public.r1_documents USING btree ((((data -> 'trade'::text) ->> 'shop'::text))) WHERE ((kind = 't.shift'::text) AND (stage = ANY (ARRAY['OPEN'::text, 'COUNTED'::text, 'DIFFERENCE'::text])))",
  'CREATE UNIQUE INDEX r3_trial_pkey ON public.r3_trial USING btree (module)',
  'r3_channel:CHECK ((amount > (0)::numeric))',
  "r3_channel:CHECK ((direction = ANY (ARRAY['PAY'::text, 'REFUND'::text])))",
  "r3_channel:CHECK ((outcome = ANY (ARRAY['CONFIRMED'::text, 'FAILED'::text])))",
  'r3_channel:FOREIGN KEY (merchant) REFERENCES r3_merchant(merchant)',
  'r3_channel:FOREIGN KEY (ticket) REFERENCES r1_documents(id)',
  'r3_channel:PRIMARY KEY (merchant, reference)',
  'r3_channel:UNIQUE (ticket, direction)',
  'r3_channel:merchant:text!,reference:text!,ticket:uuid!,direction:text!,currency:text!,amount:numeric(28,0)!,outcome:text!,verified_at:timestamp with time zone!',
  "r3_hourly:SELECT binding, max(binding_version) AS binding_version, date_trunc('hour'::text, sample, 'UTC'::text) AS hour, (count(*))::integer AS samples, min(reading) AS minimum, max(reading) AS maximum, round(avg(reading), 6) AS average FROM r3_latest WHERE (quality = 'VALID'::text) GROUP BY binding, (date_trunc('hour'::text, sample, 'UTC'::text));",
  'r3_hourly:binding:uuid,binding_version:integer,hour:timestamp with time zone,samples:integer,minimum:numeric,maximum:numeric,average:numeric',
  'r3_latest:SELECT DISTINCT ON (stream, event_key) stream, event_key, revision, binding, binding_version, sample, received, batch, payload, reading, quality FROM r3_readings ORDER BY stream, event_key, revision DESC;',
  'r3_latest:stream:text,event_key:text,revision:integer,binding:uuid,binding_version:integer,sample:timestamp with time zone,received:timestamp with time zone,batch:uuid,payload:jsonb,reading:numeric(24,6),quality:text',
  'r3_lease:CHECK ((until_at > issued))',
  'r3_lease:FOREIGN KEY (binding) REFERENCES r0_records(id)',
  'r3_lease:FOREIGN KEY (owner_id) REFERENCES r0_users(id)',
  'r3_lease:PRIMARY KEY (id)',
  'r3_lease:id:uuid!,binding:uuid!,owner_id:uuid!,issued:timestamp with time zone!,until_at:timestamp with time zone!',
  'r3_merchant:FOREIGN KEY (shop) REFERENCES r0_records(id)',
  'r3_merchant:PRIMARY KEY (shop)',
  'r3_merchant:UNIQUE (merchant)',
  'r3_merchant:shop:uuid!,merchant:text!',
  'r3_readings:CHECK ((revision > 0))',
  'r3_readings:FOREIGN KEY (batch) REFERENCES r3_lease(id)',
  'r3_readings:FOREIGN KEY (binding) REFERENCES r0_records(id)',
  'r3_readings:PRIMARY KEY (stream, event_key, revision)',
  'r3_readings:stream:text!,event_key:text!,revision:integer!,binding:uuid!,binding_version:integer!,sample:timestamp with time zone!,received:timestamp with time zone!,batch:uuid!,payload:jsonb!,reading:numeric(24,6)!,quality:text!',
  "r3_trial:CHECK ((module = ANY (ARRAY['31'::text, '32'::text, '36'::text])))",
  'r3_trial:PRIMARY KEY (module)',
  'r3_trial:module:text!,instance:uuid!,candidate:text!,enabled:boolean!',
];

export async function verifyExpansion(db: EntityManager) {
  const rows: { def: string }[] = await db.query(
    `SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i
      JOIN pg_class c ON c.oid=i.indexrelid AND c.relnamespace='public'::regnamespace
      WHERE i.indisvalid AND i.indisready AND left(c.relname,3)='r3_'
    UNION ALL SELECT c.relname||':'||pg_get_constraintdef(k.oid)
      FROM pg_constraint k JOIN pg_class c ON k.conrelid=c.oid
      WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1) AND k.convalidated AND k.contype<>'n'
    UNION ALL SELECT c.relname||':'||string_agg(a.attname||':'||format_type(a.atttypid,a.atttypmod)||
      CASE WHEN a.attnotnull THEN '!' ELSE '' END, ',' ORDER BY a.attnum)
      FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1) GROUP BY c.relname
    UNION ALL SELECT viewname||':'||regexp_replace(trim(definition),'[[:space:]]+',' ','g') FROM pg_views
      WHERE schemaname='public' AND viewname=ANY($1)`,
    [await expansionTables(db)],
  );
  const baseline = await internationalInstalled(db)
    ? required.map(def => def.startsWith('r3_trial:CHECK ') ?
        "r3_trial:CHECK ((module = ANY (ARRAY['31'::text, '32'::text, '33'::text, '34'::text, '36'::text])))" : def)
    : required;
  const expected = (await declineInstalled(db)) ? [...baseline,...declines] : baseline;
  const actual = new Set(rows.map(r => r.def));
  if (rows.length !== expected.length || !expected.every(def => actual.has(def)))
    throw new Error('扩围结构、约束或读模型不一致');
  const [defaults] = await db.query(`SELECT count(*)=1 AS ok FROM pg_attrdef d
    JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
    WHERE d.adrelid='r3_trial'::regclass AND a.attname='enabled' AND pg_get_expr(d.adbin,d.adrelid)='false'`);
  if (!defaults.ok) throw new Error('扩围登记必须默认关闭');
}
