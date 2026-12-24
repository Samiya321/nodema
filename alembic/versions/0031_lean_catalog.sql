-- Everything that served tags, manual grouping and the retired reference score goes away.
DROP FUNCTION nodema_node_page(jsonb,text,integer,integer,integer,text,text);
DROP FUNCTION nodema_catalog(integer,text,text);
DROP VIEW nodema_catalog_base;
DROP FUNCTION nodema_grade(jsonb,jsonb,integer,text);
DROP FUNCTION nodema_set_node_classification(uuid,text,text);
DROP FUNCTION nodema_refresh_runner_summaries(uuid[]);
DROP VIEW nodema_node_scope;
DROP VIEW nodema_node_classification;
DROP TABLE quality_policies,quality_policy_revisions,node_annotations,runner_node_summaries;
ALTER TABLE nodes DROP COLUMN line_type,DROP COLUMN classification_override,
 DROP COLUMN classification_note,DROP COLUMN classification_updated_at;
ALTER TABLE node_current_status DROP COLUMN next_full_check_at;
ALTER TABLE database_samples DROP COLUMN transfer_bytes,DROP COLUMN transfer_limit_bytes,
 DROP COLUMN transfer_period_end;

-- Nodes that airport subscriptions carry or carried, computed as one set: asking per node
-- made every full list read the whole library through index lookups.
CREATE VIEW nodema_airport_nodes AS
 SELECT ns.node_id,
  bool_or(ns.is_present AND s.deleted_at IS NULL) AS current_airport,
  bool_or(ns.is_present AND nodema_source_usable(s.enabled,s.deleted_at,s.expires_at,
    s.traffic_upload,s.traffic_download,s.traffic_total)) AS usable,
  (array_agg(s.provider_id ORDER BY (ns.is_present AND s.deleted_at IS NULL) DESC,
    (s.deleted_at IS NULL) DESC,s.created_at,s.id) FILTER (WHERE s.provider_id IS NOT NULL))[1] AS provider_id
 FROM sources s JOIN node_sources ns ON ns.source_id=s.id
 WHERE nodema_source_kind(s.kind,s.detected_kind)='AIRPORT' GROUP BY ns.node_id;

CREATE VIEW nodema_node_classification AS
 SELECT n.id AS node_id,
  CASE WHEN a.node_id IS NOT NULL OR n.credential_shared THEN 'AIRPORT' ELSE 'SELF_HOSTED' END AS node_group,
  n.enabled AND (a.node_id IS NULL OR a.usable) AS eligible,a.provider_id,
  CASE WHEN a.current_airport THEN 'AIRPORT_SOURCE' WHEN a.node_id IS NOT NULL THEN 'HISTORICAL_AIRPORT'
    WHEN n.credential_shared THEN 'SHARED_CREDENTIAL' ELSE 'UNCONFIRMED' END AS classification_basis
 FROM nodes n LEFT JOIN nodema_airport_nodes a ON a.node_id=n.id;

CREATE VIEW nodema_node_scope AS
 SELECT node_id,node_group,eligible,provider_id FROM nodema_node_classification;

-- Seven failed test days since the last success, or a protocol the checker cannot run:
-- such nodes are tested on one fixed day a week instead of daily.
CREATE FUNCTION nodema_weekly_check(nid uuid) RETURNS boolean LANGUAGE sql STABLE AS $function$
 SELECT coalesce((SELECT c.status='UNSUPPORTED' OR c.status='DOWN' AND (
   SELECT count(*)>=7 FROM node_daily_stats d WHERE d.node_id=c.node_id
     AND d.failed_count>0 AND d.successful_count=0
     AND d.stat_date>coalesce((c.last_success_at AT TIME ZONE 'Asia/Shanghai')::date,'-infinity'))
   FROM node_current_status c WHERE c.node_id=nid),false)
$function$;

-- A missed weekly day is caught up on the next run.
CREATE FUNCTION nodema_check_due(nid uuid,day date) RETURNS boolean LANGUAGE sql STABLE AS $function$
 SELECT (hashtext(nid::text)&2147483647)%7=(day-date '2000-01-01')%7
  OR NOT nodema_weekly_check(nid)
  OR (SELECT (last_checked_at AT TIME ZONE 'Asia/Shanghai')::date<day-7 FROM node_current_status WHERE node_id=nid)
$function$;

