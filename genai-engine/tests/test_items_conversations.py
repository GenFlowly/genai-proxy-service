"""The item layer's conversations, messages and projects (engine/items, UA-611)
against the storage port in memory. The cases are the proxy's own
(ConversationHistoryMergeTest, ConversationForkTest, ConversationPinTest,
ConversationProjectTest, ConversationDeleteTest, ConversationSpaceTest,
ConversationListingPageTest, ProjectServiceTest, ProjectSpaceTest), so the
engine answers as the proxy does.

Run with `python -m unittest tests.test_items_conversations`.
"""
import json
import unittest
from unittest.mock import patch

from items import common, conversations, messages, projects
from items.common import Refused
from tests.items_support import MemoryStorage

ME = "cust-1"


def user(mid, text, seq, prev="", created="2026-01-01T00:00:00Z", **extra):
    return {"messageId": mid, "conversationId": "c1", "role": "user", "text": text, "sequence": seq,
            "previousMessageId": prev, "createdAt": created, "instructionId": "inst-1", "instructionVersion": "2",
            "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-4o"}], **extra}


def reply(mid, text, seq, vendor="OPENAI", model="gpt-4o", prev="", **extra):
    return {"messageId": mid, "conversationId": "c1", "role": "assistant", "text": text, "sequence": seq,
            "previousMessageId": prev, "createdAt": f"2026-01-01T00:00:{seq:02d}Z",
            "aiConfig": [{"aiVendor": vendor, "model": model}], **extra}


