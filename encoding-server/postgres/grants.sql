-- What the writing and the searching role may do. handlers/index_schema_lambda.py runs it as rag_owner,
-- after ensure_schema(), on every deploy: each statement may be repeated.
-- Row level security is on, so a role needs a policy besides its grant.

GRANT USAGE ON SCHEMA rag TO rag_reader, rag_writer;
GRANT SELECT ON rag.rag_chunks TO rag_reader;
GRANT SELECT, INSERT, DELETE ON rag.rag_chunks TO rag_writer;

-- When each stage's Lambdas signed in last: `who` is `worker` for the scheduled ones and `indexer`. The deploy reads it as
-- rag_reader, to know that its own stage is set up (genai-engine/deploy/index_switch.py), and the engine, to answer from no
-- other stage's words.
CREATE TABLE IF NOT EXISTS rag.rag_sign_ins (stage text, who text, at timestamptz NOT NULL, PRIMARY KEY (stage, who));
ALTER TABLE rag.rag_sign_ins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rag.rag_sign_ins FROM PUBLIC;
GRANT SELECT ON rag.rag_sign_ins TO rag_reader;
GRANT SELECT, INSERT, UPDATE ON rag.rag_sign_ins TO rag_writer;

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_chunks' AND policyname = 'reads') THEN
        CREATE POLICY reads ON rag.rag_chunks FOR SELECT TO rag_reader USING (true);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_chunks' AND policyname = 'writes') THEN
        CREATE POLICY writes ON rag.rag_chunks TO rag_writer USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_sign_ins' AND policyname = 'reads') THEN
        CREATE POLICY reads ON rag.rag_sign_ins FOR SELECT TO rag_reader USING (true);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_sign_ins' AND policyname = 'writes') THEN
        CREATE POLICY writes ON rag.rag_sign_ins TO rag_writer USING (true) WITH CHECK (true);
    END IF;
END
$$;
