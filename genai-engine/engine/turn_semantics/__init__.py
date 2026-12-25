"""The proxy's turn semantics, moving into the engine (I-9 rule 11): the
NDJSON frame protocol and its vendor-detail scrub, message ids and response
headers, request checks, the context estimate and pin rule, per-turn cost and
the message rows the proxy writes. Both hosts use them: the cloud's /turns
route and the Mac host's /api/v1 turn routes.

genai-proxy-server/src/test/resources/turn-semantics holds the Kotlin cases as
fixtures; tests/test_turn_semantics_fixtures.py runs them against this package,
and the proxy's TurnSemanticsFixturesTest runs them against the Kotlin code.
"""