class _Store(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStorage()

    def conversation(self, cid="c1", **fields):
        row = {"conversationId": cid, "client": "REACT_APP", "title": "My chat", "createdAt": "2026-01-01T00:00:00Z",
               "updatedAt": "2026-01-01T00:00:00Z", **fields}
        self.store.put_item(ME, "Conversation", row)
        return row

    def messages(self, rows, cid="c1"):
        for row in rows:
            self.store.put_item(ME, "Message", {**row, "conversationId": cid})

    def refused(self, fn, *args, **kwargs) -> Refused:
        with self.assertRaises(Refused) as caught:
            fn(*args, **kwargs)
        return caught.exception


class HistoryTest(_Store):
    def test_single_turn_maps_to_one_pair_with_response_metadata(self):
        self.conversation()
        self.messages([user("u1", "hello", 1), reply("a1", "hi there", 2, prev="u1", inputTokens=10, outputTokens=20,
                                                     totalTokens=30, costUsd=0.25)])
        result = conversations.history(self.store, ME, "c1")
        self.assertEqual((result["role"], result["title"], result["space"]), ("OWNER", "My chat", "chat"))
        [pair] = result["promptAndResponseList"]
        self.assertEqual(pair["prompt"], {"instructionId": "inst-1", "instructionVersion": "2", "prompt": "hello",
                                          "attachments": []})
        self.assertEqual(pair["promptCreatedAt"], "2026-01-01T00:00:00Z")
        self.assertEqual(pair["promptMessageId"], "u1")
        [resp] = pair["responses"]
        self.assertEqual((resp["text"], resp["aiVendor"], resp["model"], resp["messageId"]),
                         ("hi there", "OPENAI", "gpt-4o", "a1"))
        self.assertEqual((resp["inputTokens"], resp["outputTokens"], resp["totalTokens"]), (10, 20, 30))
        self.assertFalse(resp["inFlight"])
        self.assertIsNone(resp["usageByModel"])
        self.assertEqual(set(resp), {"text", "aiVendor", "model", "conversationId", "messageId", "inFlight", "runId",
                                     "inputTokens", "outputTokens", "totalTokens", "tokensReadFromCache",
                                     "reasoningTokens", "costUsd", "reasoningCostUsd", "usageByModel", "stopReason",
                                     "error", "activity", "toolCalls", "webSources", "learnedFacts",
                                     "generatedAttachments"})
        self.assertEqual(result["vendorTotals"], [{"aiVendor": "OPENAI", "inputTokens": 10, "outputTokens": 20,
                                                   "totalTokens": 30, "tokensReadFromCache": 0, "reasoningTokens": 0,
                                                   "costUsd": 0.25, "reasoningCostUsd": None}])

    def test_parallel_per_vendor_duplicate_user_messages_merge_into_one_pair_keeping_first_createdAt(self):
        self.conversation()
        self.messages([user("u1", "same prompt", 1, created="T-first"),
                       reply("a1", "openai answer", 2, prev="u1"),
                       user("u2", "same prompt", 3, prev="u1", created="T-second"),
                       reply("a2", "claude answer", 4, "CLAUDE", "claude-sonnet", prev="u2")])
        [pair] = conversations.history(self.store, ME, "c1")["promptAndResponseList"]
        self.assertEqual(pair["promptCreatedAt"], "T-first")
        self.assertEqual([r["text"] for r in pair["responses"]], ["openai answer", "claude answer"])

    def test_chained_duplicates_keep_merging_into_the_same_turn(self):
        self.conversation()
        self.messages([user("u1", "p", 1), reply("a1", "r1", 2, prev="u1"), user("u2", "p", 3, prev="u1"),
                       reply("a2", "r2", 4, prev="u2"), user("u3", "p", 5, prev="u2"), reply("a3", "r3", 6, prev="u3")])
        [pair] = conversations.history(self.store, ME, "c1")["promptAndResponseList"]
        self.assertEqual([r["text"] for r in pair["responses"]], ["r1", "r2", "r3"])

    def test_distinct_prompts_stay_separate_pairs_and_the_same_text_without_a_chain_is_not_merged(self):
        self.conversation()
        self.messages([user("u1", "first question", 1), reply("a1", "first answer", 2, prev="u1"),
                       user("u2", "first question", 3, prev="a1"), reply("a2", "again", 4, prev="u2")])
        pairs = conversations.history(self.store, ME, "c1")["promptAndResponseList"]
        self.assertEqual([p["promptMessageId"] for p in pairs], ["u1", "u2"])

    def test_consecutive_assistant_messages_after_one_user_all_join_that_turn(self):
        self.conversation()
        self.messages([user("u1", "q", 1), reply("a1", "x", 2, prev="u1"), reply("a2", "y", 3, prev="u1")])
        [pair] = conversations.history(self.store, ME, "c1")["promptAndResponseList"]
        self.assertEqual([r["messageId"] for r in pair["responses"]], ["a1", "a2"])

    def test_each_pair_carries_the_sender_the_host_names(self):
        self.conversation()
        self.messages([user("u1", "q", 1)])
        sender = {"customerId": ME, "name": "Ana", "picture": None}
        [pair] = conversations.history(self.store, ME, "c1", sender=sender)["promptAndResponseList"]
        self.assertEqual(pair["sender"], sender)

    def test_a_failed_reply_comes_back_with_its_error_and_a_vendor_errors_detail_is_dropped(self):
        self.conversation()
        error = {"error": "The vendor refused", "code": "TURN_VENDOR_AUTH", "detail": "key sk-...abcd invalid"}
        activity = [{"type": "step.failed", "error_code": "TURN_VENDOR_AUTH", "error_detail": "sk-...abcd"},
                    {"type": "step.failed", "error_code": "OTHER", "error_detail": "kept"}]
        self.messages([user("u1", "q", 1), reply("a1", "", 2, prev="u1", errorJson=json.dumps(error),
                                                 activityJson=json.dumps(activity))])
        [resp] = conversations.history(self.store, ME, "c1")["promptAndResponseList"][0]["responses"]
        self.assertEqual(resp["error"], {"error": "The vendor refused", "code": "TURN_VENDOR_AUTH"})
        self.assertEqual(resp["activity"], [{"type": "step.failed", "error_code": "TURN_VENDOR_AUTH"},
                                            {"type": "step.failed", "error_code": "OTHER", "error_detail": "kept"}])

    def test_a_reply_that_didnt_fail_has_no_error(self):
        self.conversation()
        self.messages([user("u1", "q", 1), reply("a1", "fine", 2, prev="u1")])
        [resp] = conversations.history(self.store, ME, "c1")["promptAndResponseList"][0]["responses"]
        self.assertIsNone(resp["error"])

    def test_a_run_still_generating_adds_its_placeholder_once_and_names_itself(self):
        entry = "\u001f".join(("r-2", "run_1", "CLAUDE", "claude-x"))
        landed = "\u001f".join(("a1", "run_0", "OPENAI", "gpt-4o"))
        self.conversation(pendingRuns=[landed, entry])
        self.messages([user("u1", "q", 1), reply("a1", "done", 2, prev="u1")])
        result = conversations.history(self.store, ME, "c1")
        responses = result["promptAndResponseList"][0]["responses"]
        self.assertEqual([r["messageId"] for r in responses], ["a1", "r-2"])
        self.assertEqual((responses[1]["inFlight"], responses[1]["runId"], responses[1]["aiVendor"]),
                         (True, "run_1", "CLAUDE"))
        self.assertEqual(result["pendingRunId"], "run_0")

    def test_attachments_and_usage_by_model_and_web_sources_read_back(self):
        self.conversation()
        attachment = {"attachmentId": "at1", "s3Key": f"{ME}/c1/a.png", "mediaType": "image/png"}
        shares = [{"aiVendor": "OPENAI", "model": "gpt-4o", "inputTokens": 5, "costUsd": 0.1},
                  {"aiVendor": "CLAUDE", "model": "c", "outputTokens": 2}]
        self.messages([user("u1", "q", 1, attachments=[attachment]),
                       reply("a1", "r", 2, prev="u1", usageByModelJson=json.dumps(shares),
                             webSourcesJson=json.dumps([{"index": 1, "url": "https://example.test"}]),
                             attachments=[{**attachment, "attachmentId": "g1", "filename": "out.pdf"}])])
        [pair] = conversations.history(self.store, ME, "c1")["promptAndResponseList"]
        self.assertEqual(pair["prompt"]["attachments"], [{**attachment, "filename": None}])
        resp = pair["responses"][0]
        self.assertEqual(resp["usageByModel"][1], {"aiVendor": "CLAUDE", "model": "c", "inputTokens": 0,
                                                   "outputTokens": 2, "tokensReadFromCache": 0, "costUsd": None})
        self.assertEqual(resp["webSources"], [{"index": 1, "url": "https://example.test"}])
        self.assertEqual(resp["generatedAttachments"][0]["filename"], "out.pdf")

    def test_no_conversation_is_access_denied_and_no_id_is_a_missing_parameter(self):
        self.assertEqual((self.refused(conversations.history, self.store, ME, "nope").status, "ACCESS_DENIED"),
                         (403, "ACCESS_DENIED"))
        self.assertEqual(self.refused(conversations.history, self.store, ME, None).body(),
                         {"code": "MISSING_PARAMETER", "params": {"name": "conversationId"}})

    def test_another_partitions_conversation_is_not_readable(self):
        self.store.put_item("cust-2", "Conversation", {"conversationId": "c9", "title": "theirs"})
        self.assertEqual(self.refused(conversations.history, self.store, ME, "c9").code, "ACCESS_DENIED")

    def test_build_history_says_its_space(self):
        self.conversation(space="build")
        self.assertEqual(conversations.history(self.store, ME, "c1")["space"], "build")


class ForkTest(_Store):
    def setUp(self):
        super().setUp()
        self.conversation(title="Plans", projectId="p1", pinnedAt="2026-01-02T00:00:00Z")
        self.messages([user("u1", "q1", 1), reply("a1", "r1", 2, prev="u1"), user("u2", "q2", 3, prev="a1"),
                       reply("a2", "r2", 4, prev="u2")])

    def test_fork_copies_everything_up_to_and_including_the_fork_point_with_fresh_remapped_ids(self):
        result = conversations.fork(self.store, ME, "c1", "a1")
        copies = messages.ordered(self.store.conversation_messages(ME, result["conversationId"]))
        self.assertEqual([m["text"] for m in copies], ["q1", "r1"])
        self.assertEqual([m["forkedFromMessageId"] for m in copies], ["u1", "a1"])
        self.assertNotIn(copies[0]["messageId"], ("u1", "a1"))
        self.assertEqual(copies[0]["previousMessageId"], "")
        self.assertEqual(copies[1]["previousMessageId"], copies[0]["messageId"])
        self.assertEqual(len(self.store.conversation_messages(ME, "c1")), 4)

    def test_the_owner_fork_inherits_pin_and_project_and_gets_the_forked_title(self):
        result = conversations.fork(self.store, ME, "c1", "a2")
        self.assertEqual((result["title"], result["parentConversationId"], result["projectId"], result["space"]),
                         ("Forked Plans", "c1", "p1", "chat"))
        self.assertTrue(result["pinnedAt"])
        row = conversations.get(self.store, ME, result["conversationId"])
        self.assertEqual((row["parentConversationId"], row["projectId"]), ("c1", "p1"))

    def test_a_fork_stays_in_its_parents_space(self):
        self.conversation("c2", space="build", title="")
        self.messages([user("u9", "q", 1)], cid="c2")
        result = conversations.fork(self.store, ME, "c2", "u9")
        self.assertEqual((result["space"], result["title"]), ("build", "Forked conversation"))
        self.assertEqual(conversations.get(self.store, ME, result["conversationId"])["space"], "build")

    def test_an_unknown_fork_point_is_refused_before_anything_is_created(self):
        before = len(self.store.query(ME, "Conversation"))
        refused = self.refused(conversations.fork, self.store, ME, "c1", "nope")
        self.assertEqual(refused.body(), {"code": "CONVERSATION_MESSAGE_NOT_FOUND",
                                          "params": {"messageId": "nope", "conversationId": "c1"}})
        self.assertEqual(len(self.store.query(ME, "Conversation")), before)

    def test_no_access_cannot_fork(self):
        self.assertEqual(self.refused(conversations.fork, self.store, ME, "nope", "u1").code, "ACCESS_DENIED")


class OwnerActionsTest(_Store):
    def test_owner_can_pin_and_unpin(self):
        self.conversation()
        conversations.pin(self.store, ME, "c1")
        self.assertTrue(conversations.get(self.store, ME, "c1")["pinnedAt"])
        conversations.unpin(self.store, ME, "c1")
        self.assertIsNone(conversations.get(self.store, ME, "c1")["pinnedAt"])

    def test_an_unknown_conversation_cannot_be_pinned_assigned_or_deleted(self):
        for fn, code in ((conversations.pin, "CONVERSATION_PIN_FORBIDDEN"),
                         (conversations.unpin, "CONVERSATION_UNPIN_FORBIDDEN"),
                         (conversations.unassign_project, "CONVERSATION_UNASSIGN_PROJECT_FORBIDDEN"),
                         (conversations.delete, "CONVERSATION_DELETE_FORBIDDEN")):
            refused = self.refused(fn, self.store, ME, "nope")
            self.assertEqual((refused.status, refused.body()), (403, {"code": code, "params": {
                "customerId": ME, "conversationId": "nope"}}))

    def test_read_marks_the_reply_seen_and_is_a_no_op_for_an_unknown_conversation(self):
        self.conversation(lastReplyAt="2026-01-01T00:00:05Z", lastReadAt="2026-01-01T00:00:01Z")
        self.assertTrue(conversations.listing(self.store, ME, space="chat")["conversations"][0]["unread"])
        conversations.mark_read(self.store, ME, "c1")
        self.assertFalse(conversations.listing(self.store, ME, space="chat")["conversations"][0]["unread"])
        self.assertEqual(conversations.mark_read(self.store, ME, "nope"), {"status": "success"})

    def test_no_read_stamp_counts_as_read(self):
        self.conversation(lastReplyAt="2026-01-01T00:00:05Z")
        self.assertFalse(conversations.listing(self.store, ME, space="chat")["conversations"][0]["unread"])

    def test_delete_removes_the_conversation_and_its_messages_and_leaves_a_tombstone(self):
        self.conversation()
        self.messages([user("u1", "q", 1)])
        self.store.put_item(ME, "CodingPreferences", {"scope": "chat#c1", "level": "edit"})
        conversations.delete(self.store, ME, "c1")
        self.assertIsNone(conversations.get(self.store, ME, "c1"))
        self.assertEqual(self.store.conversation_messages(ME, "c1"), [])
        self.assertEqual(self.store.query(ME, "CodingPreferences"), [])
        stones = {(s["table"], s["itemId"]) for s in self.store.query(ME, common.TOMBSTONES)}
        self.assertEqual(stones, {("Conversation", "c1"), ("CodingPreferences", "chat#c1")})

    def test_a_message_stored_while_its_conversation_is_deleted_goes_too(self):
        self.conversation()
        self.messages([user("u1", "q", 1)])
        remove = self.store.delete_item

        def reply_lands(account, table, key):
            if table == conversations.TABLE:
                self.messages([reply("a1", "r", 2)])
            remove(account, table, key)

        with patch.object(self.store, "delete_item", reply_lands):
            conversations.delete(self.store, ME, "c1")
        self.assertEqual(self.store.conversation_messages(ME, "c1"), [])

    def test_title_is_the_stored_one_else_the_prompts(self):
        self.conversation(title="Kept")
        self.assertEqual(conversations.title(self.store, ME, {"conversationId": "c1", "prompt": "x"}), {"title": "Kept"})
        self.conversation("c2", title=None)
        self.assertEqual(conversations.title(self.store, ME, {"conversationId": "c2", "prompt": "  Plan\n the  trip "}),
                         {"title": "Plan the trip"})
        self.assertEqual(conversations.get(self.store, ME, "c2")["title"], "Plan the trip")
        self.assertEqual(self.refused(conversations.title, self.store, ME, {"conversationId": "nope", "prompt": "x"}).code,
                         "ACCESS_DENIED")
        self.assertEqual(self.refused(conversations.title, self.store, ME, {"prompt": "x"}).code, "INVALID_REQUEST_FORMAT")

    def test_message_usage_reads_its_columns_and_a_missing_one_is_not_found(self):
        self.conversation()
        self.messages([reply("a1", "r", 2, inputTokens=3, outputTokens=4, costUsd=0.5,
                             usageByModelJson=json.dumps([{"aiVendor": "OPENAI", "model": "m", "inputTokens": 3}]))])
        usage = messages.usage(self.store, ME, "c1", "a1")
        self.assertEqual((usage["inputTokens"], usage["costUsd"], usage["usageByModel"][0]["outputTokens"]), (3, 0.5, 0))
        self.assertEqual(self.refused(messages.usage, self.store, ME, "c1", "nope").code, "GENERATION_USAGE_NOT_FOUND")
        self.assertEqual(self.refused(messages.usage, self.store, ME, "c2", "a1").code, "GENERATION_USAGE_NOT_FOUND")


class ListingTest(_Store):
    def setUp(self):
        super().setUp()
        for i in range(5):
            self.conversation(f"chat-{i}", updatedAt=f"2026-01-0{i + 1}T00:00:00Z")
        for i in range(3):
            self.conversation(f"build-{i}", space="build", updatedAt=f"2026-02-0{i + 1}T00:00:00Z")
        self.conversation("gone", archivedAt="2026-03-01T00:00:00Z", updatedAt="2026-03-01T00:00:00Z")

    def test_the_chat_listing_is_newest_first_without_build_or_archived_rows_and_pages_by_cursor(self):
        first = conversations.listing(self.store, ME, space="chat", page_size="2")
        self.assertEqual([c["conversationId"] for c in first["conversations"]], ["chat-4", "chat-3"])
        self.assertTrue(first["lastEvaluatedKey"])
        second = conversations.listing(self.store, ME, space="chat", page_size="2", cursor=first["lastEvaluatedKey"])
        self.assertEqual([c["conversationId"] for c in second["conversations"]], ["chat-2", "chat-1"])
        third = conversations.listing(self.store, ME, space="chat", page_size="2", cursor=second["lastEvaluatedKey"])
        self.assertEqual(([c["conversationId"] for c in third["conversations"]], third["lastEvaluatedKey"]),
                         (["chat-0"], None))

    def test_the_build_listing_holds_only_build_rows(self):
        page = conversations.listing(self.store, ME, space="build")
        self.assertEqual([c["conversationId"] for c in page["conversations"]], ["build-2", "build-1", "build-0"])
        self.assertTrue(all(c["space"] == "build" for c in page["conversations"]))

    def test_a_cursor_from_another_listing_or_unreadable_starts_from_the_top(self):
        for cursor in (json.dumps({"pinnedAt": "x", "conversationId": "y"}), "not json"):
            page = conversations.listing(self.store, ME, space="chat", page_size="1", cursor=cursor)
            self.assertEqual(page["conversations"][0]["conversationId"], "chat-4")

    def test_page_size_is_clamped_and_defaults_to_ten(self):
        self.assertEqual(len(conversations.listing(self.store, ME, space="chat", page_size="0")["conversations"]), 1)
        self.assertEqual(len(conversations.listing(self.store, ME, space="chat", page_size="x")["conversations"]), 5)

    def test_pinned_is_most_recently_pinned_first_in_its_space(self):
        conversations.set_fields(self.store, ME, "chat-0", {"pinnedAt": "2026-05-02T00:00:00Z"})
        conversations.set_fields(self.store, ME, "chat-3", {"pinnedAt": "2026-05-01T00:00:00Z"})
        conversations.set_fields(self.store, ME, "build-1", {"pinnedAt": "2026-05-03T00:00:00Z"})
        chat = conversations.pinned(self.store, ME, space="chat")
        self.assertEqual([c["conversationId"] for c in chat["conversations"]], ["chat-0", "chat-3"])
        self.assertEqual([c["conversationId"] for c in conversations.pinned(self.store, ME, space="build")["conversations"]],
                         ["build-1"])

    def test_a_listing_resolves_project_names_and_leaves_dangling_ids_null(self):
        project = projects.create(self.store, ME, {"name": "Work"})
        conversations.set_fields(self.store, ME, "chat-4", {"projectId": project["projectId"]})
        conversations.set_fields(self.store, ME, "chat-3", {"projectId": "deleted"})
        rows = conversations.listing(self.store, ME, space="chat")["conversations"]
        self.assertEqual((rows[0]["projectName"], rows[1]["projectId"], rows[1]["projectName"]), ("Work", "deleted", None))

    def test_vendors_come_from_the_row_else_from_its_messages(self):
        conversations.set_fields(self.store, ME, "chat-4", {"vendors": ["OPENAI", "CLAUDE"]})
        self.messages([reply("a1", "r", 2, vendor="GEMINI")], cid="chat-3")
        rows = conversations.listing(self.store, ME, space="chat")["conversations"]
        self.assertEqual((rows[0]["vendors"], rows[1]["vendors"], rows[2]["vendors"]), (["CLAUDE", "OPENAI"], ["GEMINI"], None))

    def test_an_unknown_space_is_refused(self):
        self.assertEqual(self.refused(common.parse_space, "draft").body(),
                         {"code": "SPACE_INVALID", "params": {"space": "draft"}})
        self.assertEqual(common.parse_space(""), "chat")


class ProjectTest(_Store):
    def test_create_trims_and_stores_the_space_only_for_build(self):
        chat = projects.create(self.store, ME, {"name": "  Work  "})
        build = projects.create(self.store, ME, {"name": "Code", "space": "build"})
        self.assertEqual((chat["name"], chat["space"], build["space"]), ("Work", "chat", "build"))
        self.assertNotIn("space", projects.get(self.store, ME, chat["projectId"]))
        self.assertEqual(projects.get(self.store, ME, build["projectId"])["space"], "build")

    def test_blank_and_too_long_names_are_refused_on_create_and_rename(self):
        self.assertEqual(self.refused(projects.create, self.store, ME, {"name": "  "}).code, "PROJECT_NAME_BLANK")
        long = self.refused(projects.create, self.store, ME, {"name": "x" * 101})
        self.assertEqual(long.body(), {"code": "PROJECT_NAME_TOO_LONG", "params": {"max": "100"}})
        made = projects.create(self.store, ME, {"name": "ok"})
        self.assertEqual(self.refused(projects.rename, self.store, ME, made["projectId"], {"name": "y" * 101}).code,
                         "PROJECT_NAME_TOO_LONG")
        self.assertEqual(self.refused(projects.create, self.store, ME, {"name": "a", "space": "x"}).code, "SPACE_INVALID")

    def test_the_list_is_one_space_most_recently_updated_first(self):
        a = projects.create(self.store, ME, {"name": "a"})
        b = projects.create(self.store, ME, {"name": "b"})
        projects.create(self.store, ME, {"name": "c", "space": "build"})
        self.store.update_item(ME, "CustomerProjects", {"projectId": a["projectId"]}, {"updatedAt": "2099-01-01T00:00:00Z"})
        listed = projects.listing(self.store, ME, space="chat")
        self.assertEqual([p["projectId"] for p in listed["projects"]], [a["projectId"], b["projectId"]])
        self.assertEqual([p["name"] for p in projects.listing(self.store, ME, space="build")["projects"]], ["c"])

    def test_rename_and_delete_of_a_missing_project_are_not_found(self):
        self.assertEqual(self.refused(projects.rename, self.store, ME, "nope", {"name": "x"}).status, 404)
        self.assertEqual(self.refused(projects.delete, self.store, ME, "nope").code, "PROJECT_NOT_FOUND")
        self.assertEqual(self.refused(projects.delete, self.store, ME, None).code, "MISSING_PARAMETER")

    def test_delete_unassigns_every_conversation_and_keeps_them(self):
        made = projects.create(self.store, ME, {"name": "Work"})
        self.conversation("c1", projectId=made["projectId"])
        self.conversation("c2", projectId=made["projectId"])
        projects.delete(self.store, ME, made["projectId"])
        self.assertEqual([c.get("projectId") for c in self.store.query(ME, "Conversation")], [None, None])
        self.assertIsNone(projects.get(self.store, ME, made["projectId"]))

    def test_a_conversation_cant_be_put_into_a_project_of_the_other_space(self):
        build = projects.create(self.store, ME, {"name": "b", "space": "build"})
        chat = projects.create(self.store, ME, {"name": "c"})
        self.conversation("c1")
        refused = self.refused(conversations.assign_project, self.store, ME, "c1", build["projectId"])
        self.assertEqual((refused.status, refused.code), (400, "PROJECT_NOT_IN_CONVERSATION_SPACE"))
        conversations.assign_project(self.store, ME, "c1", chat["projectId"])
        self.assertEqual(conversations.get(self.store, ME, "c1")["projectId"], chat["projectId"])
        self.assertEqual(self.refused(conversations.assign_project, self.store, ME, "c1", "nope").code, "PROJECT_NOT_FOUND")
        conversations.unassign_project(self.store, ME, "c1")
        self.assertIsNone(conversations.get(self.store, ME, "c1")["projectId"])

    def test_a_projects_conversations_are_listed_only_from_its_own_space(self):
        made = projects.create(self.store, ME, {"name": "b", "space": "build"})
        self.conversation("c1", space="build", projectId=made["projectId"])
        page = conversations.in_project(self.store, ME, made["projectId"], space="build")
        self.assertEqual([c["conversationId"] for c in page["conversations"]], ["c1"])
        self.assertIsNone(page["conversations"][0]["projectName"])
        self.assertEqual(self.refused(conversations.in_project, self.store, ME, made["projectId"], space="chat").code,
                         "PROJECT_NOT_IN_CONVERSATION_SPACE")

    def test_a_paged_list_reads_in_project_id_order(self):
        ids = sorted(projects.create(self.store, ME, {"name": str(i)})["projectId"] for i in range(3))
        first = projects.listing(self.store, ME, space="chat", page_size="2")
        self.assertEqual([p["projectId"] for p in first["projects"]], ids[:2])
        rest = projects.listing(self.store, ME, space="chat", page_size="2", cursor=first["lastEvaluatedKey"])
        self.assertEqual(([p["projectId"] for p in rest["projects"]], rest["lastEvaluatedKey"]), (ids[2:], None))


class AgentSpaceTest(_Store):
    def test_a_code_agent_is_build_and_any_other_chat(self):
        self.store.put_item(ME, "CustomerGraphs", {"graphId": "g-code", "category": "CODE", "nodes": []})
        self.store.put_item(ME, "CustomerGraphs", {"graphId": "g-step", "category": "CONVERSATION",
                                                   "nodes": [{"nodeId": "n1", "nodeType": "CODING_AGENT"}]})
        self.store.put_item(ME, "CustomerGraphs", {"graphId": "g-chat", "category": "CONVERSATION",
                                                   "nodes": [{"nodeId": "n1", "nodeType": "LLM"}]})
        self.assertEqual(conversations.agent_space(self.store, ME, "g-code"), "build")
        self.assertEqual(conversations.agent_space(self.store, ME, "g-step"), "build")
        self.assertEqual(conversations.agent_space(self.store, ME, "g-chat"), "chat")
        self.assertEqual(conversations.agent_space(self.store, ME, None), "chat")
        self.assertEqual(conversations.agent_space(self.store, ME, "missing"), "chat")


class MessageTreeTest(unittest.TestCase):
    def test_siblings_are_the_messages_following_the_same_one_and_a_thread_walks_back(self):
        rows = [user("u1", "q", 1), reply("a1", "x", 2, prev="u1"), reply("a2", "y", 2, prev="u1"),
                user("u2", "q2", 3, prev="a2")]
        self.assertEqual([m["messageId"] for m in messages.children(rows, "u1")], ["a1", "a2"])
        self.assertEqual([m["messageId"] for m in messages.children(rows, None)], ["u1"])
        self.assertEqual([m["messageId"] for m in messages.thread(rows, "u2")], ["u1", "a2", "u2"])

    def test_insert_never_overwrites(self):
        store = MemoryStorage()
        self.assertTrue(messages.insert(store, ME, {"messageId": "m1", "text": "first"}))
        self.assertFalse(messages.insert(store, ME, {"messageId": "m1", "text": "second"}))
        self.assertEqual(store.get_item(ME, "Message", {"messageId": "m1"})["text"], "first")


if __name__ == "__main__":
    unittest.main()