CREATE FUNCTION nodema_recent_checks(nid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $function$
 WITH final AS (
  SELECT DISTINCT ON (t.scan_run_id) t.status,t.http_duration_ms
  FROM test_results t JOIN scan_runs r ON r.id=t.scan_run_id
  WHERE t.node_id=nid AND r.status='COMPLETED' AND t.checked_at>=now()-interval '7 days'
  ORDER BY t.scan_run_id,t.attempt_no DESC
 )
 SELECT jsonb_build_object('weekly_check',nodema_weekly_check(nid),
  'success_rate',avg((status IN ('UP','DEGRADED'))::integer) FILTER (WHERE status IN ('UP','DEGRADED','DOWN')),
  'http_p95_ms',percentile_cont(0.95) WITHIN GROUP (ORDER BY http_duration_ms)
    FILTER (WHERE status IN ('UP','DEGRADED'))) FROM final
$function$;

-- One row per node. The planner drops every join and subquery the caller does not read.
CREATE FUNCTION nodema_catalog(fresh integer,tpl text) RETURNS TABLE(
 id uuid,short_id text,name text,protocol text,server_host text,server_port integer,transport text,security text,
 enabled boolean,eligible boolean,archived boolean,node_group text,provider_id uuid,status text,
 first_seen_at timestamptz,last_seen_at timestamptz,source_count integer,present_source_count integer,
 entry_country text,entry_asn bigint,entry_ips jsonb,exit_ip text,exit_country text,exit_asn bigint,exit_asn_org text,
 exit_city text,exit_org text,exit_isp text,exit_region text,exit_ip_city text,exit_ip_type text,exit_ip_proxy boolean,
 asn_label text,org_label text,name_variant text,server_key text,server_node_count integer,
 age_days integer,checked_days integer,available_days integer,lifetime_availability double precision,
 last_checked_at timestamptz,last_success_at timestamptz,last_error_code text,consecutive_failures integer,
 measurement_kind text,http_duration_ms integer,current_http_ms integer,attempt_ms integer,
 success_http_ms integer,success_http_at timestamptz,
 udp_state text,udp_ms integer,udp_exit_ip text,udp_checked_at timestamptz,udp_success_at timestamptz,
 current_primary_udp boolean,endpoint_key text)
LANGUAGE sql STABLE AS $function$
 SELECT v.id,v.short_id,
  nodema_render_name(tpl,v.short_id,v.protocol,v.transport,v.security,v.entry_country,v.exit_country,
    v.asn_label,v.org_label,v.seq,v.variant,v.exit_ip_type),
  v.protocol,v.server_host,v.server_port,v.transport,v.security,v.enabled,v.eligible,v.archived,v.node_group,
  v.provider_id,v.status,v.first_seen_at,v.last_seen_at,
  (SELECT count(*)::integer FROM node_sources ns WHERE ns.node_id=v.id),
  (SELECT count(*)::integer FROM node_sources ns JOIN sources s ON s.id=ns.source_id
    WHERE ns.node_id=v.id AND ns.is_present AND s.deleted_at IS NULL),
  v.entry_country,v.entry_asn,v.entry_ips,v.exit_ip,v.exit_country,v.exit_asn,v.exit_asn_org,v.exit_city,
  v.exit_org,v.exit_isp,v.exit_region,v.exit_ip_city,v.exit_ip_type,v.exit_ip_proxy,
  v.asn_label,v.org_label,v.variant,v.server_key,
  (SELECT count(*)::integer FROM node_names x WHERE x.server_key=v.server_key),
  v.age_days,v.checked_days,v.available_days,
  CASE WHEN v.checked_days>0 THEN v.available_days::double precision/v.checked_days END,
  v.last_checked_at,v.last_success_at,v.last_error_code,v.consecutive_failures,v.measurement_kind,
  v.http_duration_ms,v.current_http_ms,v.attempt_ms,v.success_http_ms,v.success_http_at,
  -- UDP (Wi-Fi Calling) only describes a node that works now.
  CASE WHEN v.status IN ('UP','DEGRADED') THEN v.udp_status END,v.udp_duration_ms,v.udp_exit_ip,
  v.udp_checked_at,v.udp_success_at,v.current_primary_udp,
  CASE WHEN jsonb_array_length(v.entry_ips)=1
    THEN jsonb_build_array(v.entry_ips->>0,v.server_port,v.protocol='hysteria2')::text ELSE v.id::text END
 FROM (
  SELECT n.id,n.short_id,n.protocol,n.server_host,n.server_port,n.transport,n.security,n.enabled,
   n.enabled AND (a.node_id IS NULL OR a.usable) AS eligible,
   -- One account reused on many servers and never tested: kept, but out of the default lists.
   n.credential_shared AND c.node_id IS NULL AS archived,
   CASE WHEN a.node_id IS NOT NULL OR n.credential_shared THEN 'AIRPORT' ELSE 'SELF_HOSTED' END AS node_group,
   a.provider_id,
   -- Weekly-tested failures stay DOWN until their next test instead of turning stale.
   CASE WHEN c.status IS NULL THEN 'UNKNOWN'
    WHEN c.last_checked_at<now()-make_interval(hours=>
      CASE WHEN c.status IN ('DOWN','UNSUPPORTED') THEN greatest(fresh,216) ELSE fresh END) THEN 'STALE'
    ELSE c.status END AS status,
   n.first_seen_at,n.last_seen_at,n.checked_days,n.available_days,
   greatest(1,(now() AT TIME ZONE 'Asia/Shanghai')::date-(n.first_seen_at AT TIME ZONE 'Asia/Shanghai')::date+1) AS age_days,
   nodema_display_entry(c.entry_country,c.last_exit_country,coalesce(t.entry_ips,'[]'),c.last_exit_ip) AS entry_country,
   c.entry_asn,coalesce(t.entry_ips,'[]'::jsonb) AS entry_ips,c.last_exit_ip AS exit_ip,c.last_exit_country AS exit_country,
   c.last_exit_asn AS exit_asn,c.last_exit_asn_org AS exit_asn_org,t.exit_city,
   ip.org AS exit_org,ip.isp AS exit_isp,ip.region AS exit_region,ip.city AS exit_ip_city,
   nodema_ip_type(ip.is_mobile,ip.is_hosting) AS exit_ip_type,ip.is_proxy AS exit_ip_proxy,
   nn.asn_label,nn.org_label,nn.variant,nn.seq,nn.server_key,
   c.last_checked_at,c.last_success_at,c.last_error_code,c.consecutive_failures,t.measurement_kind,
   c.last_http_duration_ms AS http_duration_ms,t.http_duration_ms AS current_http_ms,t.check_duration_ms AS attempt_ms,
   c.success_http_ms,c.success_http_at,c.udp_status,c.udp_duration_ms,c.udp_exit_ip,c.udp_checked_at,c.udp_success_at,
   t.status='UP' AND t.exit_ip IS NOT NULL AND t.echo_source IS NOT NULL AND t.echo_source<>'fallback'
     AND t.udp_status='SUCCESS' AS current_primary_udp
  FROM nodes n
  LEFT JOIN nodema_airport_nodes a ON a.node_id=n.id
  LEFT JOIN node_current_status c ON c.node_id=n.id
  LEFT JOIN test_results t ON t.id=c.last_result_id
  LEFT JOIN node_names nn ON nn.node_id=n.id
  LEFT JOIN ip_info ip ON ip.ip=c.last_exit_ip AND ip.status='SUCCESS'
 ) v
$function$;

-- Filters, order and projections shared by the node list, node details and subscriptions.
CREATE FUNCTION nodema_node_page(f jsonb,ordering text,off integer,lim integer,fresh integer,tpl text,
 projection text DEFAULT 'full') RETURNS jsonb LANGUAGE plpgsql STABLE AS $function$
DECLARE
 vantage text := coalesce(f->>'vantage',(SELECT policy->>'default_vantage' FROM grading_policy WHERE id=1),'CN');
 wh text := 'true'; pick text := 'true'; ord text := ''; rank_sql text := '';
 key text; val jsonb; raw text; item text; parts text[]; expression text;
 rows_sql text; base text; valid boolean; dto text; total bigint; items jsonb; facets jsonb;
 bucket text := $q$coalesce(v.quality_grade,CASE WHEN v.status IN ('UP','DEGRADED') THEN 'NONE' ELSE 'OFF' END)$q$;
 per_server boolean := f->'best_per_server' IS NOT DISTINCT FROM 'true'::jsonb;
 per_endpoint boolean := f->'one_per_endpoint' IS NOT DISTINCT FROM 'true'::jsonb;
 per_country integer;
 compact_fields text[] := ARRAY['id','short_id','name','status','protocol','enabled','node_group','entry_country',
  'exit_country','exit_asn','exit_asn_org','asn_label','org_label','exit_ip','exit_org','exit_region','server_node_count',
  'present_source_count','checked_days','available_days','lifetime_availability','last_checked_at','exit_ip_type',
  'exit_ip_proxy','quality_grade','quality_score','peak_rtt_ms','peak_loss','avail_7d','checked_7d','server_best_grade',
  'unreachable','icmp_only','udp','udp_ms','access_band','identity_flags','exit_observed_at','access_evidence',
  'limiting_vantage','endpoint_verified','classification_basis','failed_vantages','stability_band','current_http_ms',
  'attempt_ms','success_http_ms','success_http_at','retained_http_ms','archived'];
BEGIN
 IF jsonb_typeof(f)<>'object' OR off<0 OR lim<1 OR lim>100000 OR fresh<1
   OR vantage NOT IN ('CN-CT','CN-CU','CN-CM','CN','HK','SG','GB')
   OR projection NOT IN ('full','identity','report','validate','compact','dashboard','ids','ordered_ids')
 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;

 FOR key,val IN SELECT * FROM jsonb_each(f) LOOP
  raw := f->>key;
  IF raw IS NULL THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
  -- Shape first, so every condition below can cast without looking again.
  valid := CASE
   WHEN key IN ('id','provider_id','source_id') THEN raw ~ '^[0-9a-fA-F-]{36}$'
   WHEN key IN ('status','protocol','entry_country','exit_country','transport','security','server_host','exit_ip',
     'exit_city','node_group','asn_label','exit_ip_type','vantage') THEN jsonb_typeof(val)='string' AND length(raw)<=500
   WHEN key='q' THEN jsonb_typeof(val)='string' AND length(raw)<=200
   WHEN key='entry_ip' THEN jsonb_typeof(val)='string' AND length(raw)<=64
   WHEN key='server_port' THEN raw ~ '^[0-9]{1,5}$' AND raw::integer BETWEEN 1 AND 65535
   WHEN key IN ('entry_asn','exit_asn','asn','route_asn') THEN raw ~ '^[0-9]{1,10}$' AND raw::bigint<=4294967295
   WHEN key IN ('eligible','enabled','archived','exit_ip_proxy','cross_border','unreachable','endpoint_verified',
     'stable_exit','fixed_exit_udp','one_per_endpoint','best_per_server','udp') THEN jsonb_typeof(val)='boolean'
   WHEN key='quality_grade' THEN raw IN ('S','A','B','C','D','PENDING')
   WHEN key='min_quality_grade' THEN raw IN ('S','A','B','C','D')
   WHEN key='quality_buckets' THEN jsonb_typeof(val)='array' AND jsonb_array_length(val) BETWEEN 1 AND 8
     AND val <@ '["S","A","B","C","D","PENDING","NONE","OFF"]'
   WHEN key IN ('min_lifetime_availability','max_peak_loss','min_avail_7d') THEN
     raw ~ '^[0-9]+([.][0-9]+)?$' AND length(raw)<=15 AND raw::numeric<=1
   WHEN key='max_per_country' THEN raw ~ '^[0-9]{1,3}$' AND raw::integer BETWEEN 1 AND 100
   WHEN key IN ('min_age_days','min_checked_days','min_available_days') THEN raw ~ '^[0-9]{1,15}$'
   WHEN key IN ('max_http_ms','max_current_http_ms','max_peak_rtt_ms') THEN
     raw ~ '^[0-9]+([.][0-9]+)?$' AND length(raw)<=15
   WHEN key IN ('last_checked_after','last_success_after') THEN jsonb_typeof(val)='string'
     AND raw ~ 'T.*(Z|[+-][0-9]{2}:[0-9]{2})$' AND length(raw)<=64 AND raw::timestamptz IS NOT NULL
   ELSE false END;
  IF valid IS NOT TRUE THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;

  expression := CASE
   WHEN key='id' THEN format('v.id=%L::uuid',raw)
   WHEN key='provider_id' THEN format('v.provider_id=%L::uuid',raw)
   WHEN key='source_id' THEN
     format('EXISTS (SELECT 1 FROM node_sources ns WHERE ns.node_id=v.id AND ns.source_id=%L::uuid)',raw)
   WHEN key='status' AND raw IN ('AVAILABLE','UP','DEGRADED') THEN 'v.last_checked_at>=now()-make_interval(hours=>$1)'
     || CASE raw WHEN 'AVAILABLE' THEN $q$ AND v.status IN ('UP','DEGRADED')$q$ ELSE format(' AND v.status=%L',raw) END
   WHEN key='q' THEN format($q$position(%L in lower(v.short_id||' '||v.name||' '||v.server_host))>0$q$,lower(raw))
   WHEN key='entry_ip' THEN format('v.entry_ips ? %L',raw)
   WHEN key='asn' THEN format('%s IN (v.entry_asn,v.exit_asn)',raw)
   WHEN key='route_asn' THEN format('%s=ANY(v.route_asns)',raw)
   WHEN key IN ('server_port','entry_asn','exit_asn') THEN format('v.%I=%s',key,raw)
   WHEN key='cross_border' THEN
     format('coalesce(v.entry_country<>v.exit_country,false)=%s',raw)
   WHEN key='udp' THEN format($q$(v.udp_state IS NOT DISTINCT FROM 'SUCCESS')=%s$q$,raw)
   WHEN key IN ('unreachable','endpoint_verified') THEN format('coalesce(v.%I,false)=%s',key,raw)
   WHEN key='stable_exit' THEN format('nodema_stable_exit(v.id)=%s',raw)
   WHEN key='fixed_exit_udp' THEN format($q$(v.status='UP' AND coalesce(v.current_primary_udp,false)
     AND nodema_fixed_exit_udp_history(v.id))=%s$q$,raw)
   WHEN key='min_quality_grade' THEN
     format('nodema_grade_rank(v.quality_grade)<=%s',nodema_grade_rank(raw))
   WHEN key='quality_buckets' THEN format('%s=ANY(%L::text[])',bucket,ARRAY(SELECT jsonb_array_elements_text(val)))
   WHEN key='max_current_http_ms' THEN format('v.current_http_ms<=%s',raw)
   WHEN key='max_http_ms' THEN format('v.http_duration_ms<=%s',raw)
   WHEN key='min_avail_7d' THEN format('v.avail_7d_ratio>=%s',raw)
   WHEN key IN ('vantage','one_per_endpoint','best_per_server','max_per_country') THEN 'true'
   WHEN key LIKE 'max\_%' THEN format('v.%I<=%s',substr(key,5),raw)
   WHEN key LIKE 'min\_%' THEN format('v.%I>=%s',substr(key,5),raw)
   WHEN key IN ('last_checked_after','last_success_after') THEN
     format('v.%I>=%L::timestamptz',replace(key,'_after','_at'),raw)
   ELSE format('v.%I=%L',key,raw) END;
  -- The dashboard counts every grade, then shows only the picked ones; choosing one node
  -- per server or endpoint, or a few per country, has to happen among the picked grades instead.
  IF key='quality_buckets' AND projection='dashboard' AND NOT per_endpoint AND NOT f ? 'max_per_country'
    AND NOT (f ? 'fixed_exit_udp' AND per_server) THEN pick := format('bucket=ANY(%L::text[])',ARRAY(SELECT jsonb_array_elements_text(val)));
  ELSE wh := wh || ' AND ' || expression; END IF;
 END LOOP;

 IF coalesce(ordering,'')='' THEN ordering := 'short_id:asc'; END IF;
 IF cardinality(string_to_array(ordering,','))>3 THEN RAISE EXCEPTION 'INVALID_NODE_SORT'; END IF;
 FOREACH item IN ARRAY string_to_array(lower(ordering),',') LOOP
  parts := string_to_array(item,':'); key := parts[1];
  IF cardinality(parts)<>2 OR parts[2] NOT IN ('asc','desc') THEN RAISE EXCEPTION 'INVALID_NODE_SORT'; END IF;
  IF key='quality_grade' THEN
   -- Grade then score: "quality_grade:asc" lists S first, best scored first inside a grade.
   ord := ord || format('nodema_grade_rank(v.quality_grade) %s NULLS LAST,v.endpoint_verified DESC NULLS LAST,'
     'v.quality_score %s NULLS LAST,',parts[2],CASE parts[2] WHEN 'asc' THEN 'desc' ELSE 'asc' END);
   CONTINUE;
  END IF;
  expression := CASE
   WHEN key IN ('short_id','name','protocol','entry_country','exit_country','transport','security','server_host','exit_ip',
     'status','node_group','asn_label','current_http_ms','http_duration_ms','entry_asn','exit_asn','server_port',
     'consecutive_failures','source_count','present_source_count','age_days','checked_days','available_days',
     'lifetime_availability','quality_score','peak_rtt_ms','peak_loss','checked_7d','udp_ms','last_checked_at',
     'last_success_at','first_seen_at','last_seen_at') THEN format('v.%I',key)
   WHEN key='avail_7d' THEN 'v.avail_7d_ratio'
   WHEN key='udp_state' THEN $q$array_position(ARRAY['SUCCESS','FAILED','NOT_SUPPORTED'],v.udp_state)$q$
   WHEN key='operator_label' THEN $q$coalesce(v.org_label||'|','')||coalesce(v.asn_label,'')$q$ END;
  IF expression IS NULL THEN RAISE EXCEPTION 'INVALID_NODE_SORT'; END IF;
  ord := ord || format('%s %s NULLS LAST,',expression,parts[2]);
 END LOOP;
 ord := ord || 'v.id';
 IF projection='validate' THEN RETURN jsonb_build_object('items','[]'::jsonb,'total',0); END IF;

 IF per_server AND NOT (f ? 'fixed_exit_udp') AND NOT per_endpoint THEN
  wh := wh || ' AND v.server_rank=1';
  rank_sql := ',row_number() OVER (PARTITION BY coalesce(c.server_key,c.id::text)'
   || CASE WHEN f ? 'endpoint_verified' THEN ',coalesce(g.endpoint_verified,false)' ELSE '' END
   || CASE WHEN f ? 'stable_exit' THEN ',nodema_stable_exit(c.id)' ELSE '' END
   || ' ORDER BY nodema_grade_rank(nodema_effective_grade(c.status,g.grade)) NULLS LAST,'
      'g.endpoint_verified DESC NULLS LAST,g.score DESC NULLS LAST,c.id) AS server_rank';
 END IF;
 rows_sql := $q$SELECT c.*,nodema_effective_grade(c.status,g.grade) AS quality_grade,g.score AS quality_score,
   g.peak_rtt_ms,g.idle_rtt_ms,g.loss AS peak_loss,g.jitter_ms,g.samples AS access_samples,g.probes AS access_probes,
   g.avail_7d,g.checked_7d,CASE WHEN g.checked_7d>0 THEN g.avail_7d::double precision/g.checked_7d END AS avail_7d_ratio,
   g.unreachable,g.route_asns,g.route_measured_at,g.server_best_grade,g.access_band,g.stability_band,g.access_evidence,
   g.limiting_vantage,g.endpoint_verified,g.evidence->'failed_vantages' AS failed_vantages,g.reasons AS grade_reasons,
   g.last_measured_at AS access_measured_at,g.computed_at AS grade_computed_at$q$;
 base := ' FROM (' || rows_sql || rank_sql || $q$ FROM nodema_catalog($1,$2) c
   LEFT JOIN node_grades g ON g.node_id=c.id AND g.vantage=$3) v WHERE $q$ || wh;
 IF per_server AND (f ? 'fixed_exit_udp' OR per_endpoint) THEN
  base := ' FROM (SELECT DISTINCT ON (coalesce(v.server_key,v.id::text)) v.*' || base
   || ' ORDER BY coalesce(v.server_key,v.id::text),' || ord || ') v';
 END IF;
 IF per_endpoint THEN
  base := ' FROM (SELECT DISTINCT ON (v.endpoint_key) v.*' || base || ' ORDER BY v.endpoint_key,' || ord || ') v';
 END IF;

 per_country := (f->>'max_per_country')::integer;
 IF per_country IS NOT NULL THEN
  base := ' FROM (SELECT v.*,row_number() OVER (PARTITION BY v.exit_country ORDER BY ' || ord || ') AS country_rank'
   || base || ') v WHERE v.country_rank<=' || per_country;
 END IF;

 IF projection='ordered_ids' THEN
  EXECUTE 'SELECT coalesce(jsonb_agg(id),''[]'') FROM (SELECT v.id' || base || ' ORDER BY ' || ord
   || ' LIMIT $4 OFFSET $5) picked' INTO items USING fresh,tpl,vantage,lim,off;
  RETURN items;
 END IF;
 IF projection='ids' THEN
  EXECUTE 'WITH matched AS MATERIALIZED (SELECT v.id' || base || ') SELECT (SELECT count(*) FROM matched),
    (SELECT coalesce(jsonb_agg(jsonb_build_array(id)),''[]'') FROM (SELECT id FROM matched ORDER BY id LIMIT $4 OFFSET $5) p)'
   INTO total,items USING fresh,tpl,vantage,lim,off;
  RETURN jsonb_build_object('items',items,'total',total,'vantage',vantage,'fields',jsonb_build_array('id'));
 END IF;

 dto := CASE projection
  WHEN 'identity' THEN $q$jsonb_build_object('id',v.id,'short_id',v.short_id,'name',v.name,'last_success_at',v.last_success_at)$q$
  WHEN 'report' THEN $q$jsonb_build_object('id',v.id,'short_id',v.short_id,'name',v.name,'protocol',v.protocol,
    'server_host',v.server_host,'server_port',v.server_port,'transport',v.transport,'security',v.security,'status',v.status,
    'node_group',v.node_group,'entry_country',v.entry_country,'entry_asn',v.entry_asn,'exit_ip',v.exit_ip,
    'exit_country',v.exit_country,'exit_asn',v.exit_asn,'asn_label',v.asn_label,'http_duration_ms',v.http_duration_ms,
    'vantage',$3,'quality_grade',v.quality_grade,'peak_rtt_ms',v.peak_rtt_ms,'peak_loss',v.peak_loss,
    'avail_7d',v.avail_7d,'checked_7d',v.checked_7d,'udp',v.udp_state,'last_checked_at',v.last_checked_at,
    'last_success_at',v.last_success_at,'first_seen_at',v.first_seen_at,'age_days',v.age_days,
    'checked_days',v.checked_days,'available_days',v.available_days,'lifetime_availability',v.lifetime_availability)$q$
  WHEN 'full' THEN $q$(to_jsonb(v)-'endpoint_key'-'current_primary_udp') || jsonb_build_object('vantage',$3,
    'identity_flags',ni.flags,'exit_observed_at',ni.exit_observed_at,'identity',to_jsonb(ni)-'node_id'-'flags',
    'classification_basis',(SELECT classification_basis FROM nodema_node_classification WHERE node_id=v.id))$q$
  ELSE $q$jsonb_build_array(v.id,v.short_id,v.name,v.status,v.protocol,v.enabled,v.node_group,v.entry_country,
    v.exit_country,v.exit_asn,v.exit_asn_org,v.asn_label,v.org_label,v.exit_ip,v.exit_org,v.exit_region,v.server_node_count,
    v.present_source_count,v.checked_days,v.available_days,v.lifetime_availability,v.last_checked_at,v.exit_ip_type,
    v.exit_ip_proxy,v.quality_grade,v.quality_score,v.peak_rtt_ms,v.peak_loss,v.avail_7d,v.checked_7d,v.server_best_grade,
    v.unreachable,v.protocol='hysteria2',v.udp_state,v.udp_ms,v.access_band,ni.flags,ni.exit_observed_at,v.access_evidence,
    v.limiting_vantage,v.endpoint_verified,
    (SELECT classification_basis FROM nodema_node_classification WHERE node_id=v.id),v.failed_vantages,v.stability_band,
    v.current_http_ms,v.attempt_ms,v.success_http_ms,v.success_http_at,v.http_duration_ms,v.archived)$q$ END;
 -- Match and order ids first; only the visible page pays for names, counts and full rows.
 EXECUTE 'WITH matched AS MATERIALIZED (SELECT v.id,row_number() OVER (ORDER BY ' || ord || ') AS pos'
  || CASE WHEN projection='dashboard'
     THEN ',v.status,v.enabled,v.exit_country,v.exit_ip_type,v.udp_state,' || bucket || ' AS bucket' ELSE '' END
  || base || '), chosen AS (SELECT id,pos FROM matched WHERE ' || pick || ' ORDER BY pos LIMIT $4 OFFSET $5)
  SELECT (SELECT count(*) FROM matched WHERE ' || pick || '),'
  || CASE WHEN projection='dashboard' THEN $q$(SELECT jsonb_build_object(
    'buckets',(SELECT jsonb_object_agg(bucket,n) FROM (SELECT bucket,count(*) n FROM matched GROUP BY bucket) g),
    'countries',(SELECT jsonb_agg(exit_country ORDER BY exit_country) FROM
      (SELECT DISTINCT exit_country FROM matched WHERE exit_country IS NOT NULL) c),
    'total',count(*),'available',count(*) FILTER (WHERE status IN ('UP','DEGRADED')),
    'exportable',count(*) FILTER (WHERE status='UP' AND enabled AND $q$ || pick || $q$),
    'udp',count(*) FILTER (WHERE udp_state='SUCCESS'),
    'home',count(*) FILTER (WHERE exit_ip_type='RESIDENTIAL')) FROM matched)$q$ ELSE 'NULL::jsonb' END
  || ',(SELECT coalesce(jsonb_agg(' || dto || ' ORDER BY chosen.pos),''[]'') FROM chosen CROSS JOIN LATERAL ('
  || rows_sql || $q$ FROM nodema_catalog($1,$2) c LEFT JOIN node_grades g ON g.node_id=c.id AND g.vantage=$3
   WHERE c.id=chosen.id OFFSET 0) v LEFT JOIN nodema_identity_info ni ON ni.node_id=v.id)$q$
  INTO total,facets,items USING fresh,tpl,vantage,lim,off;
 RETURN jsonb_build_object('total',total,'items',items,'vantage',vantage)
  || CASE WHEN projection='dashboard' THEN jsonb_build_object('facets',facets) ELSE '{}' END
  || CASE WHEN projection IN ('compact','dashboard') THEN jsonb_build_object('fields',to_jsonb(compact_fields)) ELSE '{}' END;
