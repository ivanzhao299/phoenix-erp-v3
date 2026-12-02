import { MigrationInterface, QueryRunner } from 'typeorm';

/** @allow-data-dml: initialize derived report evidence from existing test stock and capture subsequent committed inventory movements. */
export class EggInventoryDaily1796130000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      LOCK TABLE inv_batches, inv_ledger, brd_houses, md_egg_source_profiles, md_egg_source_changes IN SHARE ROW EXCLUSIVE MODE;
      CREATE VIEW egg_daily_farm_warehouses AS
      WITH candidates AS (
        SELECT w.company_code,w.warehouse_code,f.farm_code
        FROM wms_warehouses w JOIN brd_farms f ON f.company_code=w.company_code AND f.mapped_site_code=w.site_code
        WHERE NULLIF(w.site_code,'') IS NOT NULL AND w.domain='OPERATIONAL'
        UNION
        SELECT w.company_code,w.warehouse_code,h.farm_code FROM wms_warehouses w
        JOIN production_cutover_scopes s ON s.company_code=w.company_code AND s.warehouse_code=w.warehouse_code AND s.state<>'DRAFT'
        JOIN brd_houses h ON h.house_code=s.house_code
        WHERE w.domain='OPERATIONAL'
        UNION
        SELECT w.company_code,w.warehouse_code,h.farm_code FROM wms_warehouses w
        JOIN inv_batches b ON b.company_code=w.company_code AND b.warehouse_code=w.warehouse_code AND b.source_type='TEMP_PRODUCTION'
        JOIN brd_houses h ON b.collection_batch_ref='HOUSE-'||h.house_code
          OR b.source_profile_snapshot->0->>'houseCode'=h.house_code
        WHERE w.domain='OPERATIONAL' AND w.type='EGG_FARM'
          AND EXISTS (SELECT 1 FROM inv_ledger l WHERE l.batch_no=b.batch_no AND l.company_code=b.company_code
            AND l.ref_no=b.source_no AND l.change_type='TEMP_PRODUCTION_INBOUND' AND l.qty_change>0)
      )
      SELECT c.company_code,c.warehouse_code,min(c.farm_code) AS farm_code FROM candidates c
      JOIN brd_farms f ON f.farm_code=c.farm_code AND f.company_code=c.company_code
      GROUP BY c.company_code,c.warehouse_code HAVING count(DISTINCT c.farm_code)=1;

      CREATE VIEW egg_daily_parent_batches AS
        SELECT batch_no,root_batch_no AS parent FROM production_batch_roots
        UNION ALL SELECT batch_no,source_batch_no FROM production_conversion_return_receipts
        UNION ALL SELECT target_batch_no,source_batch_no FROM wms_transfer_items WHERE target_batch_no IS NOT NULL
        UNION ALL SELECT damaged_batch_no,source_batch_no FROM wms_transfer_items WHERE damaged_batch_no IS NOT NULL
        UNION ALL SELECT target_batch_no,batch_no FROM wms_defect_dispositions WHERE target_batch_no IS NOT NULL
        UNION ALL SELECT 'RET-'||s.sale_no||'-'||a.id,a.batch_no FROM store_sale_allocations a
          JOIN sal_store_sales s ON s.id=a.sale_id WHERE a.returned_qty>0
        UNION ALL SELECT 'RET-'||s.return_no||'-'||i.id,a.batch_no FROM sal_return_items i
          JOIN sal_return_orders s ON s.id=i.return_order_id
          JOIN sal_order_item_batch_allocations a ON a.sales_order_item_id=i.sales_order_item_id AND a.outbound_qty>0;

      CREATE FUNCTION egg_daily_admitted(target text) RETURNS boolean LANGUAGE sql STABLE AS $fn$
        WITH RECURSIVE ancestors(batch_no) AS (
          SELECT target UNION SELECT p.parent FROM ancestors a JOIN egg_daily_parent_batches p ON p.batch_no=a.batch_no
        ), leaves AS (
          SELECT a.batch_no FROM ancestors a WHERE NOT EXISTS(SELECT 1 FROM egg_daily_parent_batches p WHERE p.batch_no=a.batch_no)
        ) SELECT EXISTS(SELECT 1 FROM leaves)
        AND NOT EXISTS(SELECT 1 FROM ancestors a JOIN production_batch_raw_roots r USING(batch_no))
        -- A common egg ancestor alone cannot turn a processed product into graded shell eggs.
        AND EXISTS(SELECT 1 FROM inv_batches child WHERE child.batch_no=target AND (
          EXISTS(SELECT 1 FROM leaves l JOIN inv_batches root ON root.batch_no=l.batch_no
            WHERE root.product_code=child.product_code)
          OR EXISTS(SELECT 1 FROM md_egg_source_changes c CROSS JOIN LATERAL
            jsonb_array_elements(CASE WHEN jsonb_typeof(c.approval->'snapshot'->'items')='array'
              THEN c.approval->'snapshot'->'items' ELSE '[]'::jsonb END) item
            WHERE c.state IN ('APPROVED','REVOKE_REQUESTED') AND c.company_code=child.company_code
              AND item->>'productCode'=child.product_code AND item->>'skuCode'=child.sku_code)))
        AND NOT EXISTS(SELECT 1 FROM leaves l WHERE NOT EXISTS(
          SELECT 1 FROM inv_batches b JOIN inv_ledger e ON e.batch_no=b.batch_no AND e.ref_no=b.source_no
          WHERE b.batch_no=l.batch_no AND b.source_type='TEMP_PRODUCTION' AND e.change_type='TEMP_PRODUCTION_INBOUND'
            AND e.company_code=b.company_code AND e.qty_change>0))
      $fn$;

      CREATE TABLE egg_daily_epoch AS SELECT initialized_at AS started_at,clock_timestamp() AS installed_at FROM wms_close_capture_epoch;
      CREATE TABLE egg_daily_batches (
        batch_no text PRIMARY KEY, company_code text NOT NULL, warehouse_code text NOT NULL,
        farm_code text, grade text NOT NULL, shell text NOT NULL, egg_date date, unit text NOT NULL, receipt_house text, production_ref text
      );
      CREATE VIEW egg_daily_identity AS
        SELECT b.batch_no,b.company_code,b.warehouse_code,w.farm_code,
          coalesce(nullif(b.grade_code_std,''),nullif(b.quality_grade,''),'UNKNOWN') AS grade,
          CASE coalesce(b.variety_code,s.variety_code,p.variety_code)
            WHEN 'EGG_RED' THEN 'RED' WHEN 'EGG_PINK' THEN 'PINK'
            ELSE CASE WHEN b.source_profile_snapshot->0->>'productMode'='STANDARD'
              OR (p.product_code IS NOT NULL AND p.variety_code IS NULL AND b.variety_code IS NULL AND s.variety_code IS NULL)
              THEN 'STANDARD' ELSE 'UNKNOWN' END END AS shell,
          b.egg_date,coalesce(b.unit,'') AS unit,CASE WHEN b.source_type='TEMP_PRODUCTION' THEN
            coalesce(nullif(b.source_profile_snapshot->0->>'houseCode',''),substring(b.collection_batch_ref from '^HOUSE-(.+)$')) END AS receipt_house,
          CASE WHEN b.source_type='TEMP_PRODUCTION' THEN b.source_no END AS production_ref
        FROM inv_batches b LEFT JOIN egg_daily_farm_warehouses w USING(company_code,warehouse_code)
        LEFT JOIN product_skus s ON s.sku_code=b.sku_code AND s.product_code=b.product_code
        LEFT JOIN mst_products p ON p.product_code=b.product_code
        WHERE b.material_code IS NULL AND b.company_code IS NOT NULL AND b.warehouse_code IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM production_batch_qualifications qual
            WHERE qual.batch_no=b.batch_no AND qual.processing_stage='WIP')
          AND official_inventory_allows(b.batch_no,b.company_code,b.warehouse_code,b.product_code,b.sku_code,b.material_code);

      -- Freeze the commercial schedule as it stood at each change, including empty/legacy profiles.
      CREATE VIEW egg_daily_house_catalog AS
        SELECT h.house_code,h.farm_code,h.status,
          coalesce(jsonb_agg(jsonb_build_object('start',p.effective_date,'end',p.expire_date,
            'shell',CASE WHEN p.product_mode='STANDARD' AND p.variety_code IS NULL THEN 'STANDARD'
              WHEN p.product_mode='VARIANT' AND p.variety_code='EGG_RED' THEN 'RED'
              WHEN p.product_mode='VARIANT' AND p.variety_code='EGG_PINK' THEN 'PINK' ELSE 'UNKNOWN' END,
            'warehouse',to_jsonb(c)->'payload'->>'warehouseCode','items',c.approval->'snapshot'->'items') ORDER BY p.profile_code)
            FILTER(WHERE p.profile_code IS NOT NULL),'[]'::jsonb) AS schedules
        FROM brd_houses h JOIN brd_farms f ON f.farm_code=h.farm_code
        LEFT JOIN md_egg_source_profiles p ON p.house_code=h.house_code AND p.company_code=f.company_code
          AND p.farm_code=h.farm_code AND p.status='ACTIVE'
        LEFT JOIN md_egg_source_changes c ON c.new_profile_code=p.profile_code AND c.house_code=h.house_code
          AND c.company_code=p.company_code AND c.state IN ('APPROVED','REVOKE_REQUESTED')
        GROUP BY h.house_code,h.farm_code,h.status;
      CREATE TABLE egg_daily_house_history (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,house_code text NOT NULL,farm_code text NOT NULL,
        effective_at timestamptz NOT NULL,active boolean NOT NULL,schedules jsonb NOT NULL,transaction_ref xid8
      );
      CREATE INDEX egg_daily_house_history_idx ON egg_daily_house_history(farm_code,house_code,effective_at DESC,id DESC);
      INSERT INTO egg_daily_house_history(house_code,farm_code,effective_at,active,schedules)
        SELECT house_code,farm_code,'-infinity',status='ACTIVE',schedules FROM egg_daily_house_catalog;
      -- Persist PostgreSQL's commit timestamp before the server recycles old transaction metadata.
      CREATE TABLE egg_daily_commits (transaction_ref xid8 PRIMARY KEY, committed_at timestamptz);
      CREATE INDEX egg_daily_unresolved_commits ON egg_daily_commits(transaction_ref) WHERE committed_at IS NULL;
      CREATE FUNCTION egg_daily_resolve_commits() RETURNS void LANGUAGE sql AS $fn$
        UPDATE egg_daily_commits c SET committed_at=r.stamp
        FROM (
          SELECT transaction_ref,CASE WHEN current_setting('track_commit_timestamp')='on'
            THEN pg_xact_commit_timestamp(transaction_ref::xid) END AS stamp
          FROM egg_daily_commits WHERE committed_at IS NULL
        ) r WHERE c.transaction_ref=r.transaction_ref AND c.committed_at IS NULL AND r.stamp IS NOT NULL
      $fn$;
      CREATE FUNCTION egg_daily_completion_time() RETURNS timestamptz LANGUAGE plpgsql AS $fn$
      DECLARE posted timestamptz;
      BEGIN
        posted:=nullif(current_setting('phoenix.egg_daily_posted_at',true),'')::timestamptz;
        IF posted IS NULL THEN
          PERFORM pg_advisory_xact_lock_shared(hashtextextended('egg-daily-cutoff',0));
          posted:=clock_timestamp();
          INSERT INTO egg_daily_commits(transaction_ref) VALUES(pg_current_xact_id()) ON CONFLICT DO NOTHING;
          PERFORM set_config('phoenix.egg_daily_posted_at',posted::text,true);
        END IF;
        RETURN posted;
      END $fn$;
      CREATE FUNCTION egg_daily_catalog_changed() RETURNS trigger LANGUAGE plpgsql AS $fn$
      DECLARE code text; prior_farm text; stamp timestamptz;
      BEGIN
        code:=CASE WHEN TG_OP='DELETE' THEN OLD.house_code ELSE NEW.house_code END;
        stamp:=egg_daily_completion_time();
        IF TG_TABLE_NAME='brd_houses' AND TG_OP<>'INSERT' THEN
          prior_farm:=OLD.farm_code;
          INSERT INTO egg_daily_house_history(house_code,farm_code,effective_at,active,schedules,transaction_ref)
            VALUES(OLD.house_code,prior_farm,stamp,false,'[]',pg_current_xact_id());
        END IF;
        INSERT INTO egg_daily_house_history(house_code,farm_code,effective_at,active,schedules,transaction_ref)
          SELECT house_code,farm_code,stamp,status='ACTIVE',schedules,pg_current_xact_id()
          FROM egg_daily_house_catalog WHERE house_code=code OR (TG_OP='UPDATE' AND house_code=OLD.house_code);
        RETURN NULL;
      END $fn$;
      CREATE CONSTRAINT TRIGGER egg_daily_house_changed AFTER INSERT OR UPDATE OR DELETE ON brd_houses
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION egg_daily_catalog_changed();
      CREATE CONSTRAINT TRIGGER egg_daily_profile_changed AFTER INSERT OR UPDATE OR DELETE ON md_egg_source_profiles
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION egg_daily_catalog_changed();
      CREATE CONSTRAINT TRIGGER egg_daily_approval_changed AFTER INSERT OR UPDATE OR DELETE ON md_egg_source_changes
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION egg_daily_catalog_changed();

      CREATE TABLE egg_daily_events (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, capture_id bigint UNIQUE,
        batch_no text NOT NULL REFERENCES egg_daily_batches, recorded_at timestamptz NOT NULL,
        transaction_ref text NOT NULL, kind text NOT NULL, movement text NOT NULL, quantity numeric NOT NULL,
        reference text NOT NULL,company_code text,warehouse_code text,farm_code text,unit text,commit_ref xid8
      );
      CREATE INDEX egg_daily_events_farm_date ON egg_daily_events(company_code,warehouse_code,recorded_at);
      CREATE INDEX egg_daily_unassigned_scope ON egg_daily_events(company_code,warehouse_code) WHERE farm_code IS NULL;
      CREATE INDEX egg_daily_events_batch_date ON egg_daily_events(batch_no,recorded_at);
      CREATE INDEX egg_daily_batches_scope ON egg_daily_batches(company_code,farm_code,warehouse_code);
      CREATE TABLE egg_daily_sealed (
        farm_code text NOT NULL,business_date date NOT NULL,scope_key text NOT NULL,report jsonb NOT NULL,
        PRIMARY KEY(farm_code,business_date,scope_key)
      );

      INSERT INTO egg_daily_batches SELECT i.* FROM egg_daily_identity i WHERE egg_daily_admitted(i.batch_no);
      INSERT INTO egg_daily_events(capture_id,batch_no,recorded_at,transaction_ref,kind,movement,quantity,reference,company_code,warehouse_code,farm_code,unit)
        SELECT e.id,e.batch_no,x.t,e.source_xid::text,e.event_kind,coalesce(e.movement_type,''),e.quantity,coalesce(l.ref_no,''),e.company_code,e.warehouse_code,w.farm_code,e.unit
        FROM wms_close_capture e JOIN egg_daily_batches b USING(batch_no)
        JOIN (SELECT source_xid,min(recorded_at) t FROM wms_close_capture GROUP BY source_xid) x USING(source_xid)
        LEFT JOIN egg_daily_farm_warehouses w ON w.company_code=e.company_code AND w.warehouse_code=e.warehouse_code
        LEFT JOIN inv_ledger l ON l.id=e.ledger_id WHERE e.quantity IS NOT NULL;
      -- Stock already present before the warehouse capture began is an automatic opening balance.
      INSERT INTO egg_daily_events(batch_no,recorded_at,transaction_ref,kind,movement,quantity,reference,company_code,warehouse_code,farm_code,unit)
        WITH balances AS (
          SELECT b.batch_no,b.company_code,b.warehouse_code,b.unit,b.qty AS quantity
          FROM inv_batches b JOIN egg_daily_batches tracked USING(batch_no)
          UNION ALL
          SELECT batch_no,company_code,warehouse_code,unit,-quantity FROM egg_daily_events WHERE kind='PHYSICAL'
        )
        SELECT b.batch_no,ep.started_at,'baseline','BASE','OPENING',sum(b.quantity),'',b.company_code,b.warehouse_code,w.farm_code,b.unit
        FROM balances b CROSS JOIN egg_daily_epoch ep
        LEFT JOIN egg_daily_farm_warehouses w ON w.company_code=b.company_code AND w.warehouse_code=b.warehouse_code
        GROUP BY b.batch_no,ep.started_at,b.company_code,b.warehouse_code,w.farm_code,b.unit HAVING sum(b.quantity)<>0;

      CREATE FUNCTION egg_daily_resolve_warehouse() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        UPDATE egg_daily_events e SET farm_code=w.farm_code FROM egg_daily_farm_warehouses w
        WHERE e.farm_code IS NULL AND e.company_code=w.company_code AND e.warehouse_code=w.warehouse_code
          AND w.company_code=NEW.company_code AND w.warehouse_code=NEW.warehouse_code;
        RETURN NULL;
      END $fn$;
      CREATE CONSTRAINT TRIGGER egg_daily_warehouse_resolved AFTER INSERT OR UPDATE ON wms_warehouses
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION egg_daily_resolve_warehouse();
      CREATE CONSTRAINT TRIGGER egg_daily_scope_resolved AFTER INSERT OR UPDATE ON production_cutover_scopes
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION egg_daily_resolve_warehouse();

      CREATE FUNCTION capture_egg_daily_event() RETURNS trigger LANGUAGE plpgsql AS $fn$
      DECLARE posted timestamptz; assigned_farm text; prior_farm text;
      BEGIN
        IF NEW.batch_no IS NULL OR NEW.quantity IS NULL THEN RETURN NULL; END IF;
        IF NOT EXISTS(SELECT 1 FROM egg_daily_batches WHERE batch_no=NEW.batch_no) THEN
          IF NOT EXISTS(SELECT 1 FROM inv_batches WHERE batch_no=NEW.batch_no AND
              (source_type IN ('TEMP_PRODUCTION','TRANSFER','TRANSFER_DAMAGE','DEFECT_TRANSFER','RETURN','STORE_RETURN')
               OR EXISTS(SELECT 1 FROM production_batch_roots WHERE batch_no=NEW.batch_no)))
            OR NOT egg_daily_admitted(NEW.batch_no) THEN RETURN NULL; END IF;
          INSERT INTO egg_daily_batches SELECT * FROM egg_daily_identity WHERE batch_no=NEW.batch_no
            ON CONFLICT(batch_no) DO NOTHING;
          IF NOT FOUND AND NOT EXISTS (SELECT 1 FROM egg_daily_batches WHERE batch_no=NEW.batch_no) THEN RETURN NULL; END IF;
        END IF;
        posted:=egg_daily_completion_time();
        SELECT farm_code INTO assigned_farm FROM egg_daily_farm_warehouses
          WHERE company_code=NEW.company_code AND warehouse_code=NEW.warehouse_code;
        IF assigned_farm IS NOT NULL AND NEW.movement_type='TEMP_PRODUCTION_INBOUND' AND NEW.quantity>0 THEN
          UPDATE egg_daily_events SET farm_code=assigned_farm WHERE farm_code IS NULL
            AND company_code=NEW.company_code AND warehouse_code=NEW.warehouse_code;
        END IF;
        -- Existing stock keeps its custody through outbound or adjustment even if someone edits warehouse master data.
        SELECT e.farm_code INTO prior_farm FROM egg_daily_events e
          WHERE e.batch_no=NEW.batch_no AND e.company_code=NEW.company_code AND e.warehouse_code=NEW.warehouse_code
            AND e.farm_code IS NOT NULL AND e.kind IN ('BASE','PHYSICAL')
          GROUP BY e.farm_code HAVING sum(e.quantity)>0 OR bool_or(e.commit_ref=NEW.source_xid)
          ORDER BY bool_or(e.commit_ref=NEW.source_xid) DESC NULLS LAST,max(e.id) DESC LIMIT 1;
        INSERT INTO egg_daily_events(capture_id,batch_no,recorded_at,transaction_ref,kind,movement,quantity,reference,company_code,warehouse_code,farm_code,unit,commit_ref)
          VALUES(NEW.id,NEW.batch_no,posted,NEW.source_xid::text,NEW.event_kind,coalesce(NEW.movement_type,''),NEW.quantity,
            coalesce((SELECT ref_no FROM inv_ledger WHERE id=NEW.ledger_id),''),NEW.company_code,NEW.warehouse_code,
            coalesce(prior_farm,assigned_farm),NEW.unit,NEW.source_xid);
        RETURN NULL;
      END $fn$;
      CREATE CONSTRAINT TRIGGER egg_daily_committed AFTER INSERT ON wms_close_capture
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION capture_egg_daily_event();
    `);
  }

  async down(q: QueryRunner) {
    await q.query(`
      DROP TRIGGER egg_daily_warehouse_resolved ON wms_warehouses;
      DROP TRIGGER egg_daily_scope_resolved ON production_cutover_scopes;
      DROP FUNCTION egg_daily_resolve_warehouse();
      DROP TRIGGER egg_daily_house_changed ON brd_houses;
      DROP TRIGGER egg_daily_profile_changed ON md_egg_source_profiles;
      DROP TRIGGER egg_daily_approval_changed ON md_egg_source_changes;
      DROP FUNCTION egg_daily_catalog_changed();
      DROP VIEW egg_daily_house_catalog;
      DROP TABLE egg_daily_house_history;
      DROP TRIGGER egg_daily_committed ON wms_close_capture;
      DROP FUNCTION capture_egg_daily_event();
      DROP FUNCTION egg_daily_completion_time();
      DROP FUNCTION egg_daily_resolve_commits();
      DROP TABLE egg_daily_commits;
      DROP TABLE egg_daily_sealed,egg_daily_events,egg_daily_batches,egg_daily_epoch;
      DROP VIEW egg_daily_identity;
      DROP FUNCTION egg_daily_admitted(text);
      DROP VIEW egg_daily_parent_batches,egg_daily_farm_warehouses;
    `);
  }
}
