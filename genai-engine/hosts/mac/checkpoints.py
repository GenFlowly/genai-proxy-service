"""LangGraph's checkpoints on the SQLite file."""
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

from hosts.mac.threads import to_end


class Checkpoints(AsyncSqliteSaver):
    """The saver, with every call taken to its end: one that is cancelled between its write and its commit,
    as a stopped run's may be, would keep the file locked for every other writer."""

    async def aget_tuple(self, config):
        return await to_end(super().aget_tuple(config))

    async def aput(self, config, checkpoint, metadata, new_versions):
        return await to_end(super().aput(config, checkpoint, metadata, new_versions))

    async def aput_writes(self, config, writes, task_id, task_path=""):
        await to_end(super().aput_writes(config, writes, task_id, task_path))

    async def adelete_thread(self, thread_id):
        await to_end(super().adelete_thread(thread_id))

    async def aget_delta_channel_history(self, *, config, channels):
        return await to_end(super().aget_delta_channel_history(config=config, channels=channels))
