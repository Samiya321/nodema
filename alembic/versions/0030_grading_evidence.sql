ALTER TABLE node_grades ADD COLUMN evidence jsonb;
ALTER TABLE node_current_status ADD COLUMN success_http_ms integer, ADD COLUMN success_http_at timestamptz;
CREATE INDEX idx_probe_endpoint_page ON entry_probe_results(target,measured_at DESC,id DESC);
CREATE INDEX idx_probe_reference_page ON entry_probe_results(prefix,measured_at DESC,id DESC) WHERE purpose='QUALITY';

CREATE FUNCTION nodema_observation_evidence(nid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object(
   'failures',(SELECT consecutive_failures FROM node_current_status WHERE node_id=nid),
   'last_actual_at',(SELECT r.checked_at FROM test_results r
     JOIN scan_items i ON (i.scan_run_id,i.node_id,i.attempts)=(r.scan_run_id,r.node_id,r.attempt_no)
     JOIN scan_runs s ON s.id=r.scan_run_id
     WHERE r.node_id=nid AND i.status='DONE' AND r.status IN ('UP','DEGRADED','DOWN')
       AND (s.status='COMPLETED' OR r.status IN ('UP','DEGRADED'))
       AND r.checked_at<=(SELECT last_checked_at FROM node_current_status WHERE node_id=nid)
     ORDER BY r.checked_at DESC,r.id DESC LIMIT 1),
   'previous_success_http',(SELECT jsonb_build_object('at',r.checked_at,'ms',r.http_duration_ms)
     FROM node_current_status c JOIN test_results r ON r.node_id=c.node_id AND r.checked_at=c.last_success_at
     WHERE c.node_id=nid AND c.success_http_at IS NULL AND r.status IN ('UP','DEGRADED')
       AND r.http_duration_ms IS NOT NULL ORDER BY r.id DESC LIMIT 1),
   'last_source_seen',(SELECT max(last_seen_at) FROM node_sources WHERE node_id=nid),
   'last_present_seen',(SELECT max(ns.last_seen_at) FROM node_sources ns JOIN sources s ON s.id=ns.source_id
     WHERE ns.node_id=nid AND ns.is_present AND s.deleted_at IS NULL))
$$;

CREATE FUNCTION nodema_fixed_exit_udp_history(nid uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 WITH bounds AS (SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today)
 SELECT count(DISTINCT r.exit_ip)=1 AND
   count(DISTINCT s.scan_date) FILTER (WHERE r.exit_ip IS NOT NULL)>=5 AND
   count(DISTINCT s.scan_date) FILTER (WHERE r.udp_status='SUCCESS')>=5
 FROM test_results r JOIN scan_items i ON (i.scan_run_id,i.node_id,i.attempts)=(r.scan_run_id,r.node_id,r.attempt_no)
 JOIN scan_runs s ON s.id=r.scan_run_id CROSS JOIN bounds
 WHERE r.node_id=nid AND i.status='DONE' AND r.status IN ('UP','DEGRADED') AND r.checked_at<=now()
   AND s.scan_date BETWEEN today-6 AND today AND
   (s.status='COMPLETED' OR r.id=(SELECT last_result_id FROM node_current_status WHERE node_id=nid))
$$;

CREATE FUNCTION nodema_access_evidence(nid uuid,section text,before_at timestamptz,before_id bigint,page_size integer)
RETURNS jsonb LANGUAGE sql STABLE AS $$
 WITH entry AS (
   SELECT n.id,n.protocol,n.server_port,c.entry_asn,t.id AS observation_id,
     coalesce(t.entry_ips,'[]'::jsonb) candidates,
     CASE WHEN jsonb_array_length(t.entry_ips)=1 AND (t.entry_ips->>0) ~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'
       THEN t.entry_ips->>0 END AS ip
   FROM nodes n LEFT JOIN node_current_status c ON c.node_id=n.id
   LEFT JOIN test_results t ON t.id=c.last_result_id WHERE n.id=nid
 ), keyed AS (
   SELECT e.*,CASE WHEN ip IS NULL THEN NULL WHEN entry_asn=13335 THEN 'cf'
       ELSE regexp_replace(ip,'\.[0-9]+$','') END AS prefix,
     CASE WHEN ip IS NULL THEN NULL WHEN protocol='hysteria2' THEN ip ELSE ip||':'||server_port END AS target
   FROM entry e
 ), page AS MATERIALIZED (
   SELECT r.* FROM keyed k JOIN entry_probe_results r ON
     ((section='endpoint' AND r.target=k.target) OR
      (section='prefix' AND r.purpose='QUALITY' AND r.prefix=k.prefix AND r.target<>k.target))
   WHERE before_at IS NULL OR (r.measured_at,r.id)<(before_at,before_id)
   ORDER BY r.measured_at DESC,r.id DESC LIMIT page_size+1
 ), visible AS (
   SELECT * FROM page ORDER BY measured_at DESC,id DESC LIMIT page_size
 ), grades AS MATERIALIZED (
   SELECT g.* FROM node_grades g WHERE g.node_id=nid
 ), witness_ids AS (
   SELECT DISTINCT w.id::bigint id FROM grades g CROSS JOIN LATERAL
     jsonb_array_elements_text(g.evidence->'witness_ids') w(id)
 )
 SELECT jsonb_build_object(
   'prefix',k.prefix,'target',k.target,'entry_candidates',k.candidates,'observation_id',k.observation_id::text,
   'cloudflare',k.entry_asn=13335,'icmp_only',k.protocol='hysteria2','section',section,
   'grades',CASE WHEN section='endpoint' AND before_at IS NULL THEN
     coalesce((SELECT jsonb_object_agg(g.vantage,to_jsonb(g)-'node_id') FROM grades g),'{}') ELSE '{}'::jsonb END,
   'measurements',coalesce((SELECT jsonb_agg((to_jsonb(r)-'prefix')||jsonb_build_object('id',r.id::text)
     ORDER BY r.measured_at DESC,r.id DESC) FROM visible r),'[]'),
   'next_cursor',CASE WHEN (SELECT count(*) FROM page)>page_size THEN
      (SELECT jsonb_build_object('at',measured_at,'id',id::text) FROM visible ORDER BY measured_at,id LIMIT 1) END,
   'witnesses',CASE WHEN section='endpoint' AND before_at IS NULL THEN
     coalesce((SELECT jsonb_agg((to_jsonb(r)-'prefix')||jsonb_build_object('id',r.id::text)
     ORDER BY r.measured_at DESC,r.id DESC) FROM witness_ids w JOIN entry_probe_results r ON r.id=w.id),'[]')
     ELSE '[]'::jsonb END,
   'traces',CASE WHEN section='endpoint' AND before_at IS NULL THEN
     coalesce((SELECT jsonb_object_agg(x.vantage,to_jsonb(x)-'vantage')
     FROM entry_route_traces x WHERE x.prefix=k.prefix),'{}') ELSE '{}'::jsonb END)
 FROM keyed k
$$;

CREATE OR REPLACE FUNCTION nodema_node_access(nid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT nodema_access_evidence(nid,'endpoint',NULL,NULL,40)
$$;

CREATE FUNCTION nodema_export_preview_page(f jsonb,at_time timestamptz,fresh integer,
 default_template text,page_offset integer,page_size integer,previous_export uuid)
RETURNS jsonb LANGUAGE sql STABLE AS $$
 WITH chosen AS MATERIALIZED (
   SELECT item::uuid id,pos FROM jsonb_array_elements_text(nodema_node_page(
     nodema_export_candidate_filters(f,at_time,fresh),f->>'sort',0,(f->>'limit')::integer,fresh,
     coalesce((SELECT template FROM naming_rules WHERE id=1),default_template),'ordered_ids'))
     WITH ORDINALITY picked(item,pos)
 ), previous AS MATERIALIZED (
   SELECT node_id id FROM export_members WHERE export_id=previous_export
 ), visible AS (
   SELECT * FROM chosen ORDER BY pos LIMIT page_size OFFSET page_offset
 )
 SELECT jsonb_build_object('count',(SELECT count(*) FROM chosen),'at',at_time,
   'items',coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.id,'short_id',n.short_id,
     'position',v.pos,'previous',CASE WHEN previous_export IS NOT NULL THEN p.id IS NOT NULL END)
     ORDER BY v.pos) FROM visible v JOIN nodes n ON n.id=v.id LEFT JOIN previous p ON p.id=v.id),'[]'),
   'comparison',(SELECT jsonb_build_object('version',e.current_version,
     'added',(SELECT count(*) FROM chosen c WHERE NOT EXISTS (SELECT 1 FROM previous p WHERE p.id=c.id)),
     'removed',(SELECT count(*) FROM previous p WHERE NOT EXISTS (SELECT 1 FROM chosen c WHERE c.id=p.id)))
     FROM export_artifacts e WHERE e.id=previous_export))
$$;
