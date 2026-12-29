# encoding-server and encoding-library: contract for the ingestion pipeline (Python)

Read the root `AGENTS.md` first. The Lambdas here read customers' documents, emails and notes,
embed them with the customer's key and write vectors to the customer's vector database. This
file also covers `encoding-library/` (the Lambdas and the Mac's engine install it from PyPI as
`genflowly-encoding-library`, the cloud's engine from the checkout). `development.md` is the developer guide.

## Layout

- `handlers/*_lambda.py`: one Lambda each (ingest notes/email, trigger, parse and chunk, create and
  store, store embeddings, Voyage batches, collections, purge, heartbeat).
- `services/authorization_service.py`: maps the API Gateway JWT `sub`
  (`requestContext.authorizer.jwt.claims.sub`) to the customer id. That is the only source of the
  customer id for an API request.
- `services/content_source.py`: pipeline payloads carry ids, never document text (`_POINTER_FIELDS`).
- `encoding-library/src/encoding_library/`: `utils/vector_db.py` (Milvus/Zilliz client),
  `utils/secrets_cache.py` (`kms_decrypt`), `utils/sealed_keys.py`, `observability/secret_redaction.py`.

## Rules

- Identity: the customer id comes from the authorizer claims (API) or from the record the pipeline
  wrote under that id (SQS, Step Functions); never from a field the caller sent.
- Queue and state-machine payloads carry ids only: no text, no email bodies, no keys
  (root rule 6). Logs name ids and counts, never content.
- Keys: decrypt only through `secrets_cache.kms_decrypt` with the customer's encryption context;
  never log or return a decrypted value.
- Outbound: vendor calls go to literal URLs (Voyage). A customer-supplied endpoint (vector DB) is
  validated on write and on use: https only, allowlisted hosts, `secure=True`; never connect to a
  private or link-local address. Semgrep `httpx-outside-safe-client` covers `httpx` here too.
- Dependencies: the Dockerfiles install a lock file; the target is
  `pip install --require-hashes --no-deps -r <lock>` from locks compiled with hashes (semgrep
  `pip-install-without-hashes`). A new dependency goes in the `.txt` and its compiled `.lock.txt`
  in the same change.
- The library is published from CI only (`publish-encoding-library.yml`); never `twine upload` by
  hand, and never ship scratch modules in `src/` (everything there is published).

## Commands

```sh
# encoding-server, in a venv built from the lock file
python -m unittest discover -s tests -t .
flake8 . --count --select=E9,F63,F7,F82,B019 --show-source --statistics
# encoding-library
pip install -e .[dev]
pytest                      # CI's runner; new tests are plain unittest.TestCase classes
```

Both packages' tests import `tools/testing/offline.py` first: it takes the shell's AWS login away
and fails a test that asks for another machine's address. Give the call a stand-in; never lift
the guard.