END
$function$;

CREATE OR REPLACE FUNCTION nodema_export_member_page(target uuid,off integer,lim integer,fresh integer,tpl text,expected integer)
 RETURNS jsonb LANGUAGE sql STABLE AS $function$
 SELECT jsonb_build_object('version',e.current_version,'built_at',e.built_at,
  'total',e.node_count,'serving',nodema_export_serving(e),
  'changed',expected IS NOT NULL AND expected<>e.current_version,
  'items',CASE WHEN expected IS NULL OR expected=e.current_version THEN (
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.node_id,'short_id',n.short_id,
      'name',n.name,'status',n.status) ORDER BY m.node_id),'[]'::jsonb)
    FROM (SELECT member.node_id FROM export_members member WHERE member.export_id=e.id
      ORDER BY member.node_id LIMIT lim OFFSET off) m
    CROSS JOIN LATERAL (SELECT v.short_id,v.name,v.status FROM nodema_catalog(fresh,tpl) v
      WHERE v.id=m.node_id OFFSET 0) n
  ) ELSE '[]'::jsonb END)
 FROM export_artifacts e WHERE e.id=target
$function$;

CREATE OR REPLACE FUNCTION nodema_source_node_page(source_id uuid,fresh integer,tpl text,relation text,off integer,lim integer)
 RETURNS jsonb LANGUAGE sql STABLE AS $function$
 WITH matches AS MATERIALIZED (
  SELECT r.* FROM sources s CROSS JOIN LATERAL nodema_source_node_rows(s,fresh) r
  WHERE s.id=source_id AND (relation='history' OR (relation='present' AND r.is_present) OR relation=r.availability)
 ), chosen AS (SELECT * FROM matches ORDER BY last_seen_at DESC,node_id LIMIT lim OFFSET off)
 SELECT jsonb_build_object('total',(SELECT count(*) FROM matches),
  'items',coalesce(jsonb_agg(jsonb_build_object('id',c.node_id,'short_id',n.short_id,'name',n.name,'status',n.status,
      'enabled',n.enabled,'is_present',c.is_present,'availability',c.availability,
      'first_seen_at',c.first_seen_at,'last_seen_at',c.last_seen_at)
    ORDER BY c.last_seen_at DESC,c.node_id),'[]'::jsonb))
 FROM chosen c CROSS JOIN LATERAL (SELECT v.short_id,v.name,v.status,v.enabled FROM nodema_catalog(fresh,tpl) v
  WHERE v.id=c.node_id OFFSET 0) n
