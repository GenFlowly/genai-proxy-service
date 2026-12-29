"""What a message follows when the one it names isn't stored: the cases that the proxy's tests read too."""
import json
import pathlib
import unittest

from items import conversations, messages
from tests.items_support import MemoryStorage
from turn_semantics import context, ids

CASES = json.loads((pathlib.Path(__file__).parent / "fixtures" / "chat_parents.json").read_text())["cases"]
ME = "CU-ada"


def id_of(name: str, prefix: str = "") -> str:
    """The id that a case means by `name`; `prefix` tells its messages from another chat's."""
    vendor, is_lost, prompt = (name or "").partition(" reply to ")
    return ids.response_message_id(prefix + prompt, vendor) if is_lost else name and prefix + name


def stored(case: dict, prefix: str = "") -> list[dict]:
    return [{"messageId": prefix + id_, "conversationId": "c1", "role": "user" if id_.startswith("u") else "assistant", "text": id_, "sequence": number,
             "createdAt": f"2026-01-01T00:00:{second:02d}Z", "previousMessageId": id_of(names, prefix) or "",
             "aiConfig": [{"aiVendor": (vendor or ["OPENAI"])[0], "model": "m"}]}
            for id_, number, second, names, *vendor in case["messages"]]


class ChatParentsTest(unittest.TestCase):
    def test_a_branch_from_its_last_message(self):
        for case in CASES:
            rows = stored(case)
            for thread in case["threads"]:
                with self.subTest(case["name"], thread=thread):
                    for order in (rows, rows[::-1]):
                        self.assertEqual([m["messageId"] for m in messages.thread(order, thread[-1])], thread)

    def test_what_a_model_is_sent(self):
        for case in CASES:
            rows = stored(case)
            parents = messages.Parents(rows)
            for thread in case["threads"]:
                with self.subTest(case["name"], thread=thread):
                    current = parents.by_id[thread[-1]]
                    window = context.build(current["previousMessageId"], current, context.Settings(), None, parents.by_id.get, lambda _: None,
                                           load_before=parents.before)
                    self.assertEqual([m["messageId"] for m in window.messages], thread)

    def test_a_fork_copies_the_branch(self):
        for case in CASES:
            rows = stored(case)
            store = MemoryStorage()
            store.put_item(ME, "Conversation", {"conversationId": "c1", "client": "web"})
            for row in rows:
                store.put_item(ME, "Message", row)
            for thread in case["threads"]:
                with self.subTest(case["name"], thread=thread):
                    copies = store.conversation_messages(ME, conversations.fork(store, ME, "c1", thread[-1])["conversationId"])
                    last = next(m["messageId"] for m in copies if m["forkedFromMessageId"] == thread[-1])
                    copied = {m["forkedFromMessageId"] for m in copies}
                    self.assertEqual([m["forkedFromMessageId"] for m in messages.thread(copies, last)][-len(thread):], [m for m in thread if m in copied])
