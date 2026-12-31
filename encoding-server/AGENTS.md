# encoding-server and encoding-library: contract for the search index's Lambdas (Python)

Read the root `AGENTS.md` first. The Lambdas here read what customers save, write its words to
Postgres, embed it with the customer's key and write the vectors to the customer's vector database. This
file also covers `encoding-library/` (the Lambdas and the engine, in the cloud and
on the Mac, take it from the checkout). `development.md` is the developer guide.

## Layout

- `handlers/index_*_lambda.py`, `services/index_*.py`: the unified index's write path, the only way anything is
  embedded in the cloud. They only wire the library's core up: what they wire, and the rules, are in "The unified
  index" below.
- `handlers/zilliz_heartbeat_lambda.py`: once a day, one row of each customer's cluster.
- `encoding-library/src/encoding_library/`: `utils/vector_db.py` (Milvus/Zilliz client),
  `utils/secrets_cache.py` (`kms_decrypt`), `utils/sealed_keys.py`, `observability/secret_redaction.py`.

## Rules

- Identity: the customer id comes from the event, which only the proxy, the indexer and the sweep may send
  ("The unified index" below); there is no API here.
- Queue payloads carry ids only: no text, no keys (root rule 6). Logs name ids and counts, never content.
- Keys: decrypt only through `secrets_cache.kms_decrypt` with the customer's encryption context;
  never log or return a decrypted value.
- Outbound: vendor calls go to literal URLs (Voyage). A customer-supplied endpoint (vector DB) is
  validated on write and on use: https only, allowlisted hosts, `secure=True`; never connect to a
  private or link-local address. Semgrep `httpx-outside-safe-client` covers `httpx` here too.
- Dependencies: the Dockerfile installs a hash-pinned lock with
  `pip install --require-hashes --no-deps -r <lock>` (semgrep `pip-install-without-hashes`). A new
  dependency goes in the `.txt`, or the library's extra it belongs to, and the compiled `.lock.txt`
  in the same change; the lock's header has the command.
- The library is installed by path, `--no-index --no-build-isolation --no-deps`, and a requirement
  names the folder (`../encoding-library[zilliz]`), never the distribution:
  `python3 tools/ci/check-installs.py .` checks it. `development.md`, "The shared library", has the rest.
- The image builds from the repository's root, and copies each module by its name; a new source folder needs its
  line in the root `.dockerignore`.
- The library is published, for the Mac's engine, from CI only (`publish-encoding-library.yml`); never `twine upload` by
  hand, and never ship scratch modules in `src/` (everything there is published).

## The unified index

- `services/index_events.py` is the one definition of an event; `tests/fixtures/index_events.json` has an
  example of each, which the proxy's tests read too. An event carries ids and times. A new field is a new
  version.
- The indexer believes an event's customer id because only the proxy, the indexer and the sweep may send to the queue
  (`encoding-server-cdk/lib/index-data-stack.ts`). Every read and write is made with that id.
- The record in DynamoDB decides. A read that fails raises, and the event is tried again; only a record
  that is not there means "deleted".
- Every deletion has a second pass 15 minutes later (`services/index_deletes.py`), for what a killed Lambda
  left. It removes only what has no record any more. Never send the first pass again in its place: that takes
  what the customer saved or restored since.
- A customer's vectors can be in two clusters. What deletes goes through `index_customers.CustomerVectors`, which
  clears each and raises for one it did not reach. "Not configured" is an answer only for a row that names none.
- `services/index_returns.py` sends failed events again, until they are 14 days old. So every action takes an event that is
  late, or comes twice.
- `services/index_progress.py` tells the proxy when a customer's keys may go. A part is taken off when it is done,
  never when it is given up.
- A new index handler imports `services/index_aws.py` before anything of the library, or its AWS calls can outlast it.
- `services/index_customers.may_embed` is the only place that decides whether text may go to a vendor. It
  raises when it cannot tell. Never give it a default.
- The Postgres address is read from Secrets Manager at run time (`services/index_text.py`), never from the
  environment. The tables are made by `handlers/index_schema_lambda.py` on a deploy, never by a request.
- Logs and metrics name codes: never a customer, an item, a word or an exception's message.
- A new call to AWS goes into `tests/fixtures/index_aws_calls.json` first; the tests here and the roles in
  `encoding-server-cdk` are held to it.

## Commands

```sh
# encoding-server, in a venv built from requirements-index.lock.txt and ../encoding-library
python -m unittest discover -s tests -t .
flake8 . --count --select=E9,F63,F7,F82,B019 --show-source --statistics
# the same, over real stores
eval "$(../encoding-library/tests/services.sh up)"
PYTHONPATH=../encoding-library/src RAG_REQUIRE_SERVICES=1 AWS_DEFAULT_REGION=us-east-1 \
  python -m unittest discover -s tests -t . -p 'test_index*.py'
../encoding-library/tests/services.sh down
# encoding-library
pip install -e .[dev]
pytest                      # CI's runner; new tests are plain unittest.TestCase classes
# an image, from the repository's root
docker build -f encoding-server/Dockerfile.index .
```

Both packages' tests import `tools/testing/offline.py` first: it takes the shell's AWS login away
and fails a test that asks for another machine's address. Give the call a stand-in; never lift
the guard.
