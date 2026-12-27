import type { MigrationInterface, QueryRunner } from 'typeorm';

// @allow-data-dml: INSERT/UPDATE are in the runtime functions only. Installation creates no roles, bindings or business rows.
// Explicit installation *after* BookCapture in the isolated capture store only.
export class BookAccess1798142400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('采集权限安装需要事务');
    await db.query('LOCK TABLE r34.capture, r34.content IN ACCESS EXCLUSIVE MODE');
    await db.query(`CREATE TABLE r34.reader (
      principal oid PRIMARY KEY, login name UNIQUE NOT NULL, company text NOT NULL, book text NOT NULL,
      binding uuid UNIQUE NOT NULL
    )`);
    await db.query(`CREATE TABLE r34.holder (
      run uuid PRIMARY KEY REFERENCES r34.capture(run), principal oid NOT NULL, login name NOT NULL,
      binding uuid NOT NULL
    )`);
    await db.query('REVOKE ALL ON r34.reader, r34.holder FROM PUBLIC');
    // A grant is immutable. Even an explicit replay of a deleted binding gets a new identity.
    await db.query(`CREATE FUNCTION r34.fresh_binding() RETURNS trigger LANGUAGE plpgsql
      SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        NEW.binding := gen_random_uuid();
        RETURN NEW;
      END $$`);
    await db.query('REVOKE ALL ON FUNCTION r34.fresh_binding() FROM PUBLIC');
    await db.query(`CREATE TRIGGER new_reader BEFORE INSERT ON r34.reader
      FOR EACH ROW EXECUTE FUNCTION r34.fresh_binding()`);
    await db.query(`CREATE TRIGGER immutable_reader BEFORE UPDATE ON r34.reader
      FOR EACH ROW EXECUTE FUNCTION r34.protect_history()`);
    await db.query(`CREATE TRIGGER immutable_holder BEFORE UPDATE OR DELETE ON r34.holder
      FOR EACH ROW EXECUTE FUNCTION r34.protect_history()`);
    await db.query(`CREATE TRIGGER no_truncate BEFORE TRUNCATE ON r34.holder
      FOR EACH STATEMENT EXECUTE FUNCTION r34.protect_history()`);
    // Never trust a request-supplied user name or a session variable. The server login is pinned
    // by both OID and name. Revocation serializes with a publication, never with external I/O.
    await db.query(`CREATE FUNCTION r34.reader_id(s jsonb) RETURNS uuid
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      DECLARE who uuid;
      BEGIN
        SELECT a.binding INTO who FROM r34.reader a
          JOIN pg_catalog.pg_roles r ON a.principal=r.oid AND a.login=r.rolname
          WHERE r.rolname=session_user AND r.rolcanlogin AND NOT
            (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolinherit)
            AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
            AND NOT EXISTS (SELECT FROM pg_database WHERE datdba=r.oid)
            AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspowner=r.oid)
            AND NOT EXISTS (SELECT FROM pg_class WHERE relowner=r.oid)
            AND NOT EXISTS (SELECT FROM pg_proc WHERE proowner=r.oid)
            AND NOT EXISTS (SELECT FROM pg_proc f WHERE f.pronamespace='r34'::regnamespace
              AND has_function_privilege(r.oid,f.oid,'EXECUTE WITH GRANT OPTION'))
            AND NOT has_database_privilege(r.oid,current_database(),'CREATE,TEMP,CONNECT WITH GRANT OPTION')
            AND NOT has_schema_privilege(r.oid,'public','CREATE,USAGE')
            AND NOT has_schema_privilege(r.oid,'r34','CREATE,USAGE WITH GRANT OPTION')
            AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace='r34'::regnamespace
              AND c.relkind='r' AND (has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
                OR has_table_privilege(r.oid,c.oid,'DELETE,TRUNCATE,TRIGGER')))
            AND a.company=s->>'company' AND a.book=s->>'book'
          FOR SHARE OF a;
        IF who IS NULL THEN RAISE insufficient_privilege USING MESSAGE='无本公司账套采集权限'; END IF;
        IF (s = jsonb_build_object('company',s->>'company','book',s->>'book','period',s->>'period',
              'cutoff',s->>'cutoff','currency',s->>'currency','digits',s->'digits')
            AND s->>'period' ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'
            AND s->>'cutoff' ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' AND left(s->>'cutoff',7)=s->>'period'
            AND to_char((s->>'cutoff')::date,'YYYY-MM-DD')=s->>'cutoff'
            AND s->>'currency' ~ '^[A-Z]{3}$' AND (s->'digits')::text IN ('0','2','3')) IS NOT TRUE
          THEN RAISE EXCEPTION '核对口径错误'; END IF;
        RETURN who;
      END $$`);
    await db.query(`CREATE FUNCTION r34.acquire(s jsonb, ttl integer) RETURNS uuid
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      DECLARE who uuid := r34.reader_id(s); token uuid;
      BEGIN
        IF ttl IS NULL OR ttl NOT BETWEEN 1 AND 900 THEN RAISE EXCEPTION '读取租约期限无效'; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(s->'company',s->'book',s->'period')::text,0));
        UPDATE r34.capture SET state='LOST',finished=clock_timestamp()
          WHERE company=s->>'company' AND book=s->>'book' AND period=s->>'period'
          AND state='READING' AND expires<=clock_timestamp();
        INSERT INTO r34.capture(company,book,period,scope,run,state,expires)
          VALUES (s->>'company',s->>'book',s->>'period',s,gen_random_uuid(),'READING',clock_timestamp()+ttl*interval '1 second')
          ON CONFLICT DO NOTHING RETURNING run INTO token;
        IF token IS NULL THEN RAISE EXCEPTION '本账套期间已有读取任务'; END IF;
        INSERT INTO r34.holder(run,principal,login,binding)
          SELECT token,principal,login,binding FROM r34.reader WHERE binding=who;
        RETURN token;
      END $$`);
    await db.query(`CREATE FUNCTION r34.latest(s jsonb) RETURNS TABLE(snapshot jsonb,lines jsonb,stale boolean)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        PERFORM r34.reader_id(s);
        RETURN QUERY WITH attempts AS (
          SELECT c.seq,c.state,c.snapshot,c.content,c.expires FROM r34.capture c
          WHERE c.company=s->>'company' AND c.book=s->>'book' AND c.period=s->>'period' AND c.scope=s
        ) SELECT a.snapshot,d.lines,
          EXISTS(SELECT FROM attempts f WHERE f.seq>a.seq AND (f.state IN ('FAILED','LOST')
            OR (f.state='READING' AND f.expires<=clock_timestamp())))
          FROM attempts a JOIN r34.content d ON d.digest=a.content WHERE a.state='COMPLETE'
          ORDER BY a.seq DESC LIMIT 1;
      END $$`);
    // Reconstruct the two compact JSON tuples used by books-comparison.ts. Scope is part of the
    // content address. A caller with EXECUTE alone cannot substitute another book's content key.
    await db.query(`CREATE FUNCTION r34.validate_snapshot(s jsonb, h jsonb, items jsonb, pages jsonb) RETURNS void
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
      DECLARE pos text; payload text; amount numeric; checksum text;
      BEGIN
        IF (jsonb_typeof(items)='array' AND jsonb_array_length(items)<=10000
          AND jsonb_typeof(pages)='array' AND jsonb_array_length(pages) BETWEEN 1 AND 100
          AND h=jsonb_build_object('scope',s,'version',h->>'version','total',h->>'total',
            'content',h->>'content','digest',h->>'digest')
          AND h->>'version' ~ '^[1-9][0-9]{0,27}$' AND h->>'total' ~ '^-?(0|[1-9][0-9]{0,27})$'
          AND (SELECT sum((p->>'count')::integer)=jsonb_array_length(items)
            AND count(DISTINCT p->>'cursorDigest')=count(*)
            AND bool_and((p=jsonb_build_object('page',i,'count',(p->>'count')::integer,'cursorDigest',p->>'cursorDigest')
              AND p->>'count' ~ '^(0|[1-9][0-9]{0,4})$' AND p->>'cursorDigest' ~ '^[0-9a-f]{64}$') IS TRUE)
            FROM jsonb_array_elements(pages) WITH ORDINALITY AS m(p,i))) IS NOT TRUE
          THEN RAISE EXCEPTION '采集清单或口径错误'; END IF;
        IF EXISTS (SELECT FROM jsonb_array_elements(items) l
          WHERE (l=jsonb_build_object('id',l->>'id','label',l->>'label','customer',l->>'customer',
              'department',l->>'department','subject',l->>'subject','minor',l->>'minor')
            AND l->>'minor' ~ '^(0|-?[1-9][0-9]{0,27})$' AND l->>'subject' IS NOT NULL
            AND l->>'department' IS NOT NULL AND btrim(l->>'id')<>'' AND btrim(l->>'customer')<>''
            AND btrim(l->>'label')<>'') IS NOT TRUE)
          OR EXISTS (SELECT FROM jsonb_array_elements(items) l
            GROUP BY l->>'id',l->>'subject',l->>'department' HAVING count(*)>1)
          THEN RAISE EXCEPTION '采集行无效'; END IF;
        pos := array_to_json(ARRAY[s->'company',s->'book',s->'period',s->'cutoff',s->'currency',s->'digits'])::text;
        SELECT coalesce(sum((l->>'minor')::numeric),0),
          coalesce(string_agg(array_to_json(ARRAY[l->>'id',l->>'customer',l->>'label',
            l->>'subject',l->>'department',l->>'minor'])::text,',' ORDER BY i),'')
          INTO amount,payload FROM jsonb_array_elements(items) WITH ORDINALITY AS x(l,i);
        checksum := encode(sha256(convert_to('['||to_json(pos)::text||',['||payload||']]','UTF8')),'hex');
        IF (amount::text=h->>'total' AND checksum=h->>'content' AND h->>'digest'=
            encode(sha256(convert_to(array_to_json(ARRAY[h->>'version',checksum,h->>'total'])::text,'UTF8')),'hex')) IS NOT TRUE
          THEN RAISE EXCEPTION '快照摘要或控制合计不符'; END IF;
      END $$`);
    await db.query(`CREATE FUNCTION r34.finish(s jsonb, token uuid, h jsonb, items jsonb, pages jsonb) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      DECLARE who uuid := r34.reader_id(s); prev jsonb;
      BEGIN
        PERFORM FROM r34.capture c JOIN r34.holder a USING(run)
          WHERE c.run=token AND c.scope=s AND a.binding=who AND a.login=session_user
          AND c.state='READING' AND c.expires>clock_timestamp() FOR UPDATE OF c;
        IF NOT FOUND THEN RAISE EXCEPTION '采集已结束或租约失效'; END IF;
        IF h IS NOT NULL THEN
          PERFORM r34.validate_snapshot(s,h,items,pages);
          SELECT snapshot INTO prev FROM r34.latest(s);
          IF (prev->>'version')::numeric > (h->>'version')::numeric OR
            (prev->>'version'=h->>'version' AND prev->>'digest'<>h->>'digest')
            THEN RAISE EXCEPTION '来源版本冲突或倒退'; END IF;
          INSERT INTO r34.content(digest,lines) VALUES (h->>'content',items) ON CONFLICT DO NOTHING;
          PERFORM FROM r34.content WHERE digest=h->>'content' AND lines=items;
          IF NOT FOUND THEN RAISE EXCEPTION '原有快照内容不符'; END IF;
        ELSIF items IS NOT NULL OR pages IS NOT NULL THEN
          RAISE EXCEPTION '错误的失败记录';
        END IF;
        UPDATE r34.capture SET state=CASE WHEN h IS NULL THEN 'FAILED' ELSE 'COMPLETE' END,
          finished=clock_timestamp(),content=h->>'content',snapshot=h,manifest=pages
          WHERE run=token AND state='READING' AND expires>clock_timestamp();
        IF NOT FOUND THEN RAISE EXCEPTION '采集发布时租约失效'; END IF;
      END $$`);
    await db.query(`REVOKE ALL ON FUNCTION r34.reader_id(jsonb), r34.acquire(jsonb,integer), r34.latest(jsonb),
      r34.validate_snapshot(jsonb,jsonb,jsonb,jsonb), r34.finish(jsonb,uuid,jsonb,jsonb,jsonb) FROM PUBLIC`);
  }

  async down(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('采集权限回退需要事务');
    await db.query('LOCK TABLE r34.reader, r34.holder, r34.capture, r34.content IN ACCESS EXCLUSIVE MODE');
    const [row] = await db.query(`SELECT EXISTS(SELECT FROM r34.reader) OR EXISTS(SELECT FROM r34.holder)
      OR EXISTS(SELECT FROM r34.capture) OR EXISTS(SELECT FROM r34.content) AS used`);
    if (row.used) throw new Error('存在绑定或采集历史，须前向修复');
    await db.query('DROP FUNCTION r34.finish(jsonb,uuid,jsonb,jsonb,jsonb)');
    await db.query('DROP FUNCTION r34.validate_snapshot(jsonb,jsonb,jsonb,jsonb)');
    await db.query('DROP FUNCTION r34.latest(jsonb)');
    await db.query('DROP FUNCTION r34.acquire(jsonb,integer)');
    await db.query('DROP FUNCTION r34.reader_id(jsonb)');
    await db.query('DROP TABLE r34.holder');
    await db.query('DROP TABLE r34.reader');
    await db.query('DROP FUNCTION r34.fresh_binding()');
  }
}
