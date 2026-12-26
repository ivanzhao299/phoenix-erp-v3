import { MigrationInterface, QueryRunner } from 'typeorm';

// Explicitly registered by r0/install only. Legacy TypeORM non-recursive glob cannot load this chain.
export class Governance1798117200000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`
      CREATE TABLE r0_installation(
        singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), instance uuid UNIQUE NOT NULL,
        database_name text NOT NULL DEFAULT current_database(), key_check text NOT NULL, first_company uuid, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE r0_people(
        id uuid PRIMARY KEY, roster_hash text UNIQUE NOT NULL, verified_by text NOT NULL,
        verified_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE r0_users(
        id uuid PRIMARY KEY, person uuid NOT NULL REFERENCES r0_people(id), login text UNIQUE NOT NULL,
        label text NOT NULL, office text NOT NULL CHECK(office IN ('CONFIG','CONTROL','MEMBER')),
        status text NOT NULL CHECK(status IN ('INVITED','ACTIVE','DISABLED','ARCHIVED')),
        invite_hash text, invite_until timestamptz, password_hash text, factor text, recovery_hash text,
        reset_session uuid, reset_until timestamptz, reset_by uuid REFERENCES r0_users(id), pending_factor text,
        last_step bigint NOT NULL DEFAULT -1, failures integer NOT NULL DEFAULT 0, locked_until timestamptz,
        version int NOT NULL DEFAULT 1, last_login timestamptz, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX r0_invitation ON r0_users(invite_hash) WHERE invite_hash IS NOT NULL;
      CREATE TABLE r0_sessions(
        id uuid PRIMARY KEY, token_hash text UNIQUE NOT NULL, uid uuid NOT NULL REFERENCES r0_users(id),
        started timestamptz NOT NULL DEFAULT now(), seen timestamptz NOT NULL DEFAULT now(), revoked timestamptz,
        device text NOT NULL, instance text NOT NULL
      );
      CREATE INDEX r0_session_owner ON r0_sessions(uid,seen);
      CREATE SEQUENCE r0_code;
      CREATE TABLE r0_records(
        id uuid PRIMARY KEY, code text UNIQUE NOT NULL, kind text NOT NULL, company text NOT NULL,
        state text NOT NULL CHECK(state IN ('ACTIVE','FROZEN','DISABLED','ARCHIVED')),
        version integer NOT NULL CHECK(version>0), data jsonb NOT NULL, key_name text, barcode text,
        changed_at timestamptz NOT NULL DEFAULT now(), CHECK(jsonb_typeof(data)='object')
      );
      CREATE UNIQUE INDEX r0_key ON r0_records(company,kind,key_name) WHERE key_name IS NOT NULL;
      CREATE UNIQUE INDEX r0_barcode ON r0_records(company,barcode) WHERE barcode IS NOT NULL;
      CREATE INDEX r0_domain ON r0_records(company,kind);
      CREATE VIEW biz_projects AS SELECT id,code,company,state,version,data->>'name' AS name
        FROM r0_records WHERE kind='project';
      CREATE TABLE r0_versions(
        id uuid NOT NULL, version integer NOT NULL, snapshot jsonb NOT NULL, request_id uuid NOT NULL,
        changed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(id,version)
      );
      CREATE TABLE r0_requests(
        id uuid PRIMARY KEY, author uuid NOT NULL REFERENCES r0_users(id), reviewer uuid REFERENCES r0_users(id),
        stage text NOT NULL CHECK(stage IN ('DRAFT','PENDING','APPROVED','REJECTED','WITHDRAWN','SCHEDULED')),
        flow text NOT NULL, entries jsonb NOT NULL, reason text NOT NULL, decision text, effective_at timestamptz,
        submitted timestamptz NOT NULL DEFAULT now(), decided timestamptz
      );
      CREATE INDEX r0_pending ON r0_requests(stage,submitted);
      CREATE TABLE r0_receipts(
        uid uuid NOT NULL, idem uuid NOT NULL, fingerprint text NOT NULL, result jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(uid,idem)
      );
      CREATE TABLE r0_events(
        seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor text NOT NULL, verb text NOT NULL,
        target text NOT NULL, trace uuid NOT NULL, outcome text NOT NULL, detail jsonb NOT NULL,
        happened timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX r0_events_trace ON r0_events(trace);
      CREATE TABLE r0_outbox(
        uid uuid NOT NULL REFERENCES r0_users(id), event text NOT NULL, label text NOT NULL,
        queued_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz,
        attempts int NOT NULL DEFAULT 0, PRIMARY KEY(uid,event)
      );
      CREATE TABLE r0_inbox(
        uid uuid NOT NULL REFERENCES r0_users(id), event text NOT NULL, label text NOT NULL,
        sent_at timestamptz NOT NULL DEFAULT now(), seen_at timestamptz, PRIMARY KEY(uid,event)
      );
      CREATE TABLE r0_files(
        id uuid PRIMARY KEY, company uuid NOT NULL REFERENCES r0_records(id), owner_id uuid NOT NULL REFERENCES r0_users(id),
        mime text NOT NULL, content bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE r0_numbers(
        company text NOT NULL, kind text NOT NULL, year int NOT NULL, last_no bigint NOT NULL,
        PRIMARY KEY(company,kind,year)
      );
      CREATE TABLE r0_quality(
        record_id uuid PRIMARY KEY REFERENCES r0_records(id), owner_id uuid NOT NULL REFERENCES r0_users(id),
        state text NOT NULL CHECK(state IN ('ASSIGNED','FIXED','CLOSED')), reason text NOT NULL,
        version int NOT NULL, changed_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE r0_exports(
        id uuid PRIMARY KEY, uid uuid NOT NULL REFERENCES r0_users(id), filters jsonb NOT NULL,
        expires timestamptz NOT NULL DEFAULT now()+interval '24 hours'
      )`);
  }
  async down(db: QueryRunner) {
    // Prevent a writer from racing the empty check. The caller must keep the
    // same transaction through removal of the migration ledger entry.
    if (!db.isTransactionActive) throw new Error('Governance rollback requires a transaction');
    const tables = [
      'r0_quality',
      'r0_exports',
      'r0_numbers',
      'r0_files',
      'r0_inbox',
      'r0_outbox',
      'r0_events',
      'r0_receipts',
      'r0_requests',
      'r0_versions',
      'r0_records',
      'r0_sessions',
      'r0_users',
      'r0_people',
      'r0_installation',
    ];
    const names = tables.map((name) => 'public.' + name).join(',');
    await db.query(`LOCK TABLE ${names} IN ACCESS EXCLUSIVE MODE`);
    for (const table of tables) {
      const [row] = await db.query(`SELECT 1 FROM public.${table} LIMIT 1`);
      if (row) throw new Error('Governance rollback refused on nonempty tables');
    }
    await db.query(`DROP VIEW public.biz_projects;
      DROP TABLE ${names};
      DROP SEQUENCE public.r0_code`);
  }
}
