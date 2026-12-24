-- Template used by generate-security-baseline.mjs. Metadata only; no application data.
WITH app_tables AS (
 SELECT c.* FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname IN (__TABLE_NAMES__) AND c.relkind IN ('r','p')
), app_columns AS (
 SELECT c.relname, a.* FROM app_tables c JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
 WHERE a.attnum>0 AND NOT a.attisdropped
), relevant_roles AS (
 SELECT * FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','oracle_runtime','oracle_identity')
), entries AS (
 SELECT 'table/'||c.relname AS key, jsonb_build_object('rls',c.relrowsecurity,'force',c.relforcerowsecurity,'kind',c.relkind) AS value FROM app_tables c
 UNION ALL
 SELECT 'column/'||a.relname||'/'||a.attname, jsonb_build_object('type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,'identity',a.attidentity,'generated',a.attgenerated,
 'default_hash',md5(COALESCE(pg_get_expr(d.adbin,d.adrelid),'')))
 FROM app_columns a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
 UNION ALL
 SELECT 'constraint/'||c.relname||'/'||co.conname,jsonb_build_object('definition_hash',md5(pg_get_constraintdef(co.oid)),'validated',co.convalidated)
 FROM app_tables c JOIN pg_catalog.pg_constraint co ON co.conrelid=c.oid
 UNION ALL
 SELECT 'index/'||c.relname||'/'||ix.relname,jsonb_build_object('definition_hash',md5(pg_get_indexdef(i.indexrelid)),'valid',i.indisvalid,'ready',i.indisready)
 FROM app_tables c JOIN pg_catalog.pg_index i ON i.indrelid=c.oid JOIN pg_catalog.pg_class ix ON ix.oid=i.indexrelid
 UNION ALL
 SELECT 'policy/'||c.relname||'/'||p.polname,jsonb_build_object('command',p.polcmd,'permissive',p.polpermissive,
 'roles',(SELECT jsonb_agg(CASE WHEN role_id=0 THEN 'public' ELSE pg_get_userbyid(role_id) END ORDER BY CASE WHEN role_id=0 THEN 'public' ELSE pg_get_userbyid(role_id) END) FROM unnest(p.polroles) role_id),
 'using_hash',md5(COALESCE(pg_get_expr(p.polqual,p.polrelid),'')),'check_hash',md5(COALESCE(pg_get_expr(p.polwithcheck,p.polrelid),'')))
 FROM app_tables c JOIN pg_catalog.pg_policy p ON p.polrelid=c.oid
 UNION ALL
 SELECT 'trigger/'||c.relname||'/'||t.tgname,jsonb_build_object('enabled',t.tgenabled,'definition_hash',md5(pg_get_triggerdef(t.oid)))
 FROM app_tables c JOIN pg_catalog.pg_trigger t ON t.tgrelid=c.oid WHERE NOT t.tgisinternal
 UNION ALL
 SELECT 'enum/'||ty.typname,jsonb_agg(e.enumlabel ORDER BY e.enumsortorder)
 FROM pg_catalog.pg_type ty JOIN pg_catalog.pg_namespace n ON n.oid=ty.typnamespace JOIN pg_catalog.pg_enum e ON e.enumtypid=ty.oid
 WHERE n.nspname='public' AND ty.typname IN (__ENUM_NAMES__) GROUP BY ty.typname
 UNION ALL
 SELECT 'role/'||r.rolname,jsonb_build_object('super',r.rolsuper,'bypass',r.rolbypassrls,'create_role',r.rolcreaterole,'create_db',r.rolcreatedb,'replication',r.rolreplication)
 FROM relevant_roles r WHERE r.rolname IN ('oracle_runtime','oracle_identity')
 UNION ALL
 SELECT 'role_membership/'||r.rolname||'/'||pg_get_userbyid(m.roleid),to_jsonb(m.admin_option)
 FROM relevant_roles r JOIN pg_catalog.pg_auth_members m ON m.member=r.oid WHERE r.rolname IN ('oracle_runtime','oracle_identity')
 UNION ALL
 SELECT 'table_privilege/'||c.relname||'/'||r.rolname||'/'||priv,jsonb_build_object('allowed',has_table_privilege(r.oid,c.oid,priv),'grantable',has_table_privilege(r.oid,c.oid,priv||' WITH GRANT OPTION'))
 FROM app_tables c CROSS JOIN relevant_roles r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) priv
 UNION ALL
 SELECT 'column_privilege/'||a.relname||'/'||a.attname||'/'||r.rolname||'/'||priv,jsonb_build_object('allowed',has_column_privilege(r.oid,a.attrelid,a.attnum,priv),'grantable',has_column_privilege(r.oid,a.attrelid,a.attnum,priv||' WITH GRANT OPTION'))
 FROM app_columns a CROSS JOIN relevant_roles r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) priv
 UNION ALL
 SELECT 'schema_usage/'||r.rolname,to_jsonb(has_schema_privilege(r.oid,'public','USAGE')) FROM relevant_roles r WHERE r.rolname IN ('oracle_runtime','oracle_identity')
 UNION ALL
 SELECT 'enum_usage/'||ty.typname||'/'||r.rolname,to_jsonb(has_type_privilege(r.oid,ty.oid,'USAGE'))
 FROM pg_catalog.pg_type ty JOIN pg_catalog.pg_namespace n ON n.oid=ty.typnamespace CROSS JOIN relevant_roles r
 WHERE n.nspname='public' AND ty.typtype='e' AND ty.typname IN (__ENUM_NAMES__)
 UNION ALL
 SELECT 'public_acl/'||c.relname||'/'||acl.privilege_type,to_jsonb(acl.is_grantable)
 FROM app_tables c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) acl WHERE acl.grantee=0
 UNION ALL
 SELECT 'public_column_acl/'||a.relname||'/'||a.attname||'/'||acl.privilege_type,to_jsonb(acl.is_grantable)
 FROM app_columns a CROSS JOIN LATERAL aclexplode(a.attacl) acl WHERE acl.grantee=0
)
SELECT key,value FROM entries
