"""A made-up account for the search tests: chats, memories, instructions, parts
and an agent folder's turns and notes, and questions with the items a person
means by them. fixtures/search_answers.json holds what the search of engine
0.1.2 (its own index, before encoding_library) answered to the same questions,
fixtures/search_index_0.1.2.sql that index itself, with another account's one chat.

An item is named by its kind and key, an exchange by the reply that ends it.
"""
import json
from pathlib import Path

ACCOUNT = "cust-fixture"
OTHER = "cust-other"
RECORDED = Path(__file__).parent / "fixtures" / "search_answers.json"

LONG_REPLY = "\n\n".join([
    "Here is the whole plan for the week in Iceland, day by day.",
    "Day one: land at Keflavik, collect the rental car and drive to Reykjavik. " + "Take the coast road, it is slower and prettier. " * 30,
    "Day two: the golden circle with Thingvellir, Geysir and Gullfoss. " + "Start before nine to be ahead of the buses. " * 30,
    "Day three: the south coast, the black beach at Vik and the plane wreck. " + "Never turn your back to the waves there. " * 30,
    "Day four: the glacier lagoon, where a zodiac boat goes between the icebergs. " + "Book the morning tour, the light is better. " * 30,
])

# conversation id: (title, space, [(question id, reply id, question, reply)])
CONVERSATIONS = {
    "C-iceland": ("Iceland in June", "chat", [
        ("Q-iceland-1", "R-iceland-1", "Plan a week in Iceland for two people", LONG_REPLY),
        ("Q-iceland-2", "R-iceland-2", "Do we need a four wheel drive?",
         "Only for the highland roads. The ring road is paved, a small car is fine in June."),
        ("Q-iceland-3", "R-iceland-3", "thanks", "Enjoy Reykjavik!"),
    ]),
    "C-garden": ("Garden", "chat", [
        ("Q-garden-1", "R-garden-1", "When do I plant garlic?", "Plant garlic in October, three weeks before the ground freezes."),
        ("Q-garden-2", "R-garden-2", "My tomatoes have brown spots on the leaves",
         "That is early blight, a fungus. Remove the lower leaves, water at the base and rotate the bed next year."),
        ("Q-garden-3", "R-garden-3", "What keeps snails off the lettuce?", "Copper tape around the bed and beer traps. Water in the morning."),
    ]),
    "C-kitchen": ("Sourdough", "chat", [
        ("Q-kitchen-1", "R-kitchen-1", "Why is my sourdough bread so dense?",
         "The dough was underproofed. Let it rise until it has grown by half, longer in a cold kitchen."),
        ("Q-kitchen-2", "R-kitchen-2", "How do I descale the kettle?", "Boil water with two spoons of citric acid, wait an hour and rinse."),
    ]),
    "C-work": ("Quarterly budget", "chat", [
        ("Q-work-1", "R-work-1", "Summarise the budget review from Thursday",
         "Marketing is eight percent over plan, travel is under. The board wants a new forecast by the end of the month."),
        ("Q-work-2", "R-work-2", "Draft a polite answer to a supplier who raised the price",
         "Thank you for telling us early. We would like to keep the old price for this quarter and talk about volume."),
    ]),
    "C-health": ("Sleep", "chat", [
        ("Q-health-1", "R-health-1", "I wake up at three every night, what can I do?",
         "Keep the same bedtime, no screens in bed and no coffee after noon. Get up when you cannot fall asleep again."),
        ("Q-health-2", "R-health-2", "Is a standing desk good for back pain?", "Changing position helps more than standing. Alternate every half hour."),
    ]),
    "C-german": ("Fahrrad", "chat", [
        ("Q-german-1", "R-german-1", "Wie wechsle ich den Fahrradschlauch am Hinterrad?",
         "Rad ausbauen, Mantel mit zwei Hebern abziehen, neuen Schlauch leicht aufpumpen und einlegen."),
    ]),
    "C-money": ("Taxes", "chat", [
        ("Q-money-1", "R-money-1", "Which receipts do I keep for the home office deduction?",
         "Rent, electricity and internet bills, and a floor plan that shows the room. Keep them for seven years."),
    ]),
    "C-open": ("Boat to the islands", "chat", [
        ("Q-open-1", None, "Which ferry goes to the Westman Islands on Sunday?", None),
    ]),
    "C-parser": ("Parser refactor", "build", [
        ("Q-parser-1", "R-parser-1", "Where is useVersionedDraft called?",
         "In src/editor/InstructionEditor.tsx and in src/editor/PartEditor.tsx, both on save."),
        ("Q-parser-2", "R-parser-2", "The tests time out in CI",
         "The fake server never closes its socket. Close it in tearDown and lower the timeout to five seconds."),
        ("Q-parser-3", "R-parser-3", "Rename parse_config to load_settings", "Renamed in config.py and in its twelve callers; the old name is gone."),
    ]),
    "C-database": ("Slow query", "build", [
        ("Q-database-1", "R-database-1", "The orders page takes four seconds",
         "The query scans the whole orders table. An index on customer_id and created_at brings it to thirty milliseconds."),
    ]),
}