$function$;

-- Same numbering as before; the list of names is computed once instead of five times.
CREATE OR REPLACE FUNCTION nodema_assign_names() RETURNS integer LANGUAGE plpgsql AS $function$
DECLARE changed integer; n integer;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(current_schema()||':nodema-names',0));
 DROP TABLE IF EXISTS pg_temp.name_keys;
 CREATE TEMP TABLE name_keys ON COMMIT DROP AS SELECT * FROM nodema_name_keys;
 ANALYZE pg_temp.name_keys;
 DELETE FROM name_servers s WHERE NOT EXISTS (SELECT 1 FROM pg_temp.name_keys k WHERE k.server_key=s.server_key);
 WITH servers AS (
   SELECT DISTINCT ON (server_key) server_key,exit_country,org_label,asn_label,
     min(short_id) OVER (PARTITION BY server_key) AS first_short_id
   FROM pg_temp.name_keys
   ORDER BY server_key,(exit_country IS NULL),(org_label IS NULL),(asn_label IS NULL),short_id
 ), moved AS MATERIALIZED (
   SELECT v.* FROM servers v LEFT JOIN name_servers s ON s.server_key=v.server_key
   WHERE s.server_key IS NULL
     OR ROW(s.exit_country,s.org_label,s.asn_label) IS DISTINCT FROM ROW(v.exit_country,v.org_label,v.asn_label)
 ), used AS (
   SELECT coalesce(exit_country,'') AS country,coalesce(org_label,'') AS org,coalesce(asn_label,'') AS asn,max(seq) AS seq
   FROM name_servers GROUP BY 1,2,3
 )
 INSERT INTO name_servers AS target(server_key,exit_country,org_label,asn_label,seq)
 SELECT m.server_key,m.exit_country,m.org_label,m.asn_label,coalesce(u.seq,0)
   + row_number() OVER (PARTITION BY coalesce(m.exit_country,''),coalesce(m.org_label,''),coalesce(m.asn_label,'')
       ORDER BY m.first_short_id)
 FROM moved m LEFT JOIN used u ON u.country=coalesce(m.exit_country,'')
   AND u.org=coalesce(m.org_label,'') AND u.asn=coalesce(m.asn_label,'')
 ON CONFLICT (server_key) DO UPDATE SET exit_country=excluded.exit_country,org_label=excluded.org_label,
   asn_label=excluded.asn_label,seq=excluded.seq,assigned_at=now();

 DELETE FROM node_names nn WHERE NOT EXISTS (SELECT 1 FROM pg_temp.name_keys k WHERE k.node_id=nn.node_id);
 GET DIAGNOSTICS changed = ROW_COUNT;
 INSERT INTO node_names AS target(node_id,entry_country,server_key,exit_country,org_label,asn_label,seq,variant)
 SELECT x.node_id,NULL,x.server_key,x.exit_country,x.org_label,x.asn_label,x.seq,
   CASE WHEN x.members>1 THEN x.label||CASE WHEN x.repeat>1 THEN '-'||x.repeat ELSE '' END END
 FROM (SELECT k.node_id,s.server_key,s.exit_country,s.org_label,s.asn_label,s.seq,
     nodema_protocol_label(k.protocol) AS label,count(*) OVER (PARTITION BY k.server_key) AS members,
     row_number() OVER (PARTITION BY k.server_key,nodema_protocol_label(k.protocol) ORDER BY k.short_id) AS repeat
   FROM pg_temp.name_keys k JOIN name_servers s ON s.server_key=k.server_key) x
 ON CONFLICT (node_id) DO UPDATE SET entry_country=NULL,server_key=excluded.server_key,
   exit_country=excluded.exit_country,org_label=excluded.org_label,asn_label=excluded.asn_label,
   seq=excluded.seq,variant=excluded.variant,assigned_at=now()
 WHERE ROW(target.server_key,target.exit_country,target.org_label,target.asn_label,target.seq,target.variant,target.entry_country)
   IS DISTINCT FROM ROW(excluded.server_key,excluded.exit_country,excluded.org_label,excluded.asn_label,excluded.seq,excluded.variant,NULL::text);
 GET DIAGNOSTICS n = ROW_COUNT;
 DROP TABLE pg_temp.name_keys;
 RETURN changed+n;
