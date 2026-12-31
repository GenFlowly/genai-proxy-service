# encoding-library: contract for the search and embedding library (Python)

Read the root `AGENTS.md` first, then `README.md` here: it says what the library is, what was
decided and why, and how to add a vendor, a store, a kind or a model. The library handles customers'
documents, their vendor keys and their indexes, on every host.

## Layout (`src/encoding_library/`)

- `core/`: the algorithms and the ports. `adapters/`: one module per vendor or store.
- `utils/`, `chunkers/`, `processors/`, `models/`: the earlier API. The Lambdas and the engine run on
  it until they move to `core/` (I-11 projects 2 to 5). Fix bugs there; add nothing.
- `observability/`: metrics and logging for every host, `secret_redaction.py` included.
- `tests/conformance/`: one suite per port.

## Rules for `core/` and `adapters/`

A rule without a test is held by review.

| Rule | Held by |
| -- | -- |
| No vendor's host, path, limit or request shape outside its adapter. `core/` names no vendor in code that runs, but for the local vendor `onnx`. Hosted models are listed in `adapters/dynamo_registry.py` only | review |
| Only `core/config.py` reads the environment. Everything else gets its values as constructor arguments | `tests/test_core_imports.py` |
| No driver is imported when a module is imported. Import it in the method that uses it | `tests/test_core_imports.py` |
| No text, query, key, DSN, customer id or item key in a log line or a metric label. Log counts and stable codes | `tests/test_core_metrics.py`, `test_no_text_key_or_id_reaches_a_log_line` in `tests/test_pipeline.py`, and the log tests of each adapter |
| Metrics go through `core/metrics.py`, with its names and its labels. Every public method of an adapter counts its call | `tests/test_core_metrics.py`, the conformance suite of the vector index |
| Every adapter passes the conformance suite of its port, unchanged. A new behaviour goes into the port's text, `adapters/memory.py` and the suite first | `tests/test_*_conformance.py`; `tests/test_adapters_conform.py` finds an adapter without one |
| The Mac's stack and the cloud's answer a search alike. Only near-ties of the vector stores may differ | `tests/test_stacks_agree.py` |
| Every read, write and delete is scoped by the partition. Only the queue's sweeps read across partitions | the conformance suites, `tests/test_search_hybrid.py`, `tests/test_search_grants.py` |
| Vendor calls go through a `Transport`, never through `httpx` or an SDK. `DirectTransport` stays https only, on the given hosts, with no redirects | semgrep `httpx-outside-safe-client`, `tests/test_safe_client.py` |
| A vendor gets opaque ids in place of ours, and its copy of a job is deleted once the vectors are stored | `tests/test_pipeline.py`, `tests/test_pipeline_voyage.py` |
| One customer's key is used for that customer's text only, and never shown to another vendor | `tests/test_pipeline.py` |
| Cloud indexes are written through the pipeline only (`ingest`, `delete`, `sweep`, `poll`, `embed_pending`), by the Lambdas. No host writes to an adapter beside it | review |
| The chunker's output does not change by a byte. A change means embedding every index again | `tests/test_chunk_recursive.py` |
| README.md stays true: its examples run, and its table holds every `RAG_*` variable with its default | `tests/test_readme_examples.py` |

- **A limit that a host may tune is an argument with one default.** Nothing that is configuration is
  written into the code. A vendor's own public address is a constant of its adapter.
- **Comments state constraints and invariants only.**
- **Tests are plain `unittest.TestCase` classes.** pytest only runs them. A test never calls a real
  vendor: it fakes the transport. A test that needs a service skips, with the reason, when its
  `RAG_TEST_*` variable is not set. In CI (`encoding-library-tests.yml`) a skip is a failure.

## Rules for the earlier API

- Keys: decrypt only through `utils/secrets_cache.py` (`kms_decrypt`) with the customer's encryption
  context. Never log or return a decrypted value. Keys sealed on a device open in `utils/sealed_keys.py`.
- Every call to a third party goes through `utils/retry.py`.
- A customer's own vector-database address is validated on write and on use: https only, allowlisted
  hosts, `secure=True`, never a private or link-local address.
  `encoding-server/services/vector_db_endpoints.py` does it for the Lambdas.

## Dependencies and release

- `core/` depends on `httpx` and `tiktoken` only. A driver is an extra in `pyproject.toml`, named after
  its adapter. The base list also holds what the earlier API needs, until no host installs the
  published package. The hosts pin exact versions in their lock files; the library keeps ranges.
- Everything in `src/` ships to every host: no scratch modules there.
- A push to `development` or `main` with a new `version` in `pyproject.toml` publishes it to PyPI
  (`publish-encoding-library.yml`), and a version that is there is never replaced. Raise it only when
  a host is to install what changed, with the host's lock file next; never upload by hand.
- `tiktoken_cache/` is what `core.chunk.recursive.export_encoding()` writes, held by
  `tests/test_tiktoken_cache.py`. Every host carries it.

## Commands

```sh
cd encoding-library
pip install -e '.[dev]'      # Python 3.12; the code also runs on 3.11 (the engine) and 3.13
pytest -q                    # README.md, section 6: the containers the store suites need
flake8 src tests --count --select=E9,F63,F7,F82,B019 --show-source --statistics
```

A change to a store adapter is done when its suite passed against the real service, not only the fake.
