"""Server message codes of the encoding API's refusals.

A refused request or item answers {error, code}: `code` is the stable
identifier, `error` its English text. The caller (genai-proxy-server) logs
them; no app shows them, so no app translation exists.
"""

# The item's data type has no source table, so its text would travel whole
# through SQS, the Step Functions execution history and the dead-letter queue.
DATA_TYPE_NOT_ACCEPTED = "DATA_TYPE_NOT_ACCEPTED"
# The request names an embedding model this route does not accept.
EMBEDDING_MODEL_NOT_ALLOWED = "EMBEDDING_MODEL_NOT_ALLOWED"
# The customer's database allows no more collections, so a kind of their text
# has none and can't be searched.
VECTOR_DB_FULL = "VECTOR_DB_FULL"


class Refused(ValueError):
    """A request or item refused by policy, never retried as-is."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
