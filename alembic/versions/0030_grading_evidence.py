"""Record grading evidence and expose attributed observations."""

from pathlib import Path

import sqlalchemy as sa

from alembic import op

revision = "0030_grading_evidence"
down_revision = "0029_maintenance_performance"
branch_labels = depends_on = None

PAGE = "nodema_node_page(jsonb,text,integer,integer,integer,text,text)"
CLASSIFICATION = "(SELECT classification_basis FROM nodema_node_classification WHERE node_id=v.id)"
JOIN_STATUS = "LEFT JOIN node_current_status u ON u.node_id=c.id"
EXTRA_FIELDS = (
    "failed_vantages",
    "stability_band",
    "current_http_ms",
    "attempt_ms",
    "success_http_ms",
    "success_http_at",
    "retained_http_ms",
)
PATCHES = (
    (
        "WHEN 'max_http_ms' THEN 'http_duration_ms'",
        "WHEN 'max_current_http_ms' THEN 'current_http_ms' "
        "WHEN 'max_http_ms' THEN 'http_duration_ms'",
        1,
    ),
    (
        "'max_http_ms','max_http_p95_ms'",
        "'max_current_http_ms','max_http_ms','max_http_p95_ms'",
        1,
    ),
    (
        "'validate','compact','dashboard','ids')",
        "'validate','compact','dashboard','ids','ordered_ids')",
        1,
    ),
    (
        " IF projection='ids' THEN",
        """ IF projection='ordered_ids' THEN
   EXECUTE 'WITH picked AS (SELECT v.id,row_number() OVER (ORDER BY ' || ord || ') pos'
     || sql_base || ' ORDER BY ' || ord || ' LIMIT $5 OFFSET $6)
     SELECT coalesce(jsonb_agg(id ORDER BY pos),''[]''::jsonb) FROM picked'
     INTO items USING f,fresh,tpl,operator_name,lim,off,vantage;
   RETURN items;
 END IF;
 IF projection='ids' THEN""",
        1,
    ),
    (
        "   ELSIF key='endpoint_verified' THEN",
        """   ELSIF key IN ('fixed_exit_udp','one_per_endpoint') THEN
       IF jsonb_typeof(val)<>'boolean' THEN RAISE EXCEPTION 'INVALID_NODE_QUERY'; END IF;
       IF key='fixed_exit_udp' THEN
         wh := wh || ' AND (v.status=''UP'' AND coalesce(v.current_primary_udp,false)
           AND nodema_fixed_exit_udp_history(v.id))=($1->''fixed_exit_udp'')::boolean';
       END IF;
   ELSIF key='endpoint_verified' THEN""",
        1,
    ),
    (
        "IF projection<>'dashboard' THEN",
        "IF projection<>'dashboard' OR f->'one_per_endpoint'='true'::jsonb "
        "OR (f ? 'fixed_exit_udp' AND f->'best_per_server'='true'::jsonb) THEN",
        1,
    ),
    (
        "IF (f->>key)::boolean THEN wh := wh || ' AND v.server_rank=1'",
        "IF (f->>key)::boolean AND NOT (f ? 'fixed_exit_udp' "
        "OR f->'one_per_endpoint' IS NOT DISTINCT FROM 'true'::jsonb) "
        "THEN wh := wh || ' AND v.server_rank=1'",
        1,
    ),
    (
        "ELSIF key IN ('http_duration_ms','http_p50_ms'",
        "ELSIF key IN ('current_http_ms','http_duration_ms','http_p50_ms'",
        1,
    ),
    (
        "g.reasons AS grade_reasons,",
        """g.evidence->''failed_vantages'' AS failed_vantages,
       observed.http_duration_ms AS current_http_ms,observed.check_duration_ms AS attempt_ms,
       u.success_http_ms,u.success_http_at,u.last_http_duration_ms AS retained_http_ms,
       (observed.status=''UP'' AND observed.exit_ip IS NOT NULL AND observed.echo_source IS NOT NULL
        AND observed.echo_source<>''fallback'' AND observed.udp_status=''SUCCESS'')
        AS current_primary_udp,
       CASE WHEN jsonb_array_length(observed.entry_ips)=1 THEN
         jsonb_build_array(observed.entry_ips->>0,c.server_port,c.protocol=''hysteria2'')::text
         ELSE c.id::text END AS endpoint_key,
       g.reasons AS grade_reasons,""",
        1,
    ),
    (
        JOIN_STATUS,
        JOIN_STATUS + " LEFT JOIN test_results observed ON observed.id=u.last_result_id",
        3,
    ),
    (
        " dto := CASE",
        """ IF f->'best_per_server'='true'::jsonb
      AND (f ? 'fixed_exit_udp' OR f->'one_per_endpoint'='true'::jsonb) THEN
   sql_base := ' FROM (SELECT DISTINCT ON (coalesce(v.server_key,v.id::text)) v.*' || sql_base ||
     ' ORDER BY coalesce(v.server_key,v.id::text),' || ord || ') v';
 END IF;
 IF f->'one_per_endpoint'='true'::jsonb THEN
   sql_base := ' FROM (SELECT DISTINCT ON (v.endpoint_key) v.*' || sql_base ||
     ' ORDER BY v.endpoint_key,' || ord || ') v';
 END IF;
 dto := CASE""",
        1,
    ),
    (
        f"v.endpoint_verified,{CLASSIFICATION})'",
        f"v.endpoint_verified,{CLASSIFICATION},"
        + ",".join("v." + key for key in EXTRA_FIELDS)
        + ")'",
        1,
    ),
    (
        "'endpoint_verified','classification_basis'))",
        "'endpoint_verified','classification_basis',"
        + ",".join(repr(key) for key in EXTRA_FIELDS)
        + "))",
        1,
    ),
    (
        "to_jsonb(v)-''quality''-''grade_reasons''",
        "to_jsonb(v)-''quality''-''grade_reasons''-''endpoint_key''-''current_primary_udp''",
        1,
    ),
)


