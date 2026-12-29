"""Run by test_postgres_connections in a process of its own: an index whose
process forks while a connection is idle and another thread holds the lock."""
import gc
import os
import sys
import threading
import warnings

import text_fixtures as fx
from encoding_library.adapters.postgres_text import PostgresText


def backend(index) -> int:
    with index._connections.one() as conn:
        return conn.execute("SELECT pg_backend_pid()").fetchone()[0]


def child(index, parents: int) -> bool:
    """Calls of its own, on a connection of its own; then everything it holds goes, as at an exit."""
    if backend(index) == parents or index.count("p") != 0:
        return False
    index.close()
    del index
    gc.collect()
    return True


def main() -> int:
    warnings.simplefilter("ignore", DeprecationWarning)
    index = PostgresText.from_dsn(fx.postgres_dsn(), schema=sys.argv[1])
    index.count("p")
    parents = backend(index)
    held, done = threading.Event(), threading.Event()

    def hold():
        with index._connections._changed:
            held.set()
            done.wait(30)

    thread = threading.Thread(target=hold)
    thread.start()
    held.wait(10)
    pid = os.fork()
    if pid == 0:
        os._exit(0 if child(index, parents) else 1)
    _, status = os.waitpid(pid, 0)
    done.set()
    thread.join()
    if status != 0:
        print("the child failed", status)
        return 1
    if index.count("p") != 0 or backend(index) != parents:
        print("the parent lost its connection")
        return 1
    index.close()
    print("ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
