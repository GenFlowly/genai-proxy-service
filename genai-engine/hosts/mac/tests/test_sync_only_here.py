"""How much of an account exists only on this Mac (UA-829): the number the window
that removes it shows. One test per way a row fails to reach the cloud, each
against the fake sync server, and what makes the answer "can't tell". Run with
`python -m unittest hosts.mac.tests.test_sync_only_here`."""
import asyncio
import dataclasses
import json
import shutil
import tempfile
import threading
import unittest
from unittest import mock

from hosts.mac import memory
from hosts.mac.sync import blobs as blob_sync
from hosts.mac.sync import only_here, rows, usage
from hosts.mac.tests import fake_sync_server, sandbox
from hosts.mac.tests.test_sync import P, RUNNER, THEIRS
from hosts.mac.tests.test_sync_blobs import PNG, key_for, ref
from hosts.mac.tests.test_sync_items import part_block, text
from hosts.mac.tests.test_sync_jobs import JobsHarness
from hosts.mac.tests.test_sync_settings import SERVER_ID, SettingsHarness
from turn_semantics.turn import PortTurnStore

load_tests = sandbox.whole_module(__name__)

MCP = "https://mcp.deepwiki.com/mcp"
DAY = "2026-12-24#llm#OPENAI#gpt-5"
# A code of the server's that no later pull settles.
NO = "SYNC_BAD_ROW"


class OnlyHereHarness(JobsHarness, SettingsHarness):
    """Every kind of row an account has, its files, its memories and its usage."""

    def __init__(self, test):
        import ports
        from hosts.mac.blobs import FolderBlobs

        super().__init__(test)
        self.folder = FolderBlobs(tempfile.mkdtemp(prefix="blobs"))
        test.addCleanup(shutil.rmtree, self.folder.root, True)
        ports.install("blobs", self.folder)
        self.storage.blobs = self.folder
        self.blob_sync = blob_sync.install(self.client)
        test.addCleanup(blob_sync.install, None)
        self.memories = memory.install(self.storage)
        test.addCleanup(memory.reset)
        self.turns = PortTurnStore(self.storage)

    def count(self):
        return only_here.count(self.storage, P)

    def file(self, data: bytes = PNG, partition: str = P) -> str:
        key = key_for(partition, f"file-{len(data)}")
        self.folder.write(key, data)
        return key

    def use(self, requests: int = 1) -> None:
        self.turns.add_usage(P, [{"key": DAY, "vendor": "OPENAI", "model": "gpt-5", "add": {"requestCount": requests}}])

    def refused_code(self, table: str, pk: str):
        return self.database.conn().execute("SELECT refused FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ?", (P, table, pk)).fetchone()[0]

    async def sync(self) -> None:
        await self.client.sync_now()
        await self.settle()

    def meanwhile(self, act) -> None:
        """`act` runs once, when the server has answered a push and the client hasn't taken the answer yet."""
        wire = self.client._wire
        push = wire.push

        async def answered(body):
            wire.push = push
            reply = await push(body)
            act()
            return reply

        wire.push = answered


class OnlyHereTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = OnlyHereHarness(self)

    async def asyncTearDown(self):
        await self.h.client.stop()

    def one_of_each(self) -> None:
        h = self.h
        chat = h.conversation("Chat", projectId=h.project())
        h.message(chat, "user", "look", attachments=[ref(h.file())])
        h.instruction("Analyst", [text("You are an analyst.")])
        h.part("Citations", "Cite sources.")
        h.agent()
        h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp")
        h.mac_server()
        h.preference("chat", chat)
        h.job()
        h.memories.create(P, {"text": "Prefers short answers", "kind": "CORE"})
        h.use()


class Waiting(OnlyHereTest):
    async def test_everything_counts_until_the_cloud_has_it_and_nothing_does_after(self):
        h = self.h
        self.one_of_each()
        self.assertEqual(h.count(), 13, "project, chat, message, file, instruction, part, agent, connector, server, preference, job, memory, usage")

        h.sign_in()
        await h.settle()
        self.assertEqual((h.status()["phase"], h.server.refusals), ("idle", []))
        self.assertEqual(h.count(), 0)

    async def test_an_account_that_isnt_the_one_in_use_is_counted_too(self):
        h = self.h
        h.sign_in()
        await h.settle()
        h.conversation("Written before the switch")
        h.sign_in(partition="cust-2")
        await h.settle()
        self.assertEqual(h.count(), 1)

    async def test_a_deletion_the_cloud_hasnt_heard_of_counts(self):
        h = self.h
        chat = h.conversation("Chat")
        h.sign_in()
        await h.settle()
        h.delete(chat)
        self.assertEqual(h.count(), 1)

    async def test_a_job_counts_once_whatever_of_it_waits(self):
        h = self.h
        job = h.job()
        await h.event(job, 1, {"type": "text", "text": "Looking"})
        await h.event(job, 2, {"type": "text", "text": "Found"})
        await h.finish(job, 3, {"finalAnswer": "Done.", "exitStatus": 0, "diff": "--- a\n+++ b\n"})
        self.assertEqual(h.count(), 1)

    async def test_a_mark_whose_row_is_gone_is_nothing(self):
        h = self.h
        h.state.mark(P, "Conversation", THEIRS)
        h.state.mark(P, "coding_job_events", "job_gone#1")
        h.state.mark(P, "Parts", THEIRS)
        self.assertEqual(h.count(), 0)