MEMORIES = {
    "MEM#peanuts": ("Is allergic to peanuts", "health"),
    "MEM#window": ("Prefers window seats on trains and planes", "travel"),
    "MEM#daughter": ("The daughter Mila is seven and plays the cello", "family"),
    "MEM#jazz": ("Likes jazz from the fifties", "music"),
    "MEM#vegetarian": ("Eats no meat, but fish on Fridays", "food"),
    "MEM#berlin": ("Moved from Berlin to Lisbon in 2024", "home"),
    "MEM#python": ("Writes Python at work and wants type hints in every example", "work"),
    "MEM#runner": ("Trains for a half marathon in spring", "sport"),
}

INSTRUCTIONS = {
    "I-haiku": ("Haiku", "Answer every question in the form of a haiku.", ["poetry", "short"]),
    "I-review": ("Code reviewer", "Read the diff, name bugs first, then risks, then style. Quote the line you mean.", ["code"]),
    "I-kitchen": ("Kitchen helper", "Give quantities in grams and say how long each step takes.", ["cooking"]),
}

PARTS = {
    "P-tone": ("Tone", "Be warm and brief, no exclamation marks."),
    "P-json": ("Strict JSON", "Return one JSON object and nothing around it."),
}

# conversation, number, workspace, text
TURNS = [
    ("claude/s1", 1, "ws-shop", "Add a coupon field to the checkout form and validate it on the server"),
    ("claude/s1", 2, "ws-shop", "The coupon is checked in applyCoupon() in src/checkout/coupon.ts; expired ones answer 410"),
    ("codex/s2", 1, "ws-blog", "The RSS feed shows the wrong publish date because the server runs in UTC"),
]
# path, workspace, title, text
NOTES = [
    ("shop/memory/payments.md", "ws-shop", "Payments", "# Payments\n\nRefunds go through the payment provider's dashboard, never through our admin page."),
    ("blog/memory/deploy.md", "ws-blog", "Deploy", "# Deploy\n\nThe blog is deployed by pushing the tag; the cache is cleared by hand afterwards."),
]

# (the question, where, the items it means, best first; nothing means that no item answers it)
MESSAGES, MEMORY, INSTRUCTION, PART, AGENT = "conversation", "memory", "instruction", "part", "agent"
QUESTIONS = [
    ("garlic", MESSAGES, ["R-garden-1"]),
    ("when should I put garlic in the ground", MESSAGES, ["R-garden-1"]),
    ("plants are sick with a fungus", MESSAGES, ["R-garden-2"]),
    ("slugs are eating my salad", MESSAGES, ["R-garden-3"]),
    ("bread does not rise", MESSAGES, ["R-kitchen-1"]),
    ("limescale", MESSAGES, ["R-kitchen-2"]),
    ("boat between icebergs", MESSAGES, ["R-iceland-1"]),
    ("do I need a jeep for the trip", MESSAGES, ["R-iceland-2"]),
    ("budget review", MESSAGES, ["R-work-1"]),
    ("we spent too much on advertising", MESSAGES, ["R-work-1"]),
    ("letter about a price increase", MESSAGES, ["R-work-2"]),
    ("I can't sleep through the night", MESSAGES, ["R-health-1"]),
    ("my back hurts at the office", MESSAGES, ["R-health-2"]),
    ("Reifen platt am Rad", MESSAGES, ["R-german-1"]),
    ("documents for the tax return", MESSAGES, ["R-money-1"]),
    ("Westman Islands", MESSAGES, ["Q-open-1"]),
    ("Enjoy Reykjavik", MESSAGES, ["R-iceland-3"]),
    ("useVersionedDraft", MESSAGES, ["R-parser-1"]),
    ("VersionedDra", MESSAGES, ["R-parser-1"]),
    ("flaky test hangs on the build server", MESSAGES, ["R-parser-2"]),
    ("parse_config", MESSAGES, ["R-parser-3"]),
    ("make the page with the orders faster", MESSAGES, ["R-database-1"]),
    ("how do volcanoes form under the sea", MESSAGES, []),
    ("the rules of chess for children", MESSAGES, []),
    ("who won the football final", MESSAGES, []),
    ("can they eat satay sauce", MEMORY, ["MEM#peanuts"]),
    ("book a seat on the train", MEMORY, ["MEM#window"]),
    ("a birthday present for my child", MEMORY, ["MEM#daughter"]),
    ("dinner recipe for tonight", MEMORY, ["MEM#vegetarian"]),
    ("write a function that sorts a list", MEMORY, ["MEM#python"]),
    ("where do I live", MEMORY, ["MEM#berlin"]),
    ("explain how a transistor works", MEMORY, []),
    ("poem", INSTRUCTION, ["I-haiku"]),
    ("find mistakes in my pull request", INSTRUCTION, ["I-review"]),
    ("grams", INSTRUCTION, ["I-kitchen"]),
    ("friendly voice", PART, ["P-tone"]),
    ("JSON object", PART, ["P-json"]),
    ("discount code at the till", AGENT, ["turn:claude/s1:2", "turn:claude/s1:1"]),
    ("applyCoupon", AGENT, ["turn:claude/s1:2"]),
    ("give the customer their money back", AGENT, ["note:shop/memory/payments.md"]),
    ("time zone bug", AGENT, ["turn:codex/s2:1"]),
]


