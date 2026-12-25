-- Read-only T14 prerequisite. One row per warehouse and inventory date.
-- TIMER is necessary. A restart record and physical counts must be checked separately.
WITH receipts AS (
 SELECT r.warehouse, r.day, r.at_time, r.mode, r.result->>'digest' AS digest,
        count(c.id) AS seals,
        bool_and(c.data->>'digest'=r.result->>'digest'
         AND c.data->'summary'=r.result->'summary'
         AND u.person<>v.person AND s.actor=v.id AND s.op='seal'
         AND s.snapshot->>'stage'='SEALED' AND s.snapshot->'data'=c.data
         AND s.at_time>=r.at_time AND length(trim(c.data->>'proof'))>0) AS agrees
 FROM r1_runs r
 LEFT JOIN r1_documents c ON c.kind='close' AND c.anchor=r.warehouse AND c.stage='SEALED'
         AND c.data->>'day'=r.day::text
 LEFT JOIN r0_users u ON u.id=c.author
 LEFT JOIN r0_users v ON v.id::text=c.data->>'reviewer'
 LEFT JOIN r1_steps s ON s.doc=c.id AND s.version=c.version
 GROUP BY r.warehouse,r.day
), checked AS (
 SELECT *, coalesce(mode='TIMER' AND seals=1 AND agrees AND digest IS NOT NULL
   AND EXISTS(SELECT 1 FROM r1_documents o WHERE o.kind='opening' AND o.stage='POSTED'
     AND o.anchor=receipts.warehouse AND receipts.day>(o.data->>'day')::date),false) AS qualified
 FROM receipts
)
SELECT warehouse,day,mode,at_time,seals,coalesce(agrees,false) AS agrees,digest,
       coalesce(bool_and(qualified) OVER w AND min(day) OVER w=day-2
          AND count(*) OVER w=3,false) AS timer_window
FROM checked
WINDOW w AS (PARTITION BY warehouse ORDER BY day ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)
ORDER BY warehouse,day
