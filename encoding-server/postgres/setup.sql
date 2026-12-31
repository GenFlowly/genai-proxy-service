-- The roles, the schema and the extension of the unified index's text store. make_setup.py puts the two roles' passwords
-- behind it, as hashes, and a person runs it as `postgres` (README.md). It may be run again.

DO $$
BEGIN
    -- The Lambdas: it owns the tables, and writes them.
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
GRANT USAGE ON SCHEMA extensions TO rag_writer;

-- Making a schema for another role takes a membership in it.
GRANT rag_writer TO CURRENT_USER;
CREATE SCHEMA IF NOT EXISTS rag;
ALTER SCHEMA rag OWNER TO rag_writer;
REVOKE ALL ON SCHEMA rag FROM PUBLIC;
