"""An invented account's items and forty questions about them, and what has to
be found for each (fixtures/search_expected.json: [type, key, how it was found,
cosine]; "with_key" with an embedding key, "by_words" without)."""
import pathlib

from encoding_library.adapters.memory import hash_vector
from encoding_library.core.search import terms

ME, THEM = "CU1", "CU2"
DIMS = 4096
EXPECTED = pathlib.Path(__file__).parent / "fixtures" / "search_expected.json"

# (kind, key, parent, title, text)
MINE = [
    ("conversation", "MSG-01", "CON-1", "", "User: How do I lower my blood pressure?\nAssistant: Walk daily and eat less salt."),
    ("conversation", "MSG-02", "CON-1", "", "User: Is coffee bad for blood pressure?\nAssistant: One cup is fine for most people."),
    ("conversation", "MSG-03", "CON-2", "", "User: Plan a trip to Lisbon in May\nAssistant: Three days in Alfama, then Sintra."),
    ("conversation", "MSG-04", "CON-3", "", "User: Why does my Kotlin coroutine leak?\nAssistant: The scope is never cancelled."),
    ("conversation", "MSG-05", "CON-4", "", "User: Explain error E-4042\nAssistant: The gateway refused the token."),
    ("conversation", "MSG-06", "CON-5", "", "User: Write a birthday poem for Ana\nAssistant: Ana counts candles like small moons."),
    ("conversation", "MSG-07", "CON-6", "", "User: Compare index funds and bonds\nAssistant: Bonds fall less and earn less."),
    ("conversation", "MSG-08", "CON-7", "", "User: Best soil for tomatoes?\nAssistant: Loose soil with compost and full sun."),
    ("conversation", "MSG-09", "CON-8", "", "User: Translate good morning into Portuguese\nAssistant: Bom dia."),
    ("conversation", "MSG-10", "CON-9", "", "User: My sourdough does not rise\nAssistant: Feed the starter twice and keep it warm."),
    ("memory", "MEM#01", None, "", "Prefers short answers with bullet points"),
    ("memory", "MEM#02", None, "", "Is allergic to peanuts"),
    ("memory", "MEM#03", None, "", "Works as a nurse on night shifts"),
    ("memory", "MEM#04", None, "", "Has a dog named Biscuit"),
    ("memory", "MEM#05", None, "", "Is learning Portuguese before a trip in May"),
    ("memory", "MEM#06", None, "", "Runs ten kilometres every Sunday"),
    ("memory", "MEM#07", None, "", "Uses Kotlin and Swift at work"),
    ("memory", "MEM#08", None, "", "Grows tomatoes on the balcony"),
    ("instruction", "INS-1", None, "Code reviewer", "Code reviewer\n\nReview the diff for bugs. Name the file and the line."),
    ("instruction", "INS-2", None, "Travel planner", "Travel planner\n\nPlan each day with one sight and one meal."),
    ("instruction", "INS-3", None, "Meal coach", "Meal coach\n\nSuggest low salt meals and never use peanuts."),
    ("instruction", "INS-4", None, "Poet", "Poet\n\nWrite in short lines. No rhymes."),
    ("part", "PRT-1", None, "Tone", "Tone\n\nBe calm and direct."),
    ("part", "PRT-2", None, "Citations", "Citations\n\nCite every source with its link."),
    ("part", "PRT-3", None, "Portuguese", "Portuguese\n\nAnswer in Portuguese as spoken in Lisbon."),
]
THEIRS = [
    ("conversation", "MSG-91", "CON-91", "", "User: My blood pressure is high\nAssistant: Ask your doctor about it."),
    ("memory", "MEM#91", None, "", "Has a dog named Pepper"),
    ("instruction", "INS-91", None, "Strict reviewer", "Strict reviewer\n\nReview the diff and refuse every bug."),
    ("instruction", "INS-92", None, "Private reviewer", "Private reviewer\n\nReview the diff in secret."),
    ("part", "PRT-91", None, "Sources", "Sources\n\nCite every source twice."),
]


def wire_type(kind: str) -> str:
    return {"instruction": "instructions", "part": "parts"}.get(kind, kind)


def in_unified_index(index) -> None:
    """The same items in a tests.unified_index.Index, whose questions are embedded the same way."""
    from encoding_library.core import Doc, VectorRow
    from encoding_library.core.types import Chunk

    for customer, items in ((ME, MINE), (THEM, THEIRS)):
        for kind, key, parent, title, text in items:
            doc = Doc(customer, kind, key, text, parent=parent, created_at="2026-12-01T00:00:00Z")
            index.text.put(doc, [Chunk(0, text)])
            index.records.put(doc, title)
            index.vectors.upsert(customer, kind, index.rag.spec("voyage/voyage-4-large"),
                                 [VectorRow(key, 0, hash_vector(text, DIMS), text=text, parent=parent)])


def words_of(text: str) -> set[str]:
    return set(terms.tokens(text))