def execute(sql):
    op.execute(sa.text(sql.replace(":", r"\:")))


def patch_page(reverse=False):
    definition = op.get_bind().scalar(
        sa.text("SELECT pg_get_functiondef(to_regprocedure(:signature))"), {"signature": PAGE}
    )
    for before, after, count in reversed(PATCHES) if reverse else PATCHES:
        if reverse:
            before, after = after, before
        if definition.count(before) != count:
            raise RuntimeError("GRADING_EVIDENCE_PAGE_MIGRATION_MISMATCH")
        definition = definition.replace(before, after)
    execute(definition)


def upgrade():
    op.execute("SET LOCAL lock_timeout='5s'")
    execute(Path(__file__).with_suffix(".sql").read_text())
    patch_page()


def downgrade():
    patch_page(reverse=True)
    legacy = Path(__file__).with_name("0018_entry_probes_grading.sql").read_text()
    original = legacy.split("CREATE FUNCTION nodema_node_access", 1)[1].split("$$;", 1)[0]
    execute("CREATE OR REPLACE FUNCTION nodema_node_access" + original + "$$;")
    execute("""
        DROP FUNCTION nodema_access_evidence(uuid,text,timestamptz,bigint,integer);
        DROP FUNCTION nodema_export_preview_page(
          jsonb,timestamptz,integer,text,integer,integer,uuid);
        DROP FUNCTION nodema_fixed_exit_udp_history(uuid);
        DROP FUNCTION nodema_observation_evidence(uuid);
        DROP INDEX idx_probe_endpoint_page;
        DROP INDEX idx_probe_reference_page;
        ALTER TABLE node_current_status DROP COLUMN success_http_ms, DROP COLUMN success_http_at;
        ALTER TABLE node_grades DROP COLUMN evidence;
    """)
