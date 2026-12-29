"""A customer base's items as the rows their hosts keep, for the tests that run
whole stacks (tests/test_stacks_agree.py).

    entries(count=...) -> list[Entry]     each item's rows, and the name its document has
    queries()          -> list[str]       the corpus's queries, which these items answer

The texts are those of conformance/corpus.py, so they are synthetic, and the
same on every run. A row is a dict in the cloud tables' attribute names
(tests/records_fixtures.py); a sandbox writes it as its host does.
"""
from dataclasses import dataclass, field
from typing import Optional

import records_fixtures as fx
from conformance import corpus

ANN, BEN, CAM = "CU-stack-ann", "CU-stack-ben", "CU-stack-cam"
CUSTOMERS = dict(zip(corpus.PARTITIONS, (ANN, BEN, CAM)))
EXCHANGES_PER_CONVERSATION = 3
BUILD_EVERY = 3
VERSIONS = 2
TITLE_WORDS = 4
CATEGORIES = (None, "travel", "Writing")


@dataclass(frozen=True)
class Entry:
    """One item: (what, row) of every row that makes it, and its document's name."""
    partition: str
    kind: str
    key: str
    parent: Optional[str]
    rows: tuple[tuple[str, dict], ...] = field(repr=False)

    @property
    def item(self) -> tuple[str, str, str]:
        return (self.partition, self.kind, self.key)


def queries() -> list[str]:
    return [query.text for query in corpus.queries()]


def _title(text: str) -> str:
    return " ".join(text.split()[:TITLE_WORDS])


def exchange(partition: str, conversation_id: str, key: str, question: str, answer: str, *, created=fx.CREATED,
             updated=fx.UPDATED, **conversation) -> Entry:
    asked = f"{key}-question"
    return Entry(partition, "conversation", key, conversation_id, (
        ("conversation", fx.conversation_row(partition, conversation_id, created=created, **conversation)),
        ("message", fx.message_row(partition, conversation_id, asked, "user", question, created=created, updated=updated)),
        ("message", fx.message_row(partition, conversation_id, key, "assistant", answer, previous=asked, created=created,
                                   updated=updated))))


def memory(partition: str, key: str, text: str, **fields) -> Entry:
    return Entry(partition, "memory", key, None, (("memory", fx.memory_row(partition, key, text, **fields)),))


def versioned(partition: str, kind: str, key: str, name: str, text: str, *, versions: int = 1, **fields) -> Entry:
    """An instruction or a part: a row per version, the last one with the text."""
    make = fx.instruction_row if kind == "instruction" else fx.part_row
    return Entry(partition, kind, key, None, tuple(
        (kind, make(partition, key, version, name, text if version == versions else f"An earlier draft, number {version}.",
                    **fields)) for version in range(1, versions + 1)))


def entries(count: int = 320) -> list[Entry]:
    out: list[Entry] = []
    exchanges = dict.fromkeys(CUSTOMERS.values(), 0)
    for index, document in enumerate(corpus.documents(count)):
        doc, texts = document.doc, [chunk.text for chunk in document.chunks]
        partition, text = CUSTOMERS[doc.partition], "\n\n".join(texts)
        fields = {"created": doc.created_at or fx.CREATED}
        if doc.kind == "conversation":
            number = exchanges[partition] // EXCHANGES_PER_CONVERSATION
            exchanges[partition] += 1
            fields.update(title=f"Conversation {number}", space="build" if number % BUILD_EVERY == 0 else None)
            out.append(exchange(partition, f"C-{partition}-{number:03d}", f"M-{index:04d}", texts[0], "\n\n".join(texts[1:]),
                                **fields))
        elif doc.kind == "memory":
            out.append(memory(partition, f"MEM#{index:04d}", text, category=CATEGORIES[index % len(CATEGORIES)], **fields))
        else:
            if doc.kind == "instruction":
                fields.update(category=CATEGORIES[index % len(CATEGORIES)], tags=["daily", "short"] if index % 2 else None)
            out.append(versioned(partition, doc.kind, f"{doc.kind}-{index:04d}", _title(text), text,
                                 versions=1 + index % VERSIONS, **fields))
    return out
