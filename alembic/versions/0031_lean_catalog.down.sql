-- Restores the 0030 definitions; retired tables come back empty.
DROP TRIGGER nodema_exports_insert ON nodes;
DROP TRIGGER nodema_exports_update ON nodes;
DROP TRIGGER nodema_exports_delete ON nodes;
DROP TRIGGER nodema_exports_insert ON node_sources;
DROP TRIGGER nodema_exports_update ON node_sources;
DROP TRIGGER nodema_exports_delete ON node_sources;
DROP TRIGGER node_daily_lifetime_insert ON node_daily_stats;
DROP TRIGGER node_daily_lifetime_update ON node_daily_stats;
DROP FUNCTION nodema_nodes_changed();
DROP FUNCTION nodema_node_sources_changed();
DROP FUNCTION nodema_node_page(jsonb,text,integer,integer,integer,text,text);
DROP FUNCTION nodema_catalog(integer,text);
DROP FUNCTION nodema_recent_checks(uuid);
DROP FUNCTION nodema_check_due(uuid,date);
DROP FUNCTION nodema_weekly_check(uuid);
DROP VIEW nodema_node_scope;
DROP VIEW nodema_node_classification;
DROP VIEW nodema_airport_nodes;
ALTER TABLE nodes ADD COLUMN line_type text DEFAULT 'UNKNOWN' NOT NULL,ADD COLUMN classification_override text,
 ADD COLUMN classification_note text,ADD COLUMN classification_updated_at timestamptz;
ALTER TABLE nodes ADD CONSTRAINT ck_nodes_line_type CHECK ((line_type = 'UNKNOWN'::text));
ALTER TABLE nodes ADD CONSTRAINT ck_nodes_classification_override CHECK ((classification_override = ANY (ARRAY['SELF_HOSTED'::text, 'AIRPORT'::text])));
ALTER TABLE nodes ADD CONSTRAINT ck_nodes_classification_note CHECK ((char_length(classification_note) <= 160));
ALTER TABLE node_current_status ADD COLUMN next_full_check_at timestamptz;
ALTER TABLE database_samples ADD COLUMN transfer_bytes bigint,ADD COLUMN transfer_limit_bytes bigint,
 ADD COLUMN transfer_period_end timestamptz;
