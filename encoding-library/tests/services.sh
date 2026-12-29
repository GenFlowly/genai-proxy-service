#!/usr/bin/env bash
# The services the library's tests need, in throwaway containers: Postgres 16,
# PgBouncer in front of it, DynamoDB Local and Milvus standalone. CI
# (encoding-library-tests.yml) and a developer's machine start the same ones.
#
#   eval "$(tests/services.sh up [suffix])"     starts them, waits, prints the RAG_TEST_* variables
#   tests/services.sh down [suffix]             removes them
#
# Every port is a free one of this machine's own address: nothing else is taken or reached.
set -euo pipefail

POSTGRES_IMAGE=postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93
PGBOUNCER_IMAGE=edoburu/pgbouncer:v1.26.2-p0@sha256:001ba8507c02529935f25116d7ca678b95a1112c7b1d8b682f6d986b8c76f28c
DYNAMODB_IMAGE=amazon/dynamodb-local:3.3.2@sha256:6ada631ec7aa5fc83446855eb17233e3dad184fec47477e8140c6c569cfe0c86
MILVUS_IMAGE=milvusdb/milvus:v2.6.28@sha256:1c0ca725606660bccb044061eaa8e55ff799e7c89d9283c77ee4b72f17fbc730
WAIT_SECONDS=180

command=${1:?usage: services.sh up|down [suffix]}
suffix=${2:-tests}
postgres=rag-postgres-$suffix pgbouncer=rag-pgbouncer-$suffix dynamodb=rag-dynamodb-$suffix milvus=rag-milvus-$suffix

address() { docker port "$1" "$2/tcp" | head -n 1; }

wait_for() {
  local name=$1 waited=0
  shift
  until "$@" >/dev/null 2>&1; do
    waited=$((waited + 1))
    if [ "$waited" -ge "$WAIT_SECONDS" ]; then
      echo "$name did not start in ${WAIT_SECONDS}s" >&2
      docker logs --tail 40 "$name" >&2 || true
      exit 1
    fi
    sleep 1
  done
}

case "$command" in
  up)
    # Nothing in it outlives the container, so nothing is flushed to a disk.
    docker run -d --name "$postgres" -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1::5432 -p 127.0.0.1::6432 \
      "$POSTGRES_IMAGE" -c fsync=off -c synchronous_commit=off -c full_page_writes=off >&2
    # On Postgres's own network address, so its port is published there. It lets in the users it has a password for.
    docker run -d --name "$pgbouncer" --network "container:$postgres" -e LISTEN_PORT=6432 -e DB_HOST=127.0.0.1 \
      -e DB_USER=postgres -e DB_PASSWORD=none -e AUTH_TYPE=trust -e POOL_MODE=transaction -e DEFAULT_POOL_SIZE=5 \
      "$PGBOUNCER_IMAGE" >&2
    docker run -d --name "$dynamodb" -p 127.0.0.1::8000 "$DYNAMODB_IMAGE" >&2
    docker run -d --name "$milvus" --security-opt seccomp:unconfined -e ETCD_USE_EMBED=true \
      -e ETCD_DATA_DIR=/var/lib/milvus/etcd -e COMMON_STORAGETYPE=local -e DEPLOY_MODE=STANDALONE \
      -p 127.0.0.1::19530 -p 127.0.0.1::9091 "$MILVUS_IMAGE" milvus run standalone >&2
    # Over TCP: the image's first start answers on its socket before it restarts for good.
    wait_for "$postgres" docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres
    # Two processes of the tests that make their first index at once would both create it, and one would fail.
    docker exec "$postgres" psql -q -h 127.0.0.1 -U postgres -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm' >&2
    wait_for "$pgbouncer" docker exec "$postgres" pg_isready -h 127.0.0.1 -p 6432 -U postgres
    wait_for "$dynamodb" curl -s -m 5 "http://$(address "$dynamodb" 8000)/"
    wait_for "$milvus" curl -fs -m 5 "http://$(address "$milvus" 9091)/healthz"
    echo "export RAG_TEST_POSTGRES_DSN=postgresql://postgres@$(address "$postgres" 5432)/postgres"
    echo "export RAG_TEST_PGBOUNCER_DSN=postgresql://postgres@$(address "$postgres" 6432)/postgres"
    echo "export RAG_TEST_DYNAMODB_ENDPOINT=http://$(address "$dynamodb" 8000)"
    echo "export RAG_TEST_MILVUS_URI=http://$(address "$milvus" 19530)"
    ;;
  down) docker rm -f -v "$pgbouncer" "$postgres" "$dynamodb" "$milvus" ;;
  *) echo "usage: services.sh up|down [suffix]" >&2; exit 2 ;;
esac
