-- The roles, the schema and the extension of the unified index's text store. The owner runs it by hand,
-- once per Supabase project, as `postgres` (README.md). Running it again changes nothing.
-- It sets no password: a statement with one would stay in the logs.

DO $$
BEGIN
    -- Owns the tables. Only handlers/index_schema_lambda.py signs in as it.
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rag_owner') THEN
        CREATE ROLE rag_owner LOGIN;
    END IF;
    -- The Lambdas that index, embed and delete.
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rag_writer') THEN
        CREATE ROLE rag_writer LOGIN;
    END IF;
    -- The engine's searches.
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rag_reader') THEN
        CREATE ROLE rag_reader LOGIN;
    END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO rag_owner;

-- Making a schema for another role takes a membership in it.
GRANT rag_owner TO CURRENT_USER;
CREATE SCHEMA IF NOT EXISTS rag AUTHORIZATION rag_owner;
REVOKE ALL ON SCHEMA rag FROM PUBLIC;
