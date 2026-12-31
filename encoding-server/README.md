# encoding-server

The Lambdas that keep the search index of the cloud: for every item a customer saves (instructions, parts,
conversations, memories) they write its words to Postgres and its vectors to the customer's own vector database, and they
remove both when it is deleted. The engine (`genai-engine/`) searches what they write. There is no other index and no
other way to embed.

| Read | For |
| -- | -- |
| [postgres/README.md](postgres/README.md) | setting a stage's database up, once |
| [development.md](development.md#the-unified-index-the-write-path) | how it works, the runbook, the alerts, the metrics |
| [../encoding-library/README.md](../encoding-library/README.md) | the design, chunking, embedding, search |
| [AGENTS.md](AGENTS.md) | the rules for a change |

## The Lambdas

All run one image (`Dockerfile.index`), each with its own handler. `../encoding-server-cdk` makes them and their
queue; `../observability/grafana` has their alerts.

| Lambda, `encoding-service-<stage>-…` | Runs | Does |
| -- | -- | -- |
| `index-events-lambda` | for each event of the proxy | writes or removes what the event names |
| `index-sweep-lambda` | every 30 minutes | sends batch jobs to the vendors, has [failed events tried again](development.md#failed-events-come-back), and copies older vectors |
| `index-poll-lambda` | every 10 minutes | stores the results of the batch jobs |
| `index-embed-lambda` | every 5 minutes | makes the vectors that a save could not make at once |
| `index-status-lambda` | when the proxy asks | tells how a customer's items stand |
| `index-schema-lambda` | on a deploy | makes the tables |
| `index-heartbeat-lambda` | once a day | reads one row of each customer's vector database: Zilliz suspends a free cluster after 7 days without use |

An event carries ids and times, never a text (`services/index_events.py`). A customer's items are embedded with their own
key and kept in their own cluster. Without either they are found by their words only.

## Layout

```
handlers/          one module for each Lambda; sweep, poll and embed share index_workers_lambda.py
services/index_*   what the handlers wire together
services/vector_db_endpoints.py   which addresses of a customer's cluster are connected to
postgres/          the roles, the schema and how to set them up
scripts/           bind_kms_encryption_context.py, for a person to run by hand
tests/             unittest
```

## Local development

```bash
python3.12 -m venv .venv                     # the repository's .python-version
source .venv/bin/activate
pip install --require-hashes --no-deps -r requirements-index.lock.txt   # what the image has
pip install --no-deps -e ../encoding-library                            # edits to it apply at once
python -m unittest discover -s tests -t .
```

The tests need no AWS access. Those over a real Postgres and DynamoDB Local are skipped unless the two run; `AGENTS.md` has
the command.

## Deploy

A push to `development` or `main` runs `dev-encoding-server.yml` or `prod-encoding-server.yml`: the tests, the image, then the
stacks. A stage without its database deploys as well. The run then has a warning, and nothing is searched, recalled or
embedded on that stage until `postgres/README.md` is done.

The stacks of the earlier pipeline are for a person to delete: [the steps](development.md#the-stacks-of-the-earlier-pipeline).

The table `EmbeddingModelRegistry` (`modelType`, `modelName`; a row for each embedding model, with `dims` and `maxTokens`) is
older than these stacks and kept by none of them. A new AWS account needs it made by hand.
