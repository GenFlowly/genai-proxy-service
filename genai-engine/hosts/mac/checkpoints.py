"""LangGraph's checkpoints on the SQLite file."""
import sqlite3

from hosts.mac.threads import to_end


class _Cursor(sqlite3.Cursor):
    def executemany(self, sql, rows):
        self.execute("BEGIN IMMEDIATE")
        try:
            super().executemany(sql, rows)
            self.execute("COMMIT")
        except BaseException:
            if self.connection.in_transaction:
                self.execute("ROLLBACK")
            raise
        return self


class _Connection(sqlite3.Connection):
    def cursor(self, factory=_Cursor):
        return super().cursor(factory)

    def executemany(self, sql, rows):
        return self.cursor().executemany(sql, rows)

    def delete_thread(self, thread_id):
        """Both tables' rows in one transaction: what is left in only one of them belongs to no run that could remove it."""
        self.execute("BEGIN IMMEDIATE")
        try:
            for delete in ("DELETE FROM checkpoints WHERE thread_id = ?", "DELETE FROM writes WHERE thread_id = ?"):
                self.execute(delete, (thread_id,))
            self.execute("COMMIT")
        except BaseException:
            if self.in_transaction:
                self.execute("ROLLBACK")
            raise


# How the saver's connection is opened (aiosqlite.connect): a statement, or all of an executemany, is a transaction that begins and
# ends inside that one call. The saver commits in a call of its own, which the event loop has to make: a transaction open until
# then keeps the file locked for as long as the loop is held up, and for good when the loop itself waits for the file.
CONNECTION = {"isolation_level": None, "factory": _Connection}


def saver(conn, serde=None):
    """A saver on `conn` (opened with CONNECTION) with every call taken to its end: a read that is cancelled halfway, as
    a stopped run's may be, would leave its query open, and the connection's next write would fail."""
    # The Mac's own library: this module is imported without it too.
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    class Checkpoints(AsyncSqliteSaver):
        async def aget_tuple(self, config):
            return await to_end(super().aget_tuple(config))

        async def aput(self, config, checkpoint, metadata, new_versions):
            return await to_end(super().aput(config, checkpoint, metadata, new_versions))

        async def aput_writes(self, config, writes, task_id, task_path=""):
            await to_end(super().aput_writes(config, writes, task_id, task_path))

        async def adelete_thread(self, thread_id):
            await to_end(self._delete_thread(str(thread_id)))

        async def _delete_thread(self, thread_id):
            async with self.lock:
                await self.conn._execute(self.conn._conn.delete_thread, thread_id)

        async def aget_delta_channel_history(self, *, config, channels):
            return await to_end(super().aget_delta_channel_history(config=config, channels=channels))

    return Checkpoints(conn, serde=serde)
