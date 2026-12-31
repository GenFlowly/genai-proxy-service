-- What the searching role may do, and the table of the sign-ins. handlers/index_schema_lambda.py runs it as rag_writer,
-- which owns all of it, after ensure_schema(), on every deploy: each statement may be repeated.
-- Row level security is on, so a role that is not the owner needs a policy besides its grant.

GRANT USAGE ON SCHEMA rag TO rag_reader;
GRANT SELECT ON rag.rag_chunks TO rag_reader;

-- When each stage's scheduled Lambdas (`who` is `worker`) wrote here last. The engine reads it, to answer from no other
-- stage's words (genai-engine/ports/cloud/rag.py).
CREATE TABLE IF NOT EXISTS rag.rag_sign_ins (stage text, who text, at timestamptz NOT NULL, PRIMARY KEY (stage, who));
ALTER TABLE rag.rag_sign_ins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rag.rag_sign_ins FROM PUBLIC;
GRANT SELECT ON rag.rag_sign_ins TO rag_reader;

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_chunks' AND policyname = 'reads') THEN
        CREATE POLICY reads ON rag.rag_chunks FOR SELECT TO rag_reader USING (true);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_sign_ins' AND policyname = 'reads') THEN
        CREATE POLICY reads ON rag.rag_sign_ins FOR SELECT TO rag_reader USING (true);
    END IF;
END
$$;