END
$function$;
DROP FUNCTION nodema_name_targets();

-- Change tracking once per statement: a daily publication touches tens of thousands of rows.
-- Old and new rows are compared as sets. The planner takes a transition table for one row,
-- so joining the two would compare every row with every other one.
DROP TRIGGER node_daily_lifetime ON node_daily_stats;
DROP TRIGGER nodema_exports_changed ON nodes;
DROP TRIGGER nodema_exports_changed ON node_sources;

CREATE OR REPLACE FUNCTION nodema_track_lifetime() RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
 IF TG_OP='INSERT' THEN
  UPDATE nodes n SET checked_days=n.checked_days+d.checked,available_days=n.available_days+d.available
  FROM (SELECT node_id,count(*) FILTER (WHERE successful_count+failed_count>0)::integer AS checked,
     count(*) FILTER (WHERE successful_count>0)::integer AS available FROM new_rows GROUP BY node_id) d
  WHERE n.id=d.node_id AND d.checked>0;
 ELSE
  UPDATE nodes n SET checked_days=n.checked_days+d.checked,available_days=n.available_days+d.available
  FROM (SELECT node_id,sum(direction*(successful_count+failed_count>0)::integer)::integer AS checked,
     sum(direction*(successful_count>0)::integer)::integer AS available
    FROM (SELECT node_id,successful_count,failed_count,1 AS direction FROM new_rows UNION ALL
      SELECT node_id,successful_count,failed_count,-1 FROM old_rows) x GROUP BY node_id) d
  WHERE n.id=d.node_id AND (d.checked<>0 OR d.available<>0);
 END IF;
 RETURN NULL;
