-- What the writing and the searching role may do. handlers/index_schema_lambda.py runs it as rag_owner,
-- after ensure_schema(), on every deploy: each statement may be repeated.
-- Row level security is on, so a role needs a policy besides its grant.

GRANT USAGE ON SCHEMA rag TO rag_reader, rag_writer;
GRANT SELECT ON rag.rag_chunks TO rag_reader;
GRANT SELECT, INSERT, DELETE ON rag.rag_chunks TO rag_writer;

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_chunks' AND policyname = 'reads') THEN
        CREATE POLICY reads ON rag.rag_chunks FOR SELECT TO rag_reader USING (true);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'rag' AND tablename = 'rag_chunks' AND policyname = 'writes') THEN
        CREATE POLICY writes ON rag.rag_chunks TO rag_writer USING (true) WITH CHECK (true);
    END IF;
END
$$;
