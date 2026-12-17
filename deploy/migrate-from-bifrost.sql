-- Run as the Fluxer owner with the bridge stopped, before fluxer-bridge.sql.
\set ON_ERROR_STOP on
DO $$
BEGIN
    IF to_regnamespace('bifrost') IS NULL AND to_regrole('bifrost_bridge') IS NULL THEN
        RETURN;
    END IF;
    IF to_regnamespace('bifrost') IS NOT NULL THEN
        IF to_regnamespace('bananafederation') IS NOT NULL THEN
            RAISE EXCEPTION 'Both bridge schemas exist. Inspect them before continuing.';
        END IF;
        ALTER SCHEMA bifrost RENAME TO bananafederation;
    END IF;
    RAISE NOTICE 'No role changed. Keep BF_FLUXER_DB_USER=bifrost_bridge and pass -v bridge_role=bifrost_bridge to fluxer-bridge.sql, or rename the role yourself and update the login settings. Renaming clears an MD5 password.';
END
$$;