END
$function$;
CREATE TRIGGER node_daily_lifetime_insert AFTER INSERT ON node_daily_stats
 REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_track_lifetime();
CREATE TRIGGER node_daily_lifetime_update AFTER UPDATE ON node_daily_stats
 REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_track_lifetime();

CREATE FUNCTION nodema_nodes_changed() RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE ids uuid[]; touched boolean;
BEGIN
 IF TG_OP='INSERT' THEN SELECT EXISTS (SELECT 1 FROM new_rows) INTO touched;
 ELSIF TG_OP='DELETE' THEN SELECT array_agg(id) INTO ids FROM old_rows;
 ELSE
  SELECT EXISTS (
   SELECT id,enabled,checked_days,available_days,credential_shared,transport,security FROM new_rows EXCEPT
   SELECT id,enabled,checked_days,available_days,credential_shared,transport,security FROM old_rows) INTO touched;
  -- A published file must stop serving a node that was turned off or now connects elsewhere;
  -- other changes only make the next rebuild worthwhile.
  SELECT array_agg(id) INTO ids FROM (
   (SELECT id FROM new_rows WHERE NOT enabled EXCEPT SELECT id FROM old_rows WHERE NOT enabled) UNION
   SELECT id FROM (SELECT id,md5(config_data),server_host,server_port,protocol FROM new_rows EXCEPT
     SELECT id,md5(config_data),server_host,server_port,protocol FROM old_rows) moved) x;
 END IF;
 IF touched OR ids IS NOT NULL THEN PERFORM nodema_bump_catalog(); END IF;
 IF ids IS NOT NULL THEN PERFORM nodema_invalidate_exports(ids); END IF;
 RETURN NULL;