def write_account(store, account: str = ACCOUNT) -> None:
    """The account's rows, through the storage port as the app writes them."""
    at = 0

    def when() -> str:
        nonlocal at
        at += 1
        return f"2026-12-{1 + at // 24:02d}T{at % 24:02d}:00:00Z"

    for conversation, (title, space, exchanges) in CONVERSATIONS.items():
        store.put_item(account, "Conversation", {"conversationId": conversation, "title": title, "createdAt": when(),
                                                 **({"space": space} if space == "build" else {})})
        previous = ""
        for question_id, reply_id, question, reply in exchanges:
            store.put_item(account, "Message", {"messageId": question_id, "conversationId": conversation, "text": question,
                                                "role": "user", "createdAt": when(), "previousMessageId": previous})
            if reply_id is None:
                continue
            store.put_item(account, "Message", {"messageId": reply_id, "conversationId": conversation, "text": reply,
                                                "role": "assistant", "createdAt": when(), "previousMessageId": question_id})
            previous = reply_id
    for key, (text, category) in MEMORIES.items():
        store.put_item(account, "CustomerMemory", {"memoryId": key, "text": text, "kind": "EPISODIC", "category": category,
                                                   "createdAt": when(), "version": 1})
    for key, (name, text, tags) in INSTRUCTIONS.items():
        store.put_item(account, "Instructions", {"instructionKey": f"{key}#1", "instructionId": key, "version": 1, "name": name,
                                                 "instructions": text, "tags": tags, "createdAt": when()})
    for key, (name, text) in PARTS.items():
        store.put_item(account, "Parts", {"partKey": f"{key}#0000000001", "partId": key, "version": 1, "name": name,
                                          "text": text, "createdAt": when()})


def write_other_account(store) -> None:
    store.put_item(OTHER, "Conversation", {"conversationId": "C-other", "title": "Boat", "createdAt": "2026-12-01T00:00:00Z"})
    store.put_item(OTHER, "Message", {"messageId": "Q-other", "conversationId": "C-other", "text": "Is garlic good for sailors?",
                                      "role": "user", "createdAt": "2026-12-01T00:00:01Z", "previousMessageId": ""})


def agent_documents() -> dict[str, list[dict]]:
    """The agent folder's documents, as desktop-app/src/agent-data/searchFeed.ts sends them."""
    at = "2026-12-20T10:00:00Z"
    return {
        "turn": [{"conversationId": conversation, "seq": seq, "workspaceId": workspace, "vendor": conversation.split("/")[0],
                  "createdAt": at, "text": text, "rev": f"r-{conversation}-{seq}", "title": None}
                 for conversation, seq, workspace, text in TURNS],
        "note": [{"path": path, "workspaceId": workspace, "vendor": "claude", "createdAt": at, "text": text,
                  "rev": f"r-{path}", "title": title} for path, workspace, title, text in NOTES],
    }


def exchange_of(message_id: str) -> str:
    """The exchange a message is part of: its reply's id, or its own while nothing answers it."""
    for _, _, exchanges in CONVERSATIONS.values():
        for question_id, reply_id, _, _ in exchanges:
            if message_id in (question_id, reply_id):
                return reply_id or question_id
    raise KeyError(message_id)


def recorded() -> dict:
    return json.loads(RECORDED.read_text())
