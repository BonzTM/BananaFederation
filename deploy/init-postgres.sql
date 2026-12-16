-- One-time initialization by the PostgreSQL container on an empty volume.
-- The bridge runs its migrations in its own database without cluster privileges.
\set ON_ERROR_STOP on
BEGIN;
DO $init$
DECLARE
    app_password text := btrim(pg_read_file('/run/secrets/bridge_password', 0, 1025), E' \r\n\t');
BEGIN
    IF current_database() <> 'bananafederation' OR current_user <> 'postgres' THEN
        RAISE EXCEPTION 'Expected the isolated BananaFederation bootstrap database';
    END IF;
    IF length(app_password) < 1 OR (pg_stat_file('/run/secrets/bridge_password')).size > 1024 THEN
        RAISE EXCEPTION 'Invalid bridge password file';
    END IF;
    EXECUTE format('CREATE ROLE bananafederation_user LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', app_password);
END;
$init$;
REVOKE ALL ON DATABASE bananafederation FROM PUBLIC;
GRANT CONNECT ON DATABASE bananafederation TO bananafederation_user;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO bananafederation_user;
COMMIT;