END
$function$;
CREATE TRIGGER nodema_exports_insert AFTER INSERT ON nodes
 REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_nodes_changed();
CREATE TRIGGER nodema_exports_delete AFTER DELETE ON nodes
 REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_nodes_changed();
CREATE TRIGGER nodema_exports_update AFTER UPDATE ON nodes
 REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_nodes_changed();

CREATE FUNCTION nodema_node_sources_changed() RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE ids uuid[]; touched boolean;
BEGIN
 IF TG_OP='INSERT' THEN SELECT EXISTS (SELECT 1 FROM new_rows) INTO touched;
 ELSIF TG_OP='DELETE' THEN SELECT array_agg(DISTINCT node_id) INTO ids FROM old_rows;
 ELSE
  SELECT EXISTS (SELECT node_id,source_id FROM new_rows WHERE is_present EXCEPT
   SELECT node_id,source_id FROM old_rows WHERE is_present) INTO touched;
  SELECT array_agg(DISTINCT gone.node_id) FILTER (WHERE nodema_source_kind(s.kind,s.detected_kind)='AIRPORT'),
   touched OR count(*)>0 INTO ids,touched
  FROM (SELECT node_id,source_id FROM old_rows WHERE is_present EXCEPT
   SELECT node_id,source_id FROM new_rows WHERE is_present) gone JOIN sources s ON s.id=gone.source_id;
  -- Only leaving an airport subscription can end a node; self-hosted nodes outlive their sources.
  IF ids IS NOT NULL THEN
   SELECT array_agg(node_id) INTO ids FROM nodema_node_scope WHERE node_id=ANY(ids) AND NOT eligible;
  END IF;
 END IF;
 IF touched OR ids IS NOT NULL THEN PERFORM nodema_bump_catalog(); END IF;
 IF ids IS NOT NULL THEN PERFORM nodema_invalidate_exports(ids); END IF;
 RETURN NULL;