class Refused(OnlyHereTest):
    """Each kind the server refuses: counted, never tried again as it is, and taken once it changed."""

    async def refused(self, table: str, item_id: str, change) -> None:
        h = self.h
        h.server.refuse[(table, item_id)] = NO
        h.sign_in()
        await h.settle()
        refusals = [(r["table"], r["code"]) for r in h.server.refusals]
        self.assertEqual(refusals, [(table, NO)] + ([("pins", "SYNC_UNKNOWN_CONVERSATION")] if table == "conversations" else []))
        self.assertEqual((h.status()["phase"], h.status()["pendingCount"], h.status()["lastError"]), ("idle", 0, None),
                         "the status alone says all is well")
        self.assertEqual(h.count(), 1)

        pushes = len(h.server.pushes)
        await h.sync()
        self.assertFalse(any(table in p for p in h.server.pushes[pushes:]), "not tried again as it is")
        self.assertEqual(h.count(), 1)

        h.server.refuse.clear()
        h.clock.now += 1
        change()
        await h.sync()
        self.assertEqual(h.count(), 0)

    async def test_a_project(self):
        h = self.h
        project = h.project()
        await self.refused("projects", project, lambda: h.storage.update_item(
            P, "CustomerProjects", {"projectId": project}, {"name": "Site 2", "updatedAt": h.stamp()}))

    async def test_a_conversation(self):
        h = self.h
        chat = h.conversation("Chat")
        await self.refused("conversations", chat, lambda: h.edit(chat, title="Chat 2"))

    async def test_a_pin_is_its_conversations(self):
        h = self.h
        chat = h.conversation("Chat", pinnedAt=h.stamp())
        await self.refused("pins", chat, lambda: h.edit(chat, title="Chat 2"))

    async def test_a_message(self):
        h = self.h
        message = h.message(h.conversation("Chat"), "user", "look")
        await self.refused("messages", message, lambda: h.storage.update_item(
            P, "Message", {"messageId": message}, {"text": "look again"}))

    async def test_a_part(self):
        h = self.h
        part = h.part("Citations", "Cite sources.")
        await self.refused("parts", part, lambda: h.commit_part(part, "Cite every source."))

    async def test_an_instruction(self):
        from items import versions

        h = self.h
        instruction = h.instruction("Analyst", [text("You are an analyst.")])
        await self.refused("instructions", instruction, lambda: versions.commit(
            h.storage, P, "instructions", instruction, {"name": "Analyst", "blocks": [text("Be brief.")]}, author_id=P, reason=versions.COMMITTED))

    async def test_an_agent(self):
        from items import agents

        h = self.h
        agent = h.agent()
        await self.refused("agents", agent, lambda: agents.update_agent(h.storage, P, agent, {"name": "Fixer 2"}, author_id=P))

    async def test_a_connector(self):
        h = self.h
        h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp")
        await self.refused("connectors", "deepwiki", lambda: h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp", label="Wiki"))

    async def test_a_mac_run_server(self):
        h = self.h
        h.mac_server()
        await self.refused("localMcpServers", SERVER_ID, lambda: h.storage.update_item(
            P, "CustomerLocalMcpServers", {"serverId": SERVER_ID}, {"name": "Browser", "updatedAt": h.stamp()}))

    async def test_a_coding_preference(self):
        h = self.h
        project = h.project()
        h.preference("project", project)
        await self.refused("codingPreferences", f"project#{project}", lambda: h.preference("project", project, "read"))

    async def test_a_coding_job(self):
        h = self.h
        job = h.job()
        await h.event(job, 1, {"type": "text", "text": "Looking"})
        h.server.refuse[("jobs", job)] = NO
        h.sign_in()
        await h.settle()
        self.assertEqual((h.status()["pendingCount"], h.count()), (0, 1))

    async def test_a_deletion(self):
        h = self.h
        chat = h.conversation("Chat")
        h.sign_in()
        await h.settle()
        h.server.refuse[("tombstones", chat)] = NO
        h.delete(chat)
        await h.sync()
        self.assertEqual((h.status()["pendingCount"], h.count()), (0, 1))

    async def test_a_chat_refused_for_good_keeps_its_messages_with_it_until_it_is_taken(self):
        h = self.h
        chat = h.conversation("Chat")
        h.message(chat, "user", "look")
        h.server.refuse[("conversations", chat)] = NO
        h.sign_in()
        await h.settle()
        self.assertEqual([(r["table"], r["code"]) for r in h.server.refusals],
                         [("conversations", NO), ("pins", "SYNC_UNKNOWN_CONVERSATION"), ("messages", "SYNC_UNKNOWN_CONVERSATION")])
        self.assertEqual(h.count(), 2, "the chat and its message")
        self.assertEqual(h.refused_code("Conversation", chat), NO, "the chat's own refusal, not its pin's")
        h.server.refuse.clear()
        h.clock.now += 1
        h.edit(chat, title="Chat 2")
        await h.sync()
        self.assertEqual(h.count(), 0, "the message went once its chat was there")
        self.assertEqual([m["text"] for m in h.server.messages.values()], ["look"])

    async def test_a_chat_whose_id_another_account_has_stays_here_and_is_not_sent_again(self):
        """The server refuses it with its pin, its messages and its coding jobs, for good."""
        for code in ("SYNC_FORBIDDEN", "SYNC_UNKNOWN_CONVERSATION"):
            with self.subTest(code):
                h = OnlyHereHarness(self)
                self.addAsyncCleanup(h.client.stop)
                chat, mine = h.conversation("Theirs by its id"), h.conversation("Mine")
                asked = h.message(chat, "user", "asked")
                answered = h.message(chat, "assistant", "answered", previous=asked, sequence=2)
                job = h.job(conversationId=chat)
                await h.event(job, 1, {"type": "text", "text": "Looking"})
                for named in (("conversations", chat), ("pins", chat), ("messages", asked), ("messages", answered), ("jobs", job)):
                    h.server.refuse[named] = code
                h.sign_in()
                await h.settle()
                status = h.status()
                self.assertEqual((status["phase"], status["pendingCount"], status["lastError"], h.count()), ("idle", 0, None, 4),
                                 "the chat, its two messages and its job")
                self.assertEqual(list(h.server.conversations), [mine])
                self.assertEqual((h.row(chat)["title"], {m["text"] for m in h.storage.conversation_messages(P, chat)}), ("Theirs by its id", {"asked", "answered"}))
                pushes = len(h.server.pushes)
                h.clock.now += 1
                h.edit(mine, title="Mine too")
                h.message(mine, "user", "more")
                await h.sync()
                sent = [row["id"] for push in h.server.pushes[pushes:] for table in ("conversations", "pins", "messages") for row in push.get(table, [])]
                self.assertNotIn(chat, sent)
                self.assertFalse({asked, answered} & set(sent))
                self.assertFalse(any("jobs" in push for push in h.server.pushes[pushes:]))
                self.assertEqual((h.status()["pendingCount"], h.count()), (0, 4))

    async def test_whatever_the_code_a_row_refused_for_good_counts(self):
        """A role taken away since, an id another account has, a job by another account's id."""
        h = self.h
        part, instruction = h.part("Citations", "Cite sources."), h.instruction("Analyst", [text("You are an analyst.")])
        job, other_job, project = h.job(), h.job(), h.project()
        refused = {("parts", part): "SYNC_FORBIDDEN", ("instructions", instruction): "SYNC_FORBIDDEN", ("projects", project): "SYNC_FORBIDDEN",
                   ("jobs", job): "SYNC_BAD_ROW", ("jobs", other_job): "SYNC_UNKNOWN_CONVERSATION"}
        h.server.refuse.update(refused)
        h.sign_in()
        await h.settle()
        self.assertEqual({(r["table"], r["id"]): r["code"] for r in h.server.refusals}, refused)
        self.assertEqual((h.status()["phase"], h.status()["pendingCount"], h.count()), ("idle", 0, len(refused)))
        pushes = len(h.server.pushes)
        await h.sync()
        self.assertEqual((h.server.pushes[pushes:], h.count()), ([], len(refused)))

    async def test_a_row_too_large_for_any_push(self):
        h = self.h
        h.conversation("x" * (fake_sync_server.MAX_BYTES + 1))
        h.sign_in()
        await h.settle()
        self.assertEqual((h.server.conversations, h.status()["phase"], h.count()), ({}, "idle", 1))

    async def test_a_row_whose_id_the_server_wont_have(self):
        h = self.h
        h.conversation("Not a uuid", id="chat-1")
        h.sign_in()
        await h.settle()
        self.assertEqual((h.server.conversations, h.count()), ({}, 1))

    async def test_a_refusal_of_something_this_mac_didnt_send_makes_the_answer_unknown(self):
        h = self.h
        h.conversation("Chat")
        h.sign_in()
        push = h.client._wire.push

        async def and_another(body):
            reply = await push(body)
            reply.body["rejected"].append({"table": "somethingNew", "id": "1", "code": NO})
            return reply

        h.client._wire.push = and_another
        await h.settle()
        self.assertIsNone(h.count())


class BehindARefusedRow(OnlyHereTest):
    """What names a row the cloud never gets is only here too: sent once, and again when that one is there."""
    LARGE = "x" * (fake_sync_server.MAX_ROW_BYTES + 1)

    def sent(self, table: str) -> list[str]:
        return [row["id"] for push in self.h.server.pushes for row in push.get(table, [])]

    async def quiet(self, only_here: int) -> None:
        """Nothing is due, so many things are only here, and three more syncs send nothing."""
        h = self.h
        pushes = len(h.server.pushes)
        for _ in range(3):
            self.assertEqual((h.status()["phase"], h.status()["pendingCount"], h.status()["lastError"], h.count()), ("idle", 0, None, only_here))
            await h.sync()
        self.assertEqual(h.server.pushes[pushes:], [])

    async def test_a_message_too_large_and_the_ones_after_it(self):
        h = self.h
        chat, other = h.conversation("Long"), h.conversation("Other")
        thread = [h.message(chat, "user", self.LARGE)]
        for n in range(1, 4):
            thread.append(h.message(chat, "assistant" if n % 2 else "user", f"message {n}", previous=thread[-1], sequence=n))
        h.message(other, "user", "short")
        h.sign_in()
        await h.settle()
        self.assertEqual({(r["id"], r["code"]) for r in h.server.refusals}, {(thread[0], "SYNC_ROW_TOO_LARGE"), *((m, "SYNC_UNKNOWN_PARENT") for m in thread[1:])})
        self.assertEqual([m["text"] for m in h.server.messages.values()], ["short"], "the rest of the push goes")
        self.assertEqual(sorted(self.sent("messages")).count(thread[3]), 1)
        await self.quiet(4)

        h.clock.now += 1
        h.edit(chat, title="Long, renamed")
        thread.append(h.message(chat, "user", "one more", previous=thread[-1], sequence=4))
        await h.sync()
        self.assertEqual({m: self.sent("messages").count(m) for m in thread}, dict.fromkeys(thread, 1), "neither the chat's change nor the message after them sends one again")
        await self.quiet(5)

        pushes = len(h.server.pushes)
        h.storage.update_item(P, "Message", {"messageId": thread[0]}, {"text": "short now"})
        await h.sync()
        self.assertEqual([len(p["messages"]) for p in h.server.pushes[pushes:] if "messages" in p], [1, 4], "the ones behind it go together")
        self.assertEqual([m["id"] for m in h.server.messages.values() if m["conversationId"] == chat], thread)
        await self.quiet(0)

    async def test_an_instruction_whose_part_is_refused_and_the_one_whose_part_isnt(self):
        h = self.h
        part, fine = h.part("Too long", "Long."), h.part("Citations", "Cite sources.")
        h.server.refuse[("parts", part)] = "SYNC_ROW_TOO_LARGE"
        behind = h.instruction("Behind", [text("Intro."), part_block(part), part_block(fine)])
        h.instruction("Fine", [part_block(fine)])
        h.sign_in()
        await h.settle()
        self.assertEqual([(r["id"], r["code"]) for r in h.server.refusals], [(part, "SYNC_ROW_TOO_LARGE"), (behind, "SYNC_UNKNOWN_PART")])
        self.assertEqual([i["name"] for i in h.server.instructions.values()], ["Fine"])
        await self.quiet(2)
        h.server.refuse.clear()
        h.clock.now += 1
        h.commit_part(part, "Short now.")
        await h.sync()
        self.assertEqual(sorted(i["name"] for i in h.server.instructions.values()), ["Behind", "Fine"])
        await self.quiet(0)

    async def test_an_agent_whose_instruction_is_refused_its_chat_and_what_that_holds(self):
        from items import agents, versions

        h = self.h
        instruction = h.instruction("Analyst", [text("Long.")])
        h.server.refuse[("instructions", instruction)] = "SYNC_ROW_TOO_LARGE"
        agent = agents.create(h.storage, P, {"name": "Writer", "maxIterations": 3, "entryPoint": "a", "edges": '{"edges":[{"from":"a","to":"__end__"}]}',
                                             "nodes": [{"tempId": "a", "nodeType": "RESPONSE_GENERATOR", "name": "Step", "config": json.dumps(
                                                 {"instruction_id": instruction, "input_template": "{original_query}", "output_key": "generated_response"})}]}, author_id=P)["graphId"]
        h.server.refuse[("agents", agent)] = "SYNC_AGENT_INVALID"
        chat = h.conversation("Written", agentId=agent, space="build")
        h.message(chat, "user", "Write")
        h.preference("chat", chat)
        h.preference("agent", agent)
        h.sign_in()
        await h.settle()
        self.assertEqual({(r["table"], r["code"]) for r in h.server.refusals}, {
            ("instructions", "SYNC_ROW_TOO_LARGE"), ("agents", "SYNC_AGENT_INVALID"), ("conversations", "SYNC_UNKNOWN_AGENT"), ("pins", "SYNC_UNKNOWN_CONVERSATION"),
            ("messages", "SYNC_UNKNOWN_CONVERSATION"), ("codingPreferences", "CONVERSATION_NOT_FOUND"), ("codingPreferences", "AGENT_GRAPH_NOT_FOUND")})
        await self.quiet(6)
        h.server.refuse.clear()
        h.clock.now += 1
        versions.commit(h.storage, P, "instructions", instruction, {"name": "Analyst", "blocks": [text("Be brief.")]}, author_id=P, reason=versions.COMMITTED)
        await h.sync()
        self.assertEqual([m["text"] for m in h.server.messages.values()], ["Write"])
        self.assertEqual((len(h.server.agents), len(h.server.preferences)), (1, 2))
        await self.quiet(0)

    async def test_a_preference_whose_connector_or_project_is_refused(self):
        h = self.h
        project, other = h.project(), h.project("Other")
        h.mcp("deepwiki", MCP)
        h.preference("project", project)
        h.preference("project", other, servers=[{"kind": "connector", "id": "deepwiki"}])
        h.server.refuse.update({("projects", project): "SYNC_ROW_TOO_LARGE", ("connectors", "deepwiki"): "SYNC_ROW_TOO_LARGE"})
        h.sign_in()
        await h.settle()
        self.assertEqual({(r["table"], r["code"]) for r in h.server.refusals}, {
            ("projects", "SYNC_ROW_TOO_LARGE"), ("connectors", "SYNC_ROW_TOO_LARGE"), ("codingPreferences", "PROJECT_NOT_FOUND"), ("codingPreferences", "CODING_MCP_SERVER_NOT_FOUND")})
        await self.quiet(4)
        h.server.refuse.clear()
        h.clock.now += 1
        h.storage.update_item(P, "CustomerProjects", {"projectId": project}, {"name": "Site 2", "updatedAt": h.stamp()})
        h.mcp("deepwiki", MCP, label="Wiki")
        await h.sync()
        self.assertEqual(len(h.server.preferences), 2)
        await self.quiet(0)

    async def test_a_preference_whose_connector_was_refused_goes_once_the_cloud_has_all_it_names_from_elsewhere(self):
        h = self.h
        project, third, other = h.project(), h.project("Third"), h.project("Other")
        h.mcp("deepwiki", MCP)
        h.mac_server()
        h.preference("project", project, servers=[{"kind": "connector", "id": "deepwiki"}])
        h.preference("project", third, servers=[{"kind": "local", "id": SERVER_ID}])
        h.preference("project", other, servers=[{"kind": "connector", "id": "deepwiki"}, {"kind": "local", "id": SERVER_ID}])
        h.server.refuse.update({("connectors", "deepwiki"): "SYNC_ROW_TOO_LARGE", ("localMcpServers", SERVER_ID): "SYNC_ROW_TOO_LARGE"})
        h.sign_in()
        await h.settle()
        await self.quiet(5)
        h.clock.now += 1
        h.server.tools["deepwiki"] = {"name": "deepwiki", "provider": "mcp", "origin": "manual", "originRef": MCP, "url": MCP, "label": "", "credentialRef": "",
                                      "headers": {}, "tools": [{"name": "ask_question"}], "createdAt": h.stamp(), "updatedAt": h.stamp()}
        await h.sync()
        self.assertEqual([p["id"] for p in h.server.preferences.values()], [project], "the others name one the cloud lacks still")
        await self.quiet(3)
        h.clock.now += 1
        h.server.local_servers[SERVER_ID] = {"id": SERVER_ID, "name": "Playwright", "command": "npx", "args": [], "secretNames": [], "tools": [], "toolsReportedAt": None,
                                             "createdAt": h.stamp(), "updatedAt": h.stamp(), "devices": {}}
        await h.sync()
        self.assertEqual({p["id"] for p in h.server.preferences.values()}, {project, third, other})
        await self.quiet(0)

    async def test_a_preference_refused_for_want_of_a_connector_goes_though_the_run_that_brought_that_one_ended_early(self):
        h = self.h
        project = h.project()
        h.mcp("deepwiki", MCP)
        h.preference("project", project, servers=[{"kind": "connector", "id": "deepwiki"}])
        h.server.refuse[("connectors", "deepwiki")] = "SYNC_ROW_TOO_LARGE"
        h.sign_in()
        await h.settle()
        await self.quiet(2)
        h.clock.now += 1
        h.server.tools["deepwiki"] = {"name": "deepwiki", "provider": "mcp", "origin": "manual", "originRef": MCP, "url": MCP, "label": "", "credentialRef": "",
                                      "headers": {}, "tools": [{"name": "ask_question"}], "createdAt": h.stamp(), "updatedAt": h.stamp()}
        with mock.patch.object(rows, "page_brought", side_effect=RuntimeError("the app quit")) as ended:
            await h.sync()
        self.assertTrue(ended.called)
        self.assertEqual(h.server.preferences, {})
        await h.sync()
        self.assertEqual([p["id"] for p in h.server.preferences.values()], [project])
        await self.quiet(0)

    async def test_every_kind_of_row_that_is_too_large(self):
        h = self.h
        self.one_of_each()
        h.server.refuse[("jobs", h.storage.db.conn().execute("SELECT job_id FROM coding_jobs").fetchone()[0])] = "SYNC_ROW_TOO_LARGE"
        everything = h.count()
        with mock.patch.object(fake_sync_server, "MAX_ROW_BYTES", 10):
            h.sign_in()
            await h.settle()
            await h.sync()
            self.assertEqual({r["table"] for r in h.server.refusals if r["code"] == "SYNC_ROW_TOO_LARGE"}, {
                "projects", "conversations", "pins", "messages", "parts", "instructions", "agents", "connectors", "localMcpServers", "macKeys",
                "codingPreferences", "jobs", "memoryOps", "usage"})
            await self.quiet(everything - 1)  # the message's file has a place of its own there


class ARefusedEdit(OnlyHereTest):
    """An edit of an instruction the cloud has, refused there. The cloud's copy moves on by itself when a part changes."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        h = self.h
        self.cite, self.tone = h.part("Citations", "Cite sources."), h.part("Tone", "Be brief.")
        h.instruction("Analyst", [text("Intro."), part_block(self.cite), part_block(self.tone)])
        h.sign_in()
        await h.settle()
        self.cite, self.tone = (next(p["id"] for p in h.server.parts.values() if p["name"] == name) for name in ("Citations", "Tone"))
        self.instruction = next(iter(h.server.instructions))
        h.clock.now += 60
        await self.edit([text("Mine."), part_block(self.cite), part_block(self.tone)], refused=True)

    async def edit(self, blocks: list, refused: bool = False) -> None:
        from items import versions

        h = self.h
        h.server.refuse = {("instructions", self.instruction): NO} if refused else {}
        versions.commit(h.storage, P, "instructions", self.instruction, {"name": "Analyst", "blocks": blocks}, author_id=P, reason=versions.COMMITTED)
        await h.sync()
        h.clock.now += 60
        await self.is_only_here(int(refused))

    async def is_only_here(self, count: int) -> None:
        self.assertEqual((self.h.status()["phase"], self.h.status()["pendingCount"], self.h.count()), ("idle", 0, count))

    def here(self) -> str:
        return self.h.latest_instruction(self.instruction)["instructions"]

    async def test_stays_with_the_new_text_when_its_part_changes_on_the_website(self):
        h = self.h
        other = h.server.put_instruction(name="Other", blocks=[part_block(self.cite)])
        await h.sync()
        h.clock.now += 60
        for said in ("Cite every source.", "Cite them all."):
            h.server.put_part(id=self.cite, name="Citations", text=said)
            h.clock.now += 5
            await h.sync()
            pulled = h.latest_instruction(other["id"])
            self.assertEqual((pulled["instructions"], pulled["updatedAt"]), (said, other["updatedAt"]), "the cloud's own, with its time")
            self.assertEqual((h.server.text_of(self.instruction), self.here()), (f"Intro.\n\n{said}\n\nBe brief.", f"Mine.\n\n{said}\n\nBe brief."))
            await self.is_only_here(1)
            h.clock.now += 60
        await self.edit([text("Mine, shorter."), part_block(self.cite)])
        self.assertEqual((h.server.text_of(self.instruction), self.here()), ("Mine, shorter.\n\nCite them all.",) * 2)

    async def test_stays_with_the_text_of_a_part_that_was_deleted_on_the_website(self):
        h = self.h
        await self.edit([text("Mine, longer."), part_block(self.cite), part_block(self.tone)], refused=True)
        h.server.web_delete_part(self.cite)
        await h.sync()
        self.assertEqual((h.server.text_of(self.instruction), self.here()), ("Intro.\n\nCite sources.\n\nBe brief.", "Mine, longer.\n\nCite sources.\n\nBe brief."))
        self.assertEqual(json.loads(h.latest_instruction(self.instruction)["blocks"]),
                         [{"type": "text", "text": "Mine, longer.\n\nCite sources."}, {"type": "part", "partId": self.tone, "version": None}])
        self.assertEqual((h.followers(self.cite), h.followers(self.tone)), ([], [self.instruction]))
        await self.is_only_here(1)
        await self.edit([text("Mine, shorter."), part_block(self.tone)])
        self.assertEqual((h.server.text_of(self.instruction), self.here()), ("Mine, shorter.\n\nBe brief.",) * 2)

    async def test_a_part_only_the_edit_places_stays_a_part(self):
        h = self.h
        fresh = h.part("Fresh", "Say when.")
        await h.sync()
        fresh = next(p["id"] for p in h.server.parts.values() if p["clientId"] == fresh)
        await self.edit([text("Mine."), part_block(fresh)], refused=True)
        h.server.put_part(id=self.cite, name="Citations", text="Cite every source.")
        await h.sync()
        self.assertEqual((self.here(), h.followers(fresh)), ("Mine.\n\nSay when.", [self.instruction]))
        await self.is_only_here(1)

    async def test_a_part_the_edit_pins_stays_at_its_version(self):
        h = self.h
        await self.edit([text("Mine."), part_block(self.cite, 1)], refused=True)
        h.server.put_part(id=self.cite, name="Citations", text="Cite every source.")
        await h.sync()
        self.assertEqual(self.here(), "Mine.\n\nCite sources.")
        await self.is_only_here(1)

    async def test_a_later_edit_on_the_website_wins(self):
        h = self.h
        for blocks in ([text("Theirs."), part_block(self.cite)], [text("Intro."), part_block(self.cite)]):
            with self.subTest(blocks[0]["text"]):
                h.server.put_instruction(id=self.instruction, name="Analyst", blocks=blocks)
                await h.sync()
                self.assertEqual(self.here(), h.server.text_of(self.instruction))
                await self.is_only_here(0)
                await self.edit([text("Mine."), part_block(self.cite), part_block(self.tone)], refused=True)

    async def test_the_same_edit_on_the_website_settles_it(self):
        h = self.h
        h.server.put_instruction(id=self.instruction, name="Analyst", blocks=[text("Mine."), part_block(self.cite), part_block(self.tone)])
        await h.sync()
        self.assertEqual(self.here(), "Mine.\n\nCite sources.\n\nBe brief.")
        await self.is_only_here(0)

    async def test_an_edit_taken_back_here_is_settled_by_what_the_cloud_has(self):
        h = self.h
        await self.edit([text("Intro."), part_block(self.cite), part_block(self.tone)], refused=True)
        h.server.put_part(id=self.cite, name="Citations", text="Cite every source.")
        await h.sync()
        self.assertEqual(self.here(), h.server.text_of(self.instruction))
        await self.is_only_here(0)


class NeverSent(OnlyHereTest):
    """What no push has a place for."""

    async def test_a_message_of_another_role(self):
        h = self.h
        h.message(h.conversation("Chat"), "tool", "output")
        h.sign_in()
        await h.settle()
        self.assertEqual((h.status()["pendingCount"], h.count()), (0, 1))

    async def test_an_agent_whose_spec_wont_export(self):
        from items import agent_spec
        from items.common import Refused

        def export_spec(*_):
            raise Refused(400, "AGENT_NODES_EMPTY")

        h = self.h
        h.agent()
        self.addCleanup(setattr, agent_spec, "export_spec", agent_spec.export_spec)
        agent_spec.export_spec = export_spec
        h.sign_in()
        await h.settle()
        self.assertFalse(any("agents" in p for p in h.server.pushes))
        self.assertEqual((h.status()["pendingCount"], h.count()), (0, 1))

    async def test_a_change_made_here_to_an_agent_of_the_account(self):
        from items import agents

        h = self.h
        h.agent()
        h.sign_in()
        await h.settle()
        spec = next(iter(h.server.agents.values()))["spec"]
        theirs = h.server.put_agent({"spec": {**spec, "name": "From the web"}, "updatedAt": h.stamp(60)})
        await h.sync()
        self.assertEqual(h.count(), 0)
        agents.update_agent(h.storage, P, theirs["id"], {"name": "Renamed here"}, author_id=P)
        await h.sync()
        self.assertEqual(h.server.agents[theirs["id"]]["spec"]["name"], "From the web")
        self.assertEqual(h.count(), 1)

    async def test_a_draft(self):
        from items import versions

        h = self.h
        part = h.part("Citations", "Cite sources.")
        h.sign_in()
        await h.settle()
        part = h.part_ids()[0]
        self.assertEqual(h.count(), 0)
        versions._save_draft(h.storage, P, "parts", part, 1, {"name": "Citations", "text": "Cite every source."}, None)
        await h.sync()
        self.assertEqual(h.count(), 1)

    async def test_a_helper_until_an_agent_takes_it_along(self):
        from items import helpers

        h = self.h
        h.sign_in()
        await h.settle()
        helper = helpers.create(h.storage, P, {"name": "Researcher", "description": "Finds sources.", "prompt": "Find sources."})
        await h.sync()
        self.assertEqual((h.status()["pendingCount"], h.count()), (0, 1))

        agent = h.agent()
        row = h.storage.get_item(P, "CustomerGraphs", {"graphId": agent})
        node = {**row["nodes"][0], "nodeType": "LLM", "config": json.dumps({"helperIds": [helper["id"]]})}
        h.storage.put_item(P, "CustomerGraphs", {**row, "nodes": [node]})
        await h.sync()
        self.assertIn("Find sources.", json.dumps(next(iter(h.server.agents.values()))["spec"]))
        self.assertEqual(h.count(), 0)


class Files(OnlyHereTest):
    async def test_a_file_that_hasnt_gone_up_counts_though_its_message_has(self):
        h = self.h
        h.message(h.conversation("Photos"), "user", "look", attachments=[ref(h.file())])
        h.server.respond_s3 = lambda *_: (500, {})
        h.sign_in()
        await h.settle()
        self.assertEqual((len(h.server.messages), h.status()["pendingCount"], h.count()), (1, 0, 1))

        del h.server.respond_s3
        await h.sync()
        self.assertEqual((len(h.server.blobs), h.count()), (1, 0))

    async def test_one_too_large_to_go_counts_for_good(self):
        h = self.h
        h.blob_sync._max_blob_bytes = 10
        h.message(h.conversation("Photos"), "user", "look", attachments=[ref(h.file())])
        h.sign_in()
        await h.settle()
        await h.sync()
        self.assertEqual((h.server.blobs, h.count()), ({}, 1))

    async def test_an_attached_message_brings_its_file_into_the_count_at_once(self):
        h = self.h
        chat = h.conversation("Mine", partition="local")
        h.storage.put_item("local", "Message", {"messageId": THEIRS, "conversationId": chat, "role": "user", "text": "look", "sequence": 0,
                                                "createdAt": h.stamp(), "updatedAt": h.stamp(), "attachments": [ref(h.file(partition="local"))]})
        h.storage.attach_partition("local", P)
        self.assertEqual(h.count(), 3, "the chat, the message and its file")

    async def test_a_file_that_is_gone_from_this_mac_is_nothing(self):
        h = self.h
        key = h.file()
        h.message(h.conversation("Photos"), "user", "look", attachments=[ref(key)])
        h.folder.delete(key)
        self.assertEqual(h.count(), 2)


class MemoriesAndUsage(OnlyHereTest):
    async def test_a_memory_counts_until_its_operation_is_taken(self):
        h = self.h
        h.sign_in()
        await h.settle()
        mine = h.memories.create(P, {"text": "Prefers short answers", "kind": "CORE"})
        h.memories.edit(P, mine["memoryId"], {"text": "Prefers short replies", "baseVersion": 1})
        self.assertEqual(h.count(), 1, "two operations on one memory")
        await h.sync()
        self.assertEqual(h.count(), 0)

    async def test_a_refused_operation_leaves_its_memory_only_here_until_a_later_one_is_taken(self):
        h = self.h
        h.sign_in()
        await h.settle()
        mine = h.memories.create(P, {"text": "Prefers short answers", "kind": "CORE"})
        op = next(r["memoryId"] for r in h.storage.query(P, memory.TABLE, prefix=memory.OP))
        h.server.refuse[("memoryOps", op)] = NO
        await h.sync()
        self.assertEqual((h.server.memories, h.count()), ({}, 1))
        h.server.refuse.clear()
        h.memories.edit(P, mine["memoryId"], {"text": "Prefers short replies", "baseVersion": 1})
        h.server.put_memory("Prefers short answers", memory_id=mine["memoryId"])
        await h.sync()
        self.assertEqual(h.count(), 0)

    async def test_of_two_operations_on_a_memory_the_later_answer_stands(self):
        h = self.h
        h.sign_in()
        await h.settle()
        mine = h.memories.create(P, {"text": "Prefers short answers", "kind": "CORE"})
        first = {r["memoryId"] for r in h.storage.query(P, memory.TABLE, prefix=memory.OP)}
        h.memories.edit(P, mine["memoryId"], {"text": "Prefers short replies", "baseVersion": 1})
        second = next(r["memoryId"] for r in h.storage.query(P, memory.TABLE, prefix=memory.OP) if r["memoryId"] not in first)
        h.server.refuse[("memoryOps", second)] = NO
        await h.sync()
        self.assertEqual(h.server.memories[mine["memoryId"]]["text"], "Prefers short answers")
        self.assertEqual(h.count(), 1, "the text as it is here isn't in the cloud")

    async def test_a_lost_race_is_settled_by_the_pull(self):
        h = self.h
        h.sign_in()
        await h.settle()
        h.memories.create(P, {"text": "Prefers short answers", "kind": "CORE"})
        op = next(r["memoryId"] for r in h.storage.query(P, memory.TABLE, prefix=memory.OP))
        h.server.memory_changed.add(op)
        await h.sync()
        self.assertEqual(h.count(), 0)

    async def test_a_day_of_usage(self):
        h = self.h
        h.sign_in()
        await h.settle()
        h.use()
        self.assertEqual(h.count(), 1)
        await h.sync()
        self.assertEqual((h.server.usage_seq[RUNNER], h.count()), (1, 0))
        h.use()
        h.server.refuse[("usage", DAY)] = NO
        await h.sync()
        self.assertEqual((usage.waiting(h.storage, P), h.count()), ([], 1))


class WrittenDuringAPush(OnlyHereTest):
    """A row written again while its push is on its way goes with the next one: the answer was about the row as it was."""

    async def test_a_conversation(self):
        h = self.h
        chat = h.conversation("Chat")
        h.sign_in()
        h.meanwhile(lambda: h.edit(chat, at=1, title="Renamed meanwhile"))
        await h.settle()
        self.assertEqual((h.server.conversations[chat]["title"], h.count()), ("Renamed meanwhile", 0))

    async def test_one_that_was_refused(self):
        h = self.h
        chat = h.conversation("Chat")
        h.server.refuse[("conversations", chat)] = NO
        h.sign_in()

        def edited():
            h.server.refuse.clear()
            h.edit(chat, at=1, title="Renamed meanwhile")

        h.meanwhile(edited)
        await h.settle()
        self.assertEqual((h.server.conversations[chat]["title"], h.count()), ("Renamed meanwhile", 0))

    async def test_a_part_that_got_the_servers_id(self):
        h = self.h
        part = h.part("Citations", "Cite sources.")
        h.sign_in()

        def edited():
            h.clock.now += 1
            h.commit_part(part, "Cite every source.")

        h.meanwhile(edited)
        await h.settle()
        server_part = next(iter(h.server.parts.values()))
        self.assertEqual((server_part["versions"][-1]["text"], h.count()), ("Cite every source.", 0))

    async def test_a_connector_the_server_renamed(self):
        h = self.h
        h.server.put_tool("github")
        h.mcp("github", "https://api.githubcopilot.com/mcp/", label="GitHub")
        h.sign_in()

        def edited():
            h.clock.now += 1
            h.mcp("github", "https://api.githubcopilot.com/mcp/", label="Work GitHub")

        h.meanwhile(edited)
        await h.settle()
        self.assertEqual((h.connector("github_2")["label"], h.count()), ("Work GitHub", 0))
        self.assertEqual(h.server.tools["github_2"]["label"], "Work GitHub")


class NotOurAnswer(OnlyHereTest):
    async def test_a_200_that_isnt_our_apis_takes_nothing(self):
        h = self.h
        h.conversation("Chat")
        for body in (None, {}, {"rejected": None}):
            with self.subTest(body=body):
                h.sign_in()
                push = h.client._wire.push

                async def portal(sent, answer=body):
                    return dataclasses.replace(await push(sent), body=answer)

                h.client._wire.push = portal
                await h.settle()
                self.assertEqual((h.status()["phase"], h.count()), ("backoff", 1))


class CantTell(OnlyHereTest):
    async def test_an_error_is_no_number(self):
        h = self.h
        h.conversation("Chat")
        self.assertEqual(only_here.answer(h.storage, P), 1)
        h.state.db.conn().execute("DROP TABLE blob_sync")
        with self.assertLogs(only_here.logger, "WARNING"):
            self.assertIsNone(only_here.answer(h.storage, P))


class Leaving(OnlyHereTest):
    async def test_a_removal_waits_for_the_pull_in_flight_and_nothing_comes_down_after_it(self):
        from hosts.mac.sync import rows

        h = self.h
        h.server.put_conversation({"id": THEIRS, "title": "From the web", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        writing, go_on = threading.Event(), threading.Event()
        apply_page = rows.apply_page

        def slow(*args):
            writing.set()
            go_on.wait(10)
            return apply_page(*args)

        rows.apply_page = slow
        self.addCleanup(setattr, rows, "apply_page", apply_page)
        h.sign_in()
        await asyncio.to_thread(writing.wait, 10)

        async def removal():
            async with h.client.leaving(P):
                self.assertIsNotNone(h.row(THEIRS), "the write in flight landed before, not after")
                h.storage.remove_partition(P, delete_workflows=lambda ids: None)

        leaving = asyncio.ensure_future(removal())
        await asyncio.sleep(0.05)
        self.assertFalse(leaving.done(), "the page being written is waited for")
        go_on.set()
        await leaving
        await h.settle()
        self.assertIsNone(h.row(THEIRS))
        self.assertEqual(h.status()["phase"], "signedOut")

    async def test_another_accounts_sync_goes_on(self):
        h = self.h
        chat = h.conversation("Chat")
        h.sign_in()
        async with h.client.leaving("cust-2"):
            pass
        await h.settle()
        self.assertIn(chat, h.server.conversations)


class Attached(OnlyHereTest):
    async def test_what_this_mac_deleted_before_isnt_deleted_from_the_account(self):
        from items import connectors

        h = self.h
        h.mcp("github", "https://api.githubcopilot.com/mcp/", label="GitHub")
        h.sign_in()
        await h.settle()
        h.mcp("github", "https://elsewhere.example.com/mcp", label="Elsewhere", partition="local")
        connectors.delete(h.storage, "local", "github")

        h.storage.attach_partition("local", P)
        await h.sync()

        self.assertEqual([c["ref"] for c in h.connectors()], ["https://api.githubcopilot.com/mcp/"])
        self.assertIn("api.githubcopilot.com", json.dumps(h.server.settings()))
        self.assertEqual(h.count(), 0)


if __name__ == "__main__":
    unittest.main()