ALTER TABLE database_samples ADD CONSTRAINT database_samples_transfer_bytes_check CHECK ((transfer_bytes >= 0));
ALTER TABLE database_samples ADD CONSTRAINT database_samples_transfer_limit_bytes_check CHECK ((transfer_limit_bytes > 0));
CREATE TABLE node_annotations (
    node_id uuid NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    line_claim text DEFAULT 'UNKNOWN'::text NOT NULL,
    evidence_level text DEFAULT 'NONE'::text NOT NULL,
    manual_priority text DEFAULT 'NONE'::text NOT NULL,
    operators jsonb DEFAULT '["GENERAL"]'::jsonb NOT NULL,
    reference_data bytea,
    evidence_updated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ck_node_annotations_claim CHECK ((line_claim = ANY (ARRAY['UNKNOWN'::text, 'IPLC'::text, 'IEPL'::text, 'CN2'::text, 'OTHER'::text]))),
    CONSTRAINT ck_node_annotations_evidence CHECK ((evidence_level = ANY (ARRAY['NONE'::text, 'DECLARED'::text, 'DOCUMENTED'::text]))),
    CONSTRAINT ck_node_annotations_priority CHECK ((manual_priority = ANY (ARRAY['NONE'::text, 'P1'::text, 'P2'::text, 'P3'::text])))
);
CREATE TABLE runner_node_summaries (
    node_id uuid NOT NULL,
    probe_key text NOT NULL,
    sample_count integer NOT NULL,
    success_rate double precision,
    timeout_rate double precision,
    http_p50_ms double precision,
    http_p95_ms double precision,
    window_start timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE quality_policies (
    id integer NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    policy jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ck_quality_policies_singleton CHECK (((id = 1) AND (version > 0)))
);
CREATE TABLE quality_policy_revisions (
    version integer NOT NULL,
    policy jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE node_annotations
    ADD CONSTRAINT pk_node_annotations PRIMARY KEY (node_id);
ALTER TABLE quality_policies
    ADD CONSTRAINT pk_quality_policies PRIMARY KEY (id);
ALTER TABLE quality_policy_revisions
    ADD CONSTRAINT pk_quality_policy_revisions PRIMARY KEY (version);
ALTER TABLE runner_node_summaries
    ADD CONSTRAINT pk_runner_node_summaries PRIMARY KEY (node_id, probe_key);
CREATE INDEX idx_annotations_tags ON node_annotations USING gin (tags);
ALTER TABLE node_annotations
    ADD CONSTRAINT fk_node_annotations_node_id_nodes FOREIGN KEY (node_id) REFERENCES nodes(id);
ALTER TABLE runner_node_summaries
    ADD CONSTRAINT fk_runner_node_summaries_node_id_nodes FOREIGN KEY (node_id) REFERENCES nodes(id);
INSERT INTO quality_policies VALUES (1, 1, '{"min_samples": 3, "poor_success_rate": 0.8, "preferred_exit_asns": [], "preferred_protocols": [], "operator_preferences": {}, "preferred_entry_asns": [], "evidence_max_age_days": 90, "preferred_exit_countries": [], "preferred_entry_countries": []}', '2026-12-24 06:43:02.079498+00');
INSERT INTO quality_policy_revisions VALUES (1, '{"min_samples": 3, "poor_success_rate": 0.8, "preferred_exit_asns": [], "preferred_protocols": [], "operator_preferences": {}, "preferred_entry_asns": [], "evidence_max_age_days": 90, "preferred_exit_countries": [], "preferred_entry_countries": []}', '2026-12-24 06:43:02.079498+00');

CREATE VIEW nodema_node_classification AS
 SELECT n.id AS node_id,
    COALESCE(n.classification_override,
        CASE
            WHEN a.airport OR n.credential_shared THEN 'AIRPORT'::text
            ELSE 'SELF_HOSTED'::text
        END) AS node_group,
    n.enabled AND (NOT n.classification_override IS DISTINCT FROM 'SELF_HOSTED'::text OR NOT a.airport OR a.usable) AS eligible,
        CASE
            WHEN n.classification_override = 'SELF_HOSTED'::text THEN NULL::uuid
            ELSE a.provider_id
        END AS provider_id,
    n.classification_override IS NULL AND n.credential_shared AND NOT a.airport AS credential_shared,
        CASE
            WHEN n.classification_override IS NOT NULL THEN 'MANUAL'::text
            WHEN a.current_airport THEN 'AIRPORT_SOURCE'::text
            WHEN a.airport THEN 'HISTORICAL_AIRPORT'::text
            WHEN n.credential_shared THEN 'SHARED_CREDENTIAL'::text
            ELSE 'UNCONFIRMED'::text
        END AS classification_basis,
    n.classification_override,
    n.classification_note,
    n.classification_updated_at
   FROM nodes n
     CROSS JOIN LATERAL ( SELECT count(*) > 0 AS airport,
            COALESCE(bool_or(ns.is_present AND s.deleted_at IS NULL), false) AS current_airport,
            COALESCE(bool_or(ns.is_present AND nodema_source_usable(s.enabled, s.deleted_at, s.expires_at, s.traffic_upload, s.traffic_download, s.traffic_total)), false) AS usable,
            (array_agg(s.provider_id ORDER BY (ns.is_present AND s.deleted_at IS NULL) DESC, (s.deleted_at IS NULL) DESC, s.created_at, s.id) FILTER (WHERE s.provider_id IS NOT NULL))[1] AS provider_id
           FROM node_sources ns
             JOIN sources s ON s.id = ns.source_id
          WHERE ns.node_id = n.id AND nodema_source_kind(s.kind, s.detected_kind) = 'AIRPORT'::text) a;
CREATE VIEW nodema_node_scope AS
 SELECT node_id,
    node_group,
    eligible,
    provider_id,
    credential_shared
   FROM nodema_node_classification;
CREATE VIEW nodema_catalog_base AS
 SELECT n.id,
    n.short_id,
    n.protocol,
    n.server_host,
    n.server_port,
    n.transport,
    n.security,
    n.enabled,
    n.line_type,
    n.first_seen_at,
    n.last_seen_at,
    ( SELECT count(*)::integer AS count
           FROM node_sources ns
          WHERE ns.node_id = n.id) AS source_count,
    ( SELECT count(*)::integer AS count
           FROM node_sources ns
             JOIN sources s ON s.id = ns.source_id
          WHERE ns.node_id = n.id AND ns.is_present AND s.deleted_at IS NULL) AS present_source_count,
    sc.eligible,
    c.status AS raw_status,
    c.entry_country,
    c.entry_asn,
    c.last_exit_ip AS exit_ip,
    c.last_exit_country AS exit_country,
    c.last_exit_asn AS exit_asn,
    c.last_http_duration_ms AS http_duration_ms,
    c.last_checked_at,
    c.last_success_at,
    c.last_error_code,
    c.consecutive_failures,
    (to_jsonb(c.*) ->> 'next_full_check_at'::text)::timestamp with time zone AS next_full_check_at,
    c.probe_key,
    t.probe_metadata,
    t.measurement_kind,
    t.precheck_metadata,
    COALESCE(t.entry_ips, '[]'::jsonb) AS entry_ips,
    t.exit_city,
    COALESCE(a.tags, '[]'::jsonb) AS tags,
    COALESCE(a.line_claim, 'UNKNOWN'::text) AS line_claim,
    COALESCE(a.evidence_level, 'NONE'::text) AS evidence_level,
    COALESCE(a.manual_priority, 'NONE'::text) AS manual_priority,
    COALESCE(a.operators, '["GENERAL"]'::jsonb) AS operators,
    a.reference_data IS NOT NULL AS has_evidence,
    a.evidence_updated_at,
    COALESCE(m.sample_count, 0) AS sample_count,
    m.success_rate,
    m.timeout_rate,
    m.http_p50_ms,
    m.http_p95_ms,
    m.updated_at AS metrics_updated_at,
    GREATEST(1, (now() AT TIME ZONE 'Asia/Shanghai'::text)::date - (n.first_seen_at AT TIME ZONE 'Asia/Shanghai'::text)::date + 1) AS age_days,
    n.checked_days,
    n.available_days,
        CASE
            WHEN n.checked_days > 0 THEN n.available_days::double precision / n.checked_days::double precision
            ELSE NULL::double precision
        END AS lifetime_availability,
    sc.node_group,
    sc.provider_id,
    nn.asn_label,
    nn.seq AS name_seq,
    c.last_exit_asn_org AS exit_asn_org,
    nn.org_label,
    nn.variant AS name_variant,
    nn.server_key,
    ( SELECT count(*)::integer AS count
           FROM node_names x
          WHERE x.server_key = nn.server_key) AS server_node_count,
    ip.org AS exit_org,
    ip.isp AS exit_isp,
    ip.region AS exit_region,
    ip.city AS exit_ip_city,
    nodema_ip_type(ip.is_mobile, ip.is_hosting) AS exit_ip_type,
    ip.is_proxy AS exit_ip_proxy
   FROM nodes n
     JOIN nodema_node_scope sc ON sc.node_id = n.id
     LEFT JOIN node_current_status c ON c.node_id = n.id
     LEFT JOIN test_results t ON t.id = c.last_result_id
     LEFT JOIN node_annotations a ON a.node_id = n.id
     LEFT JOIN node_names nn ON nn.node_id = n.id
     LEFT JOIN ip_info ip ON ip.ip = c.last_exit_ip AND ip.status = 'SUCCESS'::text
     LEFT JOIN runner_node_summaries m ON m.node_id = n.id AND m.probe_key = c.probe_key AND m.updated_at >= (now() - '1 day'::interval);

CREATE OR REPLACE FUNCTION nodema_grade(n jsonb, p jsonb, ver integer, op text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
 grade text := 'U'; confidence text := 'UNKNOWN'; reasons jsonb := '[]';
 pref jsonb := coalesce(p->'operator_preferences'->op,'{}');
 matched boolean := false; documented boolean := false;
BEGIN
 IF coalesce((n->>'eligible')::boolean,false)=false OR n->>'status'<>'UP' THEN
   reasons := '["NOT_CURRENTLY_AVAILABLE"]';
 ELSIF coalesce((n->>'sample_count')::integer,0) < (p->>'min_samples')::integer THEN
   reasons := '["INSUFFICIENT_SAMPLES"]';
 ELSIF coalesce(n->>'probe_key','legacy')='legacy' OR n->>'probe_key' LIKE 'unlocated:%' THEN
   reasons := '["RUNNER_SCOPE_UNKNOWN"]';
 ELSIF (n->>'success_rate')::double precision < (p->>'poor_success_rate')::double precision THEN
   grade := 'P3'; confidence := 'LOW'; reasons := '["RUNNER_HISTORY_UNSTABLE"]';
 ELSIF n->>'entry_country' IS NULL OR n->>'entry_asn' IS NULL OR n->>'exit_country' IS NULL THEN
   reasons := '["MISSING_METADATA"]';
 ELSE
   documented := n->>'evidence_level'='DOCUMENTED' AND (n->>'has_evidence')::boolean
     AND (n->'operators' ? op OR n->'operators' ? 'GENERAL')
     AND (n->>'evidence_updated_at')::timestamptz >= now()-make_interval(days=>(p->>'evidence_max_age_days')::integer);
   IF coalesce(pref->'preferred_entry_countries',p->'preferred_entry_countries') ? (n->>'entry_country') THEN
     reasons := reasons || '["PREFERRED_ENTRY_COUNTRY"]'; matched := true;
   END IF;
   IF coalesce(pref->'preferred_exit_countries',p->'preferred_exit_countries') ? (n->>'exit_country') THEN
     reasons := reasons || '["PREFERRED_EXIT_COUNTRY"]'; matched := true;
   END IF;
   IF coalesce(pref->'preferred_entry_asns',p->'preferred_entry_asns') @> jsonb_build_array((n->>'entry_asn')::bigint) THEN
     reasons := reasons || '["PREFERRED_ENTRY_ASN"]'; matched := true;
   END IF;
   IF coalesce(pref->'preferred_exit_asns',p->'preferred_exit_asns') @> jsonb_build_array((n->>'exit_asn')::bigint) THEN
     reasons := reasons || '["PREFERRED_EXIT_ASN"]'; matched := true;
   END IF;
   IF coalesce(pref->'preferred_protocols',p->'preferred_protocols') ? (n->>'protocol') THEN
     reasons := reasons || '["PREFERRED_PROTOCOL"]'; matched := true;
   END IF;
   confidence := 'LOW';
   IF n->>'manual_priority' IN ('P1','P2','P3') THEN
     grade := n->>'manual_priority'; reasons := reasons || '["MANUAL_PREFERENCE"]';
   ELSIF documented THEN
     grade := 'P1'; confidence := 'MEDIUM'; reasons := reasons || '["DOCUMENTED_REFERENCE"]';
   ELSIF matched THEN grade := 'P1';
   ELSE grade := 'P2'; reasons := reasons || '["RUNNER_AVAILABLE"]';
   END IF;
   IF n->>'evidence_level'='DECLARED' THEN reasons := reasons || '["UNVERIFIED_SOURCE_CLAIM"]'; END IF;
   IF n->>'evidence_level'='DOCUMENTED' AND NOT documented THEN
     reasons := reasons || '["REFERENCE_EXPIRED_OR_NOT_APPLICABLE"]';
   END IF;
 END IF;
 RETURN jsonb_build_object('grade',grade,'confidence',confidence,
   'reasons',reasons || '["NO_MAINLAND_MEASUREMENT"]','rule_version',ver,
   'operator',op,'mainland_reachability','UNKNOWN','evaluated_at',now(),
   'evidence_age_days',CASE WHEN n->>'evidence_updated_at' IS NULL THEN NULL ELSE
     greatest(0,floor(extract(epoch FROM now()-(n->>'evidence_updated_at')::timestamptz)/86400))::integer END);
END;
$function$;

CREATE OR REPLACE FUNCTION nodema_catalog(fresh integer, tpl text, operator_name text)
 RETURNS TABLE(id uuid, short_id text, protocol text, server_host text, server_port integer, transport text, security text, enabled boolean, line_type text, first_seen_at timestamp with time zone, last_seen_at timestamp with time zone, source_count integer, present_source_count integer, eligible boolean, entry_country text, entry_asn bigint, exit_ip text, exit_country text, exit_asn bigint, http_duration_ms integer, last_checked_at timestamp with time zone, last_success_at timestamp with time zone, last_error_code text, consecutive_failures integer, next_full_check_at timestamp with time zone, probe_key text, probe_metadata jsonb, measurement_kind text, precheck_metadata jsonb, entry_ips jsonb, exit_city text, tags jsonb, line_claim text, evidence_level text, manual_priority text, operators jsonb, has_evidence boolean, evidence_updated_at timestamp with time zone, sample_count integer, success_rate double precision, timeout_rate double precision, http_p50_ms double precision, http_p95_ms double precision, metrics_updated_at timestamp with time zone, status text, name text, quality jsonb, age_days integer, checked_days integer, available_days integer, lifetime_availability double precision, node_group text, provider_id uuid, asn_label text, exit_asn_org text, org_label text, name_variant text, server_key text, server_node_count integer, exit_org text, exit_isp text, exit_region text, exit_ip_city text, exit_ip_type text, exit_ip_proxy boolean)
 LANGUAGE sql
 STABLE
AS $function$
 WITH base AS (
 SELECT b.*,CASE WHEN raw_status IS NULL THEN 'UNKNOWN'
   WHEN last_checked_at<now()-make_interval(hours=>fresh) THEN 'STALE' ELSE raw_status END AS status
 FROM nodema_catalog_base b
 ), named AS (
 SELECT b.*,nodema_render_name(tpl,short_id,protocol,transport,security,nodema_display_entry(entry_country,exit_country,entry_ips,exit_ip),exit_country,asn_label,org_label,name_seq,name_variant,exit_ip_type)
   AS name FROM base b
 ) SELECT n.id, n.short_id, n.protocol, n.server_host, n.server_port, n.transport, n.security, n.enabled, n.line_type, n.first_seen_at, n.last_seen_at, n.source_count, n.present_source_count, n.eligible, nodema_display_entry(n.entry_country,n.exit_country,n.entry_ips,n.exit_ip), n.entry_asn, n.exit_ip, n.exit_country, n.exit_asn, n.http_duration_ms, n.last_checked_at, n.last_success_at, n.last_error_code, n.consecutive_failures, n.next_full_check_at, n.probe_key, n.probe_metadata, n.measurement_kind, n.precheck_metadata, n.entry_ips, n.exit_city, n.tags, n.line_claim, n.evidence_level, n.manual_priority, n.operators, n.has_evidence, n.evidence_updated_at, n.sample_count, n.success_rate, n.timeout_rate, n.http_p50_ms, n.http_p95_ms, n.metrics_updated_at, n.status,n.name,
   nodema_grade(jsonb_build_object('eligible',n.eligible,'status',n.status,'sample_count',n.sample_count,'probe_key',n.probe_key,'success_rate',n.success_rate,'entry_country',n.entry_country,'entry_asn',n.entry_asn,'exit_country',n.exit_country,'exit_asn',n.exit_asn,'protocol',n.protocol,'has_evidence',n.has_evidence,'evidence_updated_at',n.evidence_updated_at,'evidence_level',n.evidence_level,'operators',n.operators,'manual_priority',n.manual_priority),p.policy,p.version,operator_name)
,n.age_days,n.checked_days,n.available_days,n.lifetime_availability,n.node_group,n.provider_id,n.asn_label,n.exit_asn_org,
 n.org_label,n.name_variant,n.server_key,n.server_node_count,n.exit_org,n.exit_isp,n.exit_region,n.exit_ip_city,n.exit_ip_type,n.exit_ip_proxy
 FROM named n CROSS JOIN quality_policies p WHERE p.id=1;
$function$;

CREATE OR REPLACE FUNCTION nodema_set_node_classification(nid uuid, chosen text, reason text)
 RETURNS text
 LANGUAGE plpgsql
AS $function$
DECLARE previous nodes%ROWTYPE;
BEGIN
 IF chosen IS NOT NULL AND chosen NOT IN ('SELF_HOSTED','AIRPORT') THEN
   RETURN 'INVALID_NODE_CLASSIFICATION';
 END IF;
 IF reason IS NOT NULL AND (chosen IS NULL OR char_length(reason)>160
      OR reason ~ '[[:cntrl:]]' OR position('://' in reason)>0) THEN
   RETURN 'INVALID_NODE_CLASSIFICATION';
 END IF;
 reason := nullif(btrim(reason),'');
 SELECT * INTO previous FROM nodes WHERE id=nid FOR UPDATE;
 IF NOT FOUND THEN RETURN 'NODE_NOT_FOUND'; END IF;
 IF ROW(previous.classification_override,previous.classification_note)
   IS NOT DISTINCT FROM ROW(chosen,reason) THEN RETURN 'UNCHANGED'; END IF;
 UPDATE nodes SET classification_override=chosen,classification_note=reason,
   classification_updated_at=now() WHERE id=nid;
 RETURN 'UPDATED';
END;
$function$;

CREATE OR REPLACE FUNCTION nodema_refresh_runner_summaries(ids uuid[] DEFAULT NULL::uuid[])
 RETURNS void
 LANGUAGE sql
AS $function$
 DELETE FROM runner_node_summaries WHERE ids IS NULL OR node_id IN (SELECT unnest(ids));
 WITH final AS (
   SELECT DISTINCT ON(t.scan_run_id,t.node_id) t.node_id,t.probe_key,t.status,t.timeout_stages,t.http_duration_ms,t.measurement_kind
   FROM test_results t JOIN scan_runs r ON r.id=t.scan_run_id
   WHERE r.status='COMPLETED' AND t.checked_at>=now()-interval '7 days'
     AND (ids IS NULL OR t.node_id IN (SELECT unnest(ids)))
   ORDER BY t.scan_run_id,t.node_id,t.attempt_no DESC
 ), samples AS (
   SELECT node_id,probe_key,count(*)::integer AS sample_count,
     avg((status IN ('UP','DEGRADED'))::integer)::double precision AS success_rate,
     avg((jsonb_array_length(timeout_stages)>0)::integer)::double precision AS timeout_rate,
     percentile_cont(0.5) WITHIN GROUP(ORDER BY http_duration_ms)
       FILTER(WHERE status IN ('UP','DEGRADED')) AS p50,
     percentile_cont(0.95) WITHIN GROUP(ORDER BY http_duration_ms)
       FILTER(WHERE status IN ('UP','DEGRADED')) AS p95
   FROM final WHERE measurement_kind='FULL' AND status IN ('UP','DEGRADED','DOWN')
   GROUP BY node_id,probe_key
 )
 INSERT INTO runner_node_summaries(node_id,probe_key,sample_count,success_rate,timeout_rate,
   http_p50_ms,http_p95_ms,window_start,updated_at)
 SELECT node_id,probe_key,sample_count,success_rate,timeout_rate,p50,p95,now()-interval '7 days',now()
 FROM samples ON CONFLICT(node_id,probe_key) DO UPDATE SET sample_count=excluded.sample_count,
   success_rate=excluded.success_rate,timeout_rate=excluded.timeout_rate,
   http_p50_ms=excluded.http_p50_ms,http_p95_ms=excluded.http_p95_ms,
   window_start=excluded.window_start,updated_at=excluded.updated_at;
$function$;

CREATE OR REPLACE FUNCTION nodema_node_page(f jsonb, ordering text, off integer, lim integer, fresh integer, tpl text, projection text DEFAULT 'full'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
 wh text := 'true'; ord text := ''; key text; val jsonb; item text; parts text[];
 col text; expression text; sql_base text; total bigint; items jsonb; facets jsonb; pick text := 'true'; dto text; graded text; rank_sql text := '';
 operator_name text := coalesce(f->>'operator','GENERAL');
 vantage text := coalesce(f->>'vantage',(SELECT policy->>'default_vantage' FROM grading_policy WHERE id=1),'CN');
 text_fields text[] := ARRAY['id','status','protocol','entry_country','exit_country','transport','security',
   'server_host','exit_ip','exit_city','grade','confidence','line_type','line_claim','evidence_level','probe_key',
   'node_group','asn_label','exit_ip_type'];
 numeric_fields text[] := ARRAY['entry_asn','exit_asn','server_port'];
BEGIN
 IF jsonb_typeof(f)<>'object' OR off<0 OR lim<1 OR lim>100000 OR fresh<1 OR
   operator_name NOT IN ('GENERAL','CT','CU','CM') OR vantage NOT IN ('CN-CT','CN-CU','CN-CM','CN','HK','SG','GB') OR
   projection NOT IN ('full','identity','report','validate','compact','dashboard','ids','ordered_ids') THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
 FOR key,val IN SELECT * FROM jsonb_each(f) LOOP
   IF val='null'::jsonb THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
   IF key=ANY(text_fields) THEN
     IF jsonb_typeof(val)<>'string' OR length(f->>key)>500 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF key IN ('grade','confidence') THEN
       wh := wh || format(' AND v.quality->>%L = $1->>%L',key,key);
     ELSIF key='status' AND (f->>key) IN ('AVAILABLE','UP','DEGRADED') THEN
       wh := wh || ' AND v.last_checked_at>=now()-make_interval(hours=>$2)';
       IF f->>key='AVAILABLE' THEN
         wh := wh || ' AND v.status IN (''UP'',''DEGRADED'')';
       ELSE
         wh := wh || ' AND v.status=$1->>''status''';
       END IF;
     ELSIF key='id' THEN wh := wh || ' AND v.id=($1->>''id'')::uuid';
     ELSE wh := wh || format(' AND v.%I = $1->>%L',key,key); END IF;
   ELSIF key=ANY(numeric_fields) OR key IN ('asn','route_asn') THEN
     IF (f->>key)!~'^[0-9]{1,10}$' OR (f->>key)::bigint>4294967295 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF key='server_port' AND (f->>key)::bigint NOT BETWEEN 1 AND 65535 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF key='asn' THEN wh := wh || ' AND (v.entry_asn=($1->>''asn'')::bigint OR v.exit_asn=($1->>''asn'')::bigint)';
     ELSIF key='route_asn' THEN wh := wh || ' AND ($1->>''route_asn'')::bigint=ANY(v.route_asns)';
     ELSE wh := wh || format(' AND v.%I=($1->>%L)::bigint',key,key); END IF;
   ELSIF key IN ('eligible','enabled','exit_ip_proxy','unreachable','cross_border','best_per_server','udp') THEN
     IF jsonb_typeof(val)<>'boolean' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF key='cross_border' THEN
       wh := wh || ' AND (v.entry_country IS NOT NULL AND v.exit_country IS NOT NULL AND v.entry_country<>v.exit_country)=($1->>''cross_border'')::boolean';
     ELSIF key='udp' THEN
       wh := wh || ' AND (v.udp_state IS NOT DISTINCT FROM ''SUCCESS'')=($1->>''udp'')::boolean';
     ELSIF key='unreachable' THEN
       wh := wh || ' AND coalesce(v.grade_unreachable,false)=($1->>''unreachable'')::boolean';
     ELSIF key='best_per_server' THEN
       IF (f->>key)::boolean AND NOT (f ? 'fixed_exit_udp' OR f->'one_per_endpoint' IS NOT DISTINCT FROM 'true'::jsonb) THEN wh := wh || ' AND v.server_rank=1'; rank_sql := ',row_number() OVER (PARTITION BY coalesce(c.server_key,c.id::text),CASE WHEN $1 ? ''endpoint_verified'' THEN coalesce(g.endpoint_verified,false) END,CASE WHEN $1 ? ''stable_exit'' THEN nodema_stable_exit(c.id) END ORDER BY nodema_grade_rank(nodema_effective_grade(c.status,g.grade)) NULLS LAST,g.endpoint_verified DESC NULLS LAST,g.score DESC NULLS LAST,c.id) AS server_rank'; END IF;
     ELSE wh := wh || format(' AND v.%I=($1->>%L)::boolean',key,key); END IF;
   ELSIF key='q' THEN
     IF jsonb_typeof(val)<>'string' OR length(f->>key)>200 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     wh := wh || ' AND position(lower($1->>''q'') in lower(v.short_id||'' ''||v.name||'' ''||v.server_host))>0';
   ELSIF key='provider_id' THEN
     IF (f->>key)!~'^[0-9a-fA-F-]{36}$' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     wh := wh || ' AND v.provider_id=($1->>''provider_id'')::uuid';
   ELSIF key='source_id' THEN
     IF (f->>key)!~'^[0-9a-fA-F-]{36}$' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     wh := wh || ' AND EXISTS(SELECT 1 FROM node_sources ns JOIN sources s ON s.id=ns.source_id WHERE ns.node_id=v.id AND ns.source_id=($1->>''source_id'')::uuid)';
   ELSIF key='entry_ip' THEN
     IF jsonb_typeof(val)<>'string' OR length(f->>key)>64 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     wh := wh || ' AND v.entry_ips ? ($1->>''entry_ip'')';
   ELSIF key='tags' THEN
     IF jsonb_typeof(val)<>'array' OR jsonb_array_length(val)>16 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(val) tag WHERE jsonb_typeof(tag)<>'string' OR length(tag#>>'{}')>40) THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     wh := wh || ' AND v.tags @> ($1->''tags'')';
   ELSIF key='quality_buckets' THEN
     IF jsonb_typeof(val)<>'array' OR jsonb_array_length(val) NOT BETWEEN 1 AND 8 THEN
       RAISE EXCEPTION 'INVALID_NODE_QUERY';
     END IF;
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(val) b WHERE jsonb_typeof(b)<>'string'
       OR b#>>'{}' NOT IN ('S','A','B','C','D','PENDING','NONE','OFF')) THEN
       RAISE EXCEPTION 'INVALID_NODE_QUERY';
     END IF;
     pick := 'bucket IN (SELECT jsonb_array_elements_text($1->''quality_buckets''))';
     IF projection<>'dashboard' OR f->'one_per_endpoint'='true'::jsonb OR (f ? 'fixed_exit_udp' AND f->'best_per_server'='true'::jsonb) THEN
       wh := wh || ' AND coalesce(v.quality_grade,CASE WHEN v.status IN (''UP'',''DEGRADED'') THEN ''NONE'' ELSE ''OFF'' END)'
         || ' IN (SELECT jsonb_array_elements_text($1->''quality_buckets''))';
     END IF;
   ELSIF key IN ('fixed_exit_udp','one_per_endpoint') THEN
       IF jsonb_typeof(val)<>'boolean' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
       IF key='fixed_exit_udp' THEN
         wh := wh || ' AND (v.status=''UP'' AND coalesce(v.current_primary_udp,false)
           AND nodema_fixed_exit_udp_history(v.id))=($1->''fixed_exit_udp'')::boolean';
       END IF;
   ELSIF key='endpoint_verified' THEN
       IF jsonb_typeof(val)<>'boolean' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
       wh := wh || ' AND coalesce(v.endpoint_verified,false)=($1->''endpoint_verified'')::boolean';
   ELSIF key='stable_exit' THEN
       IF jsonb_typeof(val)<>'boolean' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
       wh := wh || ' AND nodema_stable_exit(v.id)=($1->''stable_exit'')::boolean';
   ELSIF key IN ('quality_grade','min_quality_grade') THEN
     IF jsonb_typeof(val)<>'string' OR (f->>key) NOT IN ('S','A','B','C','D','PENDING') OR
       (key='min_quality_grade' AND (f->>key)='PENDING') THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF key='quality_grade' THEN wh := wh || ' AND v.quality_grade=($1->>''quality_grade'')';
     ELSE wh := wh || ' AND nodema_grade_rank(v.quality_grade)<=nodema_grade_rank($1->>''min_quality_grade'')'; END IF;
   ELSIF key IN ('min_success_rate','max_timeout_rate','max_current_http_ms','max_http_ms','max_http_p95_ms','min_samples','min_age_days','min_checked_days','min_available_days','min_lifetime_availability',
     'max_peak_rtt_ms','max_peak_loss','min_avail_7d') THEN
     IF (f->>key)!~'^[0-9]+([.][0-9]+)?$' OR length(f->>key)>15 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF key IN ('min_success_rate','max_timeout_rate','min_lifetime_availability','max_peak_loss','min_avail_7d') AND (f->>key)::numeric>1 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     IF key IN ('min_samples','min_age_days','min_checked_days','min_available_days') AND (f->>key)!~'^[0-9]+$' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     col := CASE key WHEN 'min_success_rate' THEN 'success_rate' WHEN 'max_timeout_rate' THEN 'timeout_rate'
       WHEN 'max_current_http_ms' THEN 'current_http_ms' WHEN 'max_http_ms' THEN 'http_duration_ms' WHEN 'max_http_p95_ms' THEN 'http_p95_ms' WHEN 'min_age_days' THEN 'age_days' WHEN 'min_checked_days' THEN 'checked_days' WHEN 'min_available_days' THEN 'available_days' WHEN 'min_lifetime_availability' THEN 'lifetime_availability'
       WHEN 'max_peak_rtt_ms' THEN 'peak_rtt_ms' WHEN 'max_peak_loss' THEN 'peak_loss' WHEN 'min_avail_7d' THEN 'avail_7d_ratio' ELSE 'sample_count' END;
     wh := wh || format(' AND v.%I %s ($1->>%L)::numeric',col,
       CASE WHEN key LIKE 'min_%%' THEN '>=' ELSE '<=' END,key);
   ELSIF key IN ('last_checked_after','last_success_after') THEN
     IF jsonb_typeof(val)<>'string' OR (f->>key)!~'T.*(Z|[+-][0-9]{2}:[0-9]{2})$'
       OR length(f->>key)>64 THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
     PERFORM (f->>key)::timestamptz;
     col := CASE key WHEN 'last_checked_after' THEN 'last_checked_at' ELSE 'last_success_at' END;
     wh := wh || format(' AND v.%I>=($1->>%L)::timestamptz',col,key);
   ELSIF key NOT IN ('operator','vantage') THEN RAISE EXCEPTION 'INVALID_NODE_QUERY';
   END IF;
 END LOOP;
 IF ordering IS NULL OR ordering='' THEN ordering := 'short_id:asc'; END IF;
 IF cardinality(string_to_array(ordering,','))>3 THEN RAISE EXCEPTION 'INVALID_NODE_SORT'; END IF;
 FOREACH item IN ARRAY string_to_array(lower(ordering),',') LOOP
   parts := string_to_array(item,':'); key := parts[1];
   IF cardinality(parts)<>2 OR parts[2] NOT IN ('asc','desc') THEN RAISE EXCEPTION 'INVALID_NODE_SORT'; END IF;
   IF key IN ('short_id','name','protocol','entry_country','exit_country','transport','security','grade',
     'server_host','exit_ip','probe_key','line_claim','status','line_type','evidence_level','node_group','asn_label') THEN expression := CASE WHEN key='grade' THEN 'v.quality->>''grade''' ELSE format('v.%I',key) END;
   ELSIF key='confidence' THEN expression := 'CASE v.quality->>''confidence'' WHEN ''MEDIUM'' THEN 2 WHEN ''LOW'' THEN 1 ELSE 0 END';
   -- Grade then score: "quality_grade:asc" lists S first, best scored first inside a grade.
   ELSIF key='quality_grade' THEN
     ord := ord || CASE WHEN ord='' THEN '' ELSE ',' END || 'nodema_grade_rank(v.quality_grade) ' || parts[2]
       || ' NULLS LAST,v.endpoint_verified DESC NULLS LAST,v.quality_score ' || CASE parts[2] WHEN 'asc' THEN 'desc' ELSE 'asc' END || ' NULLS LAST';
     CONTINUE;
   ELSIF key IN ('current_http_ms','http_duration_ms','http_p50_ms','http_p95_ms','success_rate','timeout_rate','sample_count',
     'entry_asn','exit_asn','server_port','consecutive_failures','source_count','present_source_count','age_days','checked_days','available_days','lifetime_availability',
     'quality_score','peak_rtt_ms','peak_loss') THEN expression := format('v.%I',key);
   ELSIF key='udp_state' THEN
     expression := 'CASE v.udp_state WHEN ''SUCCESS'' THEN 0 WHEN ''FAILED'' THEN 1 WHEN ''NOT_SUPPORTED'' THEN 2 ELSE 3 END';
   ELSIF key='checked_7d' THEN expression := 'v.checked_7d';
   ELSIF key='udp_ms' THEN expression := 'v.udp_ms';
   ELSIF key='operator_label' THEN expression := 'coalesce(v.org_label||''|'','''')||coalesce(v.asn_label,'''')';
   ELSIF key='avail_7d' THEN expression := 'v.avail_7d_ratio';
   ELSIF key IN ('last_checked_at','last_success_at','first_seen_at','last_seen_at','evidence_updated_at') THEN expression := format('v.%I',key);
   ELSE RAISE EXCEPTION 'INVALID_NODE_SORT'; END IF;
   ord := ord || CASE WHEN ord='' THEN '' ELSE ',' END || expression || ' ' || parts[2] || ' NULLS LAST';
 END LOOP;
 ord := ord || ',v.id ASC';
 IF projection='validate' THEN RETURN jsonb_build_object('items','[]'::jsonb,'total',0); END IF;
 -- Grade columns for the chosen vantage ($7); the window rank exists only when asked for.
 graded := 'SELECT c.*,nodema_effective_grade(c.status,g.grade) AS quality_grade,g.score AS quality_score,'
   || 'g.peak_rtt_ms,g.idle_rtt_ms,g.loss AS peak_loss,g.jitter_ms,g.samples AS access_samples,g.probes AS access_probes,'
   || 'g.avail_7d,g.checked_7d,CASE WHEN g.checked_7d>0 THEN g.avail_7d::double precision/g.checked_7d END AS avail_7d_ratio,'
   || 'g.unreachable AS grade_unreachable,g.route_asns,g.route_measured_at,g.server_best_grade,g.access_band,g.stability_band,'
   || 'g.access_evidence,g.limiting_vantage,g.endpoint_verified,g.evidence->''failed_vantages'' AS failed_vantages,
       observed.http_duration_ms AS current_http_ms,observed.check_duration_ms AS attempt_ms,
       u.success_http_ms,u.success_http_at,u.last_http_duration_ms AS retained_http_ms,
       (observed.status=''UP'' AND observed.exit_ip IS NOT NULL AND observed.echo_source IS NOT NULL
        AND observed.echo_source<>''fallback'' AND observed.udp_status=''SUCCESS'')
        AS current_primary_udp,
       CASE WHEN jsonb_array_length(observed.entry_ips)=1 THEN
         jsonb_build_array(observed.entry_ips->>0,c.server_port,c.protocol=''hysteria2'')::text
         ELSE c.id::text END AS endpoint_key,
       g.reasons AS grade_reasons,g.last_measured_at AS access_measured_at,g.computed_at AS grade_computed_at,'
   -- UDP (Wi-Fi Calling) only describes a node that works now.
   || 'CASE WHEN c.status IN (''UP'',''DEGRADED'') THEN u.udp_status END AS udp_state,u.udp_duration_ms AS udp_ms,u.udp_exit_ip,u.udp_checked_at,u.udp_success_at,ni.flags AS identity_flags,ni.exit_observed_at,to_jsonb(ni)-''node_id''-''flags'' AS identity';
 sql_base := ' FROM (' || graded || rank_sql || ' FROM nodema_catalog($2,$3,$4) c LEFT JOIN node_grades g ON g.node_id=c.id AND g.vantage=$7 LEFT JOIN node_current_status u ON u.node_id=c.id LEFT JOIN test_results observed ON observed.id=u.last_result_id LEFT JOIN nodema_identity_info ni ON ni.node_id=c.id) v WHERE ' || wh;
 IF f->'best_per_server'='true'::jsonb
      AND (f ? 'fixed_exit_udp' OR f->'one_per_endpoint'='true'::jsonb) THEN
   sql_base := ' FROM (SELECT DISTINCT ON (coalesce(v.server_key,v.id::text)) v.*' || sql_base ||
     ' ORDER BY coalesce(v.server_key,v.id::text),' || ord || ') v';
 END IF;
 IF f->'one_per_endpoint'='true'::jsonb THEN
   sql_base := ' FROM (SELECT DISTINCT ON (v.endpoint_key) v.*' || sql_base ||
     ' ORDER BY v.endpoint_key,' || ord || ') v';
 END IF;
 dto := CASE (CASE WHEN projection='dashboard' THEN 'compact' ELSE projection END) WHEN 'identity' THEN 'jsonb_build_object(''id'',v.id,''short_id'',v.short_id,''name'',v.name,''last_success_at'',v.last_success_at)'
   WHEN 'report' THEN 'jsonb_build_object(''id'',v.id,''short_id'',v.short_id,''name'',v.name,''protocol'',v.protocol,''server_host'',v.server_host,''server_port'',v.server_port,''transport'',v.transport,''security'',v.security,''status'',v.status,''entry_country'',v.entry_country,''exit_ip'',v.exit_ip,''exit_country'',v.exit_country,''exit_asn'',v.exit_asn,''http_duration_ms'',v.http_duration_ms,''last_success_at'',v.last_success_at,''last_checked_at'',v.last_checked_at,''entry_asn'',v.entry_asn,''grade'',v.quality->''grade'',''confidence'',v.quality->''confidence'',''reasons'',v.quality->''reasons'',''rule_version'',v.quality->''rule_version'',''operator'',v.quality->''operator'',''mainland_reachability'',v.quality->''mainland_reachability'',''sample_count'',v.sample_count,''success_rate'',v.success_rate,''timeout_rate'',v.timeout_rate,''http_p50_ms'',v.http_p50_ms,''http_p95_ms'',v.http_p95_ms,''probe_key'',v.probe_key,''line_claim'',v.line_claim,''evidence_level'',v.evidence_level,''evidence_age_days'',v.quality->''evidence_age_days'',''evidence_updated_at'',v.evidence_updated_at,''tags'',v.tags,''first_seen_at'',v.first_seen_at,''age_days'',v.age_days,''checked_days'',v.checked_days,''available_days'',v.available_days,''lifetime_availability'',v.lifetime_availability,''node_group'',v.node_group,''asn_label'',v.asn_label,'
     || '''vantage'',$7,''quality_grade'',v.quality_grade,''peak_rtt_ms'',v.peak_rtt_ms,''peak_loss'',v.peak_loss,''avail_7d'',v.avail_7d,''checked_7d'',v.checked_7d,''udp'',v.udp_state)'
   WHEN 'compact' THEN 'jsonb_build_array(v.id,v.short_id,v.name,v.status,v.protocol,v.enabled,v.node_group,v.entry_country,v.exit_country,v.exit_asn,v.exit_asn_org,v.asn_label,v.org_label,v.exit_ip,v.exit_org,v.exit_region,v.server_node_count,v.present_source_count,v.checked_days,v.available_days,v.lifetime_availability,v.last_checked_at,v.exit_ip_type,v.exit_ip_proxy,'
     || 'v.quality_grade,v.quality_score,v.peak_rtt_ms,v.peak_loss,v.avail_7d,v.checked_7d,v.server_best_grade,v.grade_unreachable,v.protocol=''hysteria2'',v.udp_state,v.udp_ms,v.access_band,v.identity_flags,v.exit_observed_at,v.access_evidence,v.limiting_vantage,v.endpoint_verified,(SELECT classification_basis FROM nodema_node_classification WHERE node_id=v.id),v.failed_vantages,v.stability_band,v.current_http_ms,v.attempt_ms,v.success_http_ms,v.success_http_at,v.retained_http_ms)'
   ELSE '(to_jsonb(v)-''quality''-''grade_reasons''-''endpoint_key''-''current_primary_udp'') || v.quality || jsonb_build_object(''vantage'',$7,''grade_reasons'',v.grade_reasons,''classification_basis'',(SELECT classification_basis FROM nodema_node_classification WHERE node_id=v.id))' END;
 -- First select only ordered identities. Materialize the bounded page before
 -- rendering names, correlated counts and reference grading for its DTOs.
 IF projection='ordered_ids' THEN
   EXECUTE 'WITH picked AS (SELECT v.id,row_number() OVER (ORDER BY ' || ord || ') pos'
     || sql_base || ' ORDER BY ' || ord || ' LIMIT $5 OFFSET $6)
     SELECT coalesce(jsonb_agg(id ORDER BY pos),''[]''::jsonb) FROM picked'
     INTO items USING f,fresh,tpl,operator_name,lim,off,vantage;
   RETURN items;
 END IF;
 IF projection='ids' THEN
   EXECUTE 'WITH matched AS MATERIALIZED (SELECT v.id' || sql_base
     || '), chosen AS (SELECT id FROM matched ORDER BY id LIMIT $5 OFFSET $6)
     SELECT (SELECT count(*) FROM matched),coalesce(jsonb_agg(jsonb_build_array(id) ORDER BY id),''[]'') FROM chosen'
     INTO total,items USING f,fresh,tpl,operator_name,lim,off,vantage;
   RETURN jsonb_build_object('items',items,'total',total,'vantage',vantage,'fields',jsonb_build_array('id'));
 END IF;
 IF projection='dashboard' THEN
   -- The counts cover the full query before the grade selection. Only the selected page
   -- pays for complete DTOs, source counts and display names.
   EXECUTE 'WITH matched AS MATERIALIZED (SELECT v.id,v.status,v.enabled,v.exit_country,v.exit_ip_type,v.udp_state,'
     || 'coalesce(v.quality_grade,CASE WHEN v.status IN (''UP'',''DEGRADED'') THEN ''NONE'' ELSE ''OFF'' END) AS bucket,row_number() OVER (ORDER BY ' || ord || ') AS pos'
     || sql_base || '), chosen AS (SELECT id,pos FROM matched WHERE ' || pick || ' ORDER BY pos LIMIT $5 OFFSET $6)
     SELECT (SELECT count(*) FROM matched WHERE ' || pick || '),
     (SELECT jsonb_build_object(
       ''buckets'',(SELECT jsonb_object_agg(bucket,n) FROM (SELECT bucket,count(*) n FROM matched GROUP BY bucket) g),
       ''countries'',(SELECT jsonb_agg(country ORDER BY country) FROM (SELECT DISTINCT exit_country AS country FROM matched WHERE exit_country IS NOT NULL) c),
       ''total'',count(*),''available'',count(*) FILTER(WHERE status IN (''UP'',''DEGRADED'')),
       ''exportable'',count(*) FILTER(WHERE status=''UP'' AND enabled AND (' || pick || ')),
       ''udp'',count(*) FILTER(WHERE udp_state=''SUCCESS''),
       ''home'',count(*) FILTER(WHERE exit_ip_type=''RESIDENTIAL'')) FROM matched),
     coalesce(jsonb_agg(' || dto || ' ORDER BY chosen.pos),''[]'') FROM chosen
     CROSS JOIN LATERAL (' || graded || '
     FROM nodema_catalog($2,$3,$4) c LEFT JOIN node_grades g ON g.node_id=c.id AND g.vantage=$7
     LEFT JOIN node_current_status u ON u.node_id=c.id LEFT JOIN test_results observed ON observed.id=u.last_result_id LEFT JOIN nodema_identity_info ni ON ni.node_id=c.id
     WHERE c.id=chosen.id OFFSET 0) v'
     INTO total,facets,items USING f,fresh,tpl,operator_name,lim,off,vantage;
 ELSE
 EXECUTE 'WITH matched AS MATERIALIZED (SELECT v.id,row_number() OVER (ORDER BY ' || ord || ') AS pos' || sql_base ||
   '), chosen AS (SELECT id,pos FROM matched ORDER BY pos LIMIT $5 OFFSET $6)'
   || ' SELECT (SELECT count(*) FROM matched),coalesce(jsonb_agg(' || dto || ' ORDER BY chosen.pos),''[]''::jsonb) FROM chosen CROSS JOIN LATERAL (' || graded || ' FROM nodema_catalog($2,$3,$4) c LEFT JOIN node_grades g ON g.node_id=c.id AND g.vantage=$7 LEFT JOIN node_current_status u ON u.node_id=c.id LEFT JOIN test_results observed ON observed.id=u.last_result_id LEFT JOIN nodema_identity_info ni ON ni.node_id=c.id WHERE c.id=chosen.id OFFSET 0) v'
   INTO total,items USING f,fresh,tpl,operator_name,lim,off,vantage;
 END IF;
 RETURN jsonb_build_object('total',total,'items',items,'vantage',vantage)
   || CASE WHEN projection='dashboard' THEN jsonb_build_object('facets',facets) ELSE '{}'::jsonb END
   || CASE WHEN projection IN ('compact','dashboard')
   THEN jsonb_build_object('fields',jsonb_build_array('id','short_id','name','status','protocol','enabled','node_group','entry_country','exit_country','exit_asn','exit_asn_org','asn_label','org_label','exit_ip','exit_org','exit_region','server_node_count','present_source_count','checked_days','available_days','lifetime_availability','last_checked_at','exit_ip_type','exit_ip_proxy',
     'quality_grade','quality_score','peak_rtt_ms','peak_loss','avail_7d','checked_7d','server_best_grade','unreachable','icmp_only','udp','udp_ms','access_band','identity_flags','exit_observed_at','access_evidence','limiting_vantage','endpoint_verified','classification_basis','failed_vantages','stability_band','current_http_ms','attempt_ms','success_http_ms','success_http_at','retained_http_ms')) ELSE '{}'::jsonb END;
END;
$function$;

CREATE OR REPLACE FUNCTION nodema_export_member_page(target uuid, off integer, lim integer, fresh integer, tpl text, expected integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
 SELECT jsonb_build_object('version',e.current_version,'built_at',e.built_at,
  'total',e.node_count,'serving',nodema_export_serving(e),
  'changed',expected IS NOT NULL AND expected<>e.current_version,
  'items',CASE WHEN expected IS NULL OR expected=e.current_version THEN (
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.node_id,'short_id',n.short_id,
      'name',n.name,'status',n.status) ORDER BY m.node_id),'[]'::jsonb)
    FROM (SELECT member.node_id FROM export_members member WHERE member.export_id=e.id
      ORDER BY member.node_id LIMIT lim OFFSET off) m
    CROSS JOIN LATERAL (
      SELECT v.short_id,v.name,v.status FROM nodema_catalog(fresh,tpl,'GENERAL') v
      WHERE v.id=m.node_id OFFSET 0
    ) n
  ) ELSE '[]'::jsonb END)
 FROM export_artifacts e WHERE e.id=target
$function$;

CREATE OR REPLACE FUNCTION nodema_source_node_page(source_id uuid, fresh integer, tpl text, relation text, off integer, lim integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
 WITH matches AS MATERIALIZED (
  SELECT r.* FROM sources s CROSS JOIN LATERAL nodema_source_node_rows(s,fresh) r
  WHERE s.id=source_id AND (relation='history' OR (relation='present' AND r.is_present)
    OR relation=r.availability)
 ), chosen AS (
  SELECT * FROM matches ORDER BY last_seen_at DESC,node_id LIMIT lim OFFSET off
 )
 SELECT jsonb_build_object('total',(SELECT count(*) FROM matches),
  'items',coalesce(jsonb_agg(
    jsonb_build_object('id',c.node_id,'short_id',n.short_id,'name',n.name,'status',n.status,
      'enabled',n.enabled,'is_present',c.is_present,'availability',c.availability,
      'first_seen_at',c.first_seen_at,'last_seen_at',c.last_seen_at)
    ORDER BY c.last_seen_at DESC,c.node_id),'[]'::jsonb))
 FROM chosen c CROSS JOIN LATERAL (
  SELECT v.short_id,v.name,v.status,v.enabled FROM nodema_catalog(fresh,tpl,'GENERAL') v
  WHERE v.id=c.node_id OFFSET 0
 ) n
$function$;

CREATE OR REPLACE FUNCTION nodema_track_lifetime()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE checked_delta integer; available_delta integer;
BEGIN
 checked_delta := (NEW.successful_count+NEW.failed_count>0)::integer;
 available_delta := (NEW.successful_count>0)::integer;
 IF TG_OP='UPDATE' THEN
   checked_delta := checked_delta-(OLD.successful_count+OLD.failed_count>0)::integer;
   available_delta := available_delta-(OLD.successful_count>0)::integer;
 END IF;
 IF checked_delta<>0 OR available_delta<>0 THEN
   UPDATE nodes SET checked_days=checked_days+checked_delta,available_days=available_days+available_delta WHERE id=NEW.node_id;
 END IF;
 RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION nodema_export_catalog_changed()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE ids uuid[]; unsafe boolean := true;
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
   END IF;
 ELSIF TG_TABLE_NAME='nodes' THEN
   IF TG_OP='INSERT' THEN unsafe := false;
   ELSIF TG_OP='UPDATE' THEN
     unsafe := ROW(OLD.enabled,OLD.config_data,OLD.first_seen_at,OLD.checked_days,OLD.available_days,
       OLD.server_host,OLD.server_port,OLD.protocol,OLD.transport,OLD.security)
       IS DISTINCT FROM ROW(NEW.enabled,NEW.config_data,NEW.first_seen_at,NEW.checked_days,NEW.available_days,
       NEW.server_host,NEW.server_port,NEW.protocol,NEW.transport,NEW.security) OR OLD.classification_override IS DISTINCT FROM NEW.classification_override;
     ids := ARRAY[NEW.id];
   ELSE ids := ARRAY[OLD.id]; END IF;
 ELSIF TG_TABLE_NAME='node_sources' THEN
   IF TG_OP='INSERT' THEN unsafe := false;
   ELSE
     ids := ARRAY[OLD.node_id];
     IF TG_OP='UPDATE' THEN
       unsafe := ROW(OLD.node_id,OLD.source_id) IS DISTINCT FROM ROW(NEW.node_id,NEW.source_id)
         OR (OLD.is_present AND NOT NEW.is_present
           AND EXISTS (SELECT 1 FROM sources s WHERE s.id=OLD.source_id
             AND nodema_source_kind(s.kind,s.detected_kind)='AIRPORT')
           AND NOT EXISTS (SELECT 1 FROM nodema_node_scope sc
             WHERE sc.node_id=OLD.node_id AND sc.eligible));
     END IF;
   END IF;
 ELSIF TG_TABLE_NAME IN ('node_current_status','node_annotations','runner_node_summaries') THEN
   IF TG_OP='DELETE' THEN ids := ARRAY[OLD.node_id]; ELSE ids := ARRAY[NEW.node_id]; END IF;
 END IF;
 IF unsafe AND (ids IS NOT NULL OR TG_TABLE_NAME IN ('naming_rules','quality_policies')) THEN
   PERFORM nodema_invalidate_exports(ids);
 END IF;
 RETURN NULL;
END;
$function$;

CREATE TRIGGER node_daily_lifetime AFTER INSERT OR UPDATE OF successful_count, failed_count ON node_daily_stats FOR EACH ROW EXECUTE FUNCTION nodema_track_lifetime();
CREATE TRIGGER nodema_exports_changed AFTER INSERT OR DELETE OR UPDATE ON nodes FOR EACH ROW EXECUTE FUNCTION nodema_export_catalog_changed();
CREATE TRIGGER nodema_exports_changed AFTER INSERT OR DELETE OR UPDATE ON node_sources FOR EACH ROW EXECUTE FUNCTION nodema_export_catalog_changed();
CREATE TRIGGER nodema_exports_changed AFTER INSERT OR DELETE OR UPDATE ON node_annotations FOR EACH ROW EXECUTE FUNCTION nodema_export_catalog_changed();
CREATE TRIGGER nodema_exports_changed AFTER INSERT OR DELETE OR UPDATE ON quality_policies FOR EACH STATEMENT EXECUTE FUNCTION nodema_export_catalog_changed();
CREATE TRIGGER nodema_exports_insert AFTER INSERT ON runner_node_summaries REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_export_publication_changed();
CREATE TRIGGER nodema_exports_update AFTER UPDATE ON runner_node_summaries REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_export_publication_changed();
CREATE TRIGGER nodema_exports_delete AFTER DELETE ON runner_node_summaries REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nodema_export_publication_changed();

CREATE OR REPLACE FUNCTION nodema_name_targets()
 RETURNS TABLE(node_id uuid, server_key text, exit_country text, org_label text, asn_label text, seq integer, variant text)
 LANGUAGE sql
 STABLE
AS $function$
 SELECT x.node_id,x.server_key,x.exit_country,x.org_label,x.asn_label,x.seq,
   CASE WHEN x.members>1 THEN x.label||CASE WHEN x.repeat>1 THEN '-'||x.repeat ELSE '' END END
 FROM (
   SELECT k.node_id,s.server_key,s.exit_country,s.org_label,s.asn_label,s.seq,
     nodema_protocol_label(k.protocol) AS label,
     count(*) OVER (PARTITION BY k.server_key) AS members,
     row_number() OVER (PARTITION BY k.server_key,nodema_protocol_label(k.protocol) ORDER BY k.short_id) AS repeat
   FROM nodema_name_keys k JOIN name_servers s ON s.server_key=k.server_key
 ) x;
$function$;

CREATE OR REPLACE FUNCTION nodema_assign_names()
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
DECLARE changed integer := 0; n integer;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(current_schema()||':nodema-names',0));
 DELETE FROM name_servers s WHERE NOT EXISTS (SELECT 1 FROM nodema_name_keys k WHERE k.server_key=s.server_key);
 WITH servers AS (
   SELECT DISTINCT ON (server_key) server_key,exit_country,org_label,asn_label,
     min(short_id) OVER (PARTITION BY server_key) AS first_short_id
   FROM nodema_name_keys
   ORDER BY server_key,(exit_country IS NULL),(org_label IS NULL),(asn_label IS NULL),short_id
 ), moved AS (
   SELECT v.* FROM servers v LEFT JOIN name_servers s ON s.server_key=v.server_key
   WHERE s.server_key IS NULL
     OR ROW(s.exit_country,s.org_label,s.asn_label) IS DISTINCT FROM ROW(v.exit_country,v.org_label,v.asn_label)
 )
 INSERT INTO name_servers AS target(server_key,exit_country,org_label,asn_label,seq)
 SELECT m.server_key,m.exit_country,m.org_label,m.asn_label,
   coalesce((SELECT max(s.seq) FROM name_servers s
     WHERE coalesce(s.exit_country,'')=coalesce(m.exit_country,'')
       AND coalesce(s.org_label,'')=coalesce(m.org_label,'')
       AND coalesce(s.asn_label,'')=coalesce(m.asn_label,'')),0)
   + row_number() OVER (PARTITION BY coalesce(m.exit_country,''),coalesce(m.org_label,''),coalesce(m.asn_label,'')
       ORDER BY m.first_short_id)
 FROM moved m
 ON CONFLICT (server_key) DO UPDATE SET exit_country=excluded.exit_country,org_label=excluded.org_label,
   asn_label=excluded.asn_label,seq=excluded.seq,assigned_at=now();

 IF EXISTS (SELECT 1 FROM node_names nn WHERE NOT EXISTS (SELECT 1 FROM nodema_name_keys k WHERE k.node_id=nn.node_id)) THEN
   DELETE FROM node_names nn WHERE NOT EXISTS (SELECT 1 FROM nodema_name_keys k WHERE k.node_id=nn.node_id);
   GET DIAGNOSTICS n = ROW_COUNT; changed := changed + n;
 END IF;
 IF EXISTS (
   SELECT 1 FROM nodema_name_targets() t LEFT JOIN node_names nn ON nn.node_id=t.node_id
   WHERE nn.node_id IS NULL OR ROW(nn.server_key,nn.exit_country,nn.org_label,nn.asn_label,nn.seq,nn.variant,nn.entry_country)
     IS DISTINCT FROM ROW(t.server_key,t.exit_country,t.org_label,t.asn_label,t.seq,t.variant,NULL::text)
 ) THEN
   INSERT INTO node_names AS target(node_id,entry_country,server_key,exit_country,org_label,asn_label,seq,variant)
   SELECT t.node_id,NULL,t.server_key,t.exit_country,t.org_label,t.asn_label,t.seq,t.variant
   FROM nodema_name_targets() t
   ON CONFLICT (node_id) DO UPDATE SET entry_country=NULL,server_key=excluded.server_key,
     exit_country=excluded.exit_country,org_label=excluded.org_label,asn_label=excluded.asn_label,
     seq=excluded.seq,variant=excluded.variant,assigned_at=now()
   WHERE ROW(target.server_key,target.exit_country,target.org_label,target.asn_label,target.seq,target.variant,target.entry_country)
     IS DISTINCT FROM ROW(excluded.server_key,excluded.exit_country,excluded.org_label,excluded.asn_label,excluded.seq,excluded.variant,NULL::text);
   GET DIAGNOSTICS n = ROW_COUNT; changed := changed + n;
 END IF;
 RETURN changed;
END;
$function$;

CREATE OR REPLACE FUNCTION nodema_export_publication_changed()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
        DECLARE ids uuid[];
        BEGIN
          SELECT array_agg(DISTINCT node_id) INTO ids FROM changed_rows;
          IF ids IS NOT NULL THEN
            PERFORM nodema_bump_catalog();
            PERFORM nodema_invalidate_exports(ids);
          END IF;
          RETURN NULL;
        END;
        $function$;

CREATE OR REPLACE FUNCTION nodema_validate_export(fmt text, f jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE ordering text; lim integer; k text;
BEGIN
 IF fmt IS NULL OR fmt NOT IN ('mihomo','singbox','uri','json','csv') THEN RAISE EXCEPTION 'INVALID_EXPORT_FORMAT'; END IF;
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