END
$function$;
CREATE TRIGGER nodema_exports_insert AFTER INSERT ON node_sources
 REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_node_sources_changed();
CREATE TRIGGER nodema_exports_delete AFTER DELETE ON node_sources
 REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_node_sources_changed();
CREATE TRIGGER nodema_exports_update AFTER UPDATE ON node_sources
 REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_node_sources_changed();

-- What is left for the shared trigger: sources (few rows), names and the naming template.
-- An old display name is harmless, so renaming only asks for a rebuild.
CREATE OR REPLACE FUNCTION nodema_export_catalog_changed() RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE ids uuid[]; unsafe boolean;
BEGIN
 -- The catalog lock is always acquired before profile locks (also by publishers).
 PERFORM nodema_bump_catalog();
 IF TG_TABLE_NAME='sources' THEN
  unsafe := TG_OP='DELETE';
  -- Self-hosted nodes outlive paused/deleted sources; only airport state or a
  -- kind change can remove nodes from subscriptions.
  IF TG_OP='UPDATE' THEN unsafe :=
   (((OLD.enabled AND NOT NEW.enabled) OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL))
     AND 'AIRPORT' IN (nodema_source_kind(OLD.kind,OLD.detected_kind),nodema_source_kind(NEW.kind,NEW.detected_kind)))
   OR nodema_source_kind(OLD.kind,OLD.detected_kind) IS DISTINCT FROM nodema_source_kind(NEW.kind,NEW.detected_kind);
  END IF;
  IF unsafe THEN
   SELECT array_agg(node_id) INTO ids FROM node_sources WHERE source_id=OLD.id AND is_present;
   IF ids IS NOT NULL THEN PERFORM nodema_invalidate_exports(ids); END IF;
  END IF;
 END IF;
 RETURN NULL;
END
$function$;

-- New results only make a rebuild worthwhile. The published file keeps serving until its
-- replacement is ready, so clients never see an outage after the daily check.
CREATE OR REPLACE FUNCTION nodema_export_publication_changed() RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
 IF EXISTS (SELECT 1 FROM changed_rows) THEN PERFORM nodema_bump_catalog(); END IF;
 RETURN NULL;
END
$function$;

CREATE OR REPLACE FUNCTION nodema_validate_export(fmt text, f jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE ordering text; lim integer; k text;
BEGIN
 IF fmt IS NULL OR fmt NOT IN ('mihomo','singbox','uri','surge','json','csv') THEN RAISE EXCEPTION 'INVALID_EXPORT_FORMAT'; END IF;
 IF jsonb_typeof(f)<>'object' OR (f ? 'status' AND f->>'status'<>'UP') OR
 (f ? 'eligible' AND f->'eligible'<>'true'::jsonb) THEN RAISE EXCEPTION 'INVALID_EXPORT_FILTER'; END IF;
 IF f ? 'sort' AND jsonb_typeof(f->'sort')<>'string' THEN RAISE EXCEPTION 'INVALID_EXPORT_FILTER'; END IF;
 IF f ? 'limit' AND (jsonb_typeof(f->'limit')<>'number' OR (f->>'limit')!~'^[0-9]+$') THEN RAISE EXCEPTION 'INVALID_EXPORT_FILTER'; END IF;
 ordering := coalesce(f->>'sort','short_id:asc'); lim := coalesce((f->>'limit')::integer,100000);
 FOREACH k IN ARRAY ARRAY['last_checked_after','last_success_after'] LOOP
   IF f ? k THEN PERFORM (f->>k)::timestamptz; END IF;
 END LOOP;
 FOREACH k IN ARRAY ARRAY['id','source_id'] LOOP
   IF f ? k THEN PERFORM (f->>k)::uuid; END IF;
 END LOOP;
 PERFORM nodema_node_page(f-'sort'-'limit',ordering,0,lim,36,'{SHORT_ID}','validate');
 RETURN f||jsonb_build_object('sort',ordering,'limit',lim);
EXCEPTION WHEN OTHERS THEN
 IF SQLERRM='INVALID_EXPORT_FORMAT' THEN RAISE EXCEPTION 'INVALID_EXPORT_FORMAT'; END IF;
 RAISE EXCEPTION 'INVALID_EXPORT_FILTER';
END;
$function$;
