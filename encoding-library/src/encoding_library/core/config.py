"""The library's configuration, and the only module that reads the environment.

Four layers, each over the one before:

1. the defaults below;
2. the model registry (core.registry): per-model sizes, floors, prefixes;
3. the host's environment, `RAG_*`, read by RagConfig.from_env();
4. what the host passes per call: the partition, its EmbedTarget.
"""
import os
from dataclasses import dataclass, field, fields, replace
from typing import Mapping, Optional

MODE_SYNC = "sync"
MODE_BATCH = "batch"
MODES = (MODE_SYNC, MODE_BATCH)

POLICY_SEARCH = "search"
POLICY_TOOL = "tool"
POLICY_RECALL = "recall"
POLICIES = (POLICY_SEARCH, POLICY_TOOL, POLICY_RECALL)

TEXT_INDEXES = ("postgres", "sqlite")
VECTOR_STORES = ("zilliz", "sqlite", "s3vectors")
RECORD_STORES = ("dynamo", "sqlite")
HOSTS = ("lambda", "engine", "mac")


class ConfigError(ValueError):
    """A configuration value that cannot be used; the message names the variable."""


def _parse_modes(raw: str, variable: str) -> dict[str, str]:
    modes: dict[str, str] = {}
    for pair in (p.strip() for p in raw.split(",")):
        if not pair:
            continue
        kind, _, mode = pair.partition(":")
        kind, mode = kind.strip(), mode.strip()
        if not kind or mode not in MODES:
            raise ConfigError(f"{variable}: {pair!r} is not <kind>:<{'|'.join(MODES)}>")
        modes[kind] = mode
    return modes


def _parse_floors(raw: str, variable: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for pair in (p.strip() for p in raw.split(",")):
        if not pair:
            continue
        policy, _, value = pair.partition(":")
        try:
            out[policy.strip()] = float(value)
        except ValueError:
            raise ConfigError(f"{variable}: {pair!r} is not <policy>:<cosine>") from None
    return out


def _parse_min_terms(raw: str, variable: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for pair in (p.strip() for p in raw.split(",")):
        if not pair:
            continue
        policy, _, value = pair.partition(":")
        try:
            out[policy.strip()] = max(1, int(value))
        except ValueError:
            raise ConfigError(f"{variable}: {pair!r} is not <policy>:<count>") from None
    return out


@dataclass(frozen=True)
class RagConfig:
    rrf_k: int = 60
    floor: float = 0.6
    # The floor of one policy, over the models' own and `floor`.
    floors: Mapping[str, float] = field(default_factory=dict)
    min_terms: Mapping[str, int] = field(default_factory=lambda: {POLICY_SEARCH: 1, POLICY_TOOL: 2, POLICY_RECALL: 2})
    candidates: int = 50
    query_max_chars: int = 32_000
    query_max_words: int = 1_000
    batch_cutoff_hours: float = 12.0
    sweep_interval_min: int = 30
    poll_interval_min: int = 10
    sweep_max_items: int = 2000
    partition_max_items: int = 1000
    embed_pass_chunks: int = 256
    progress_chunks: int = 2000
    max_document_chars: int = 2_000_000
    store_rows: int = 200
    vector_timeout_seconds: float = 10.0
    aws_timeout_seconds: float = 2.0
    max_attempts: int = 8
    give_up_failures: int = 25
    give_up_seconds: float = 30.0
    local_batch: int = 1
    local_max_input_tokens: int = 2048
    default_mode: str = MODE_BATCH
    type_modes: Mapping[str, str] = field(default_factory=dict)
    text_index: Optional[str] = None
    vectors: Optional[str] = None
    records: Optional[str] = None
    postgres_dsn: Optional[str] = None
    postgres_max_connections: int = 4
    postgres_wait_seconds: float = 5.0
    postgres_idle_seconds: float = 120.0
    postgres_max_age_seconds: float = 1800.0
    sqlite_path: Optional[str] = None
    models_dir: Optional[str] = None
    tiktoken_cache_dir: Optional[str] = None
    metrics_host: Optional[str] = None

    def __post_init__(self):
        if self.rrf_k <= 0:
            raise ConfigError("RAG_RRF_K must be positive")
        if not 0.0 <= self.floor <= 1.0:
            raise ConfigError("RAG_FLOOR is a cosine between 0 and 1")
        for policy, floor in self.floors.items():
            if policy not in POLICIES or not 0.0 <= floor <= 1.0:
                raise ConfigError(f"RAG_FLOORS: a cosine between 0 and 1 for each of {', '.join(POLICIES)}")
        if self.default_mode not in MODES:
            raise ConfigError(f"RAG_DEFAULT_MODE is one of {', '.join(MODES)}")
        for kind, mode in self.type_modes.items():
            if mode not in MODES:
                raise ConfigError(f"RAG_TYPE_MODES: {kind}:{mode} is not one of {', '.join(MODES)}")
        for value, allowed, variable in ((self.text_index, TEXT_INDEXES, "RAG_TEXT_INDEX"),
                                         (self.vectors, VECTOR_STORES, "RAG_VECTORS"),
                                         (self.records, RECORD_STORES, "RAG_RECORDS"),
                                         (self.metrics_host, HOSTS, "RAG_METRICS_HOST")):
            if value is not None and value not in allowed:
                raise ConfigError(f"{variable} is one of {', '.join(allowed)}")
        if self.progress_chunks < 0:
            raise ConfigError("RAG_PROGRESS_CHUNKS cannot be negative")
        if self.batch_cutoff_hours <= 0:
            raise ConfigError("RAG_BATCH_CUTOFF_HOURS must be positive")
        for value, variable in ((self.max_attempts, "RAG_MAX_ATTEMPTS"), (self.give_up_failures, "RAG_GIVE_UP_FAILURES"),
                                (self.store_rows, "RAG_STORE_ROWS"),
                                (self.partition_max_items, "RAG_PARTITION_MAX_ITEMS"),
                                (self.max_document_chars, "RAG_MAX_DOCUMENT_CHARS"),
                                (self.query_max_chars, "RAG_QUERY_MAX_CHARS"),
                                (self.query_max_words, "RAG_QUERY_MAX_WORDS"),
                                (self.postgres_max_connections, "RAG_POSTGRES_MAX_CONNECTIONS"),
                                (self.poll_interval_min, "RAG_POLL_INTERVAL_MIN")):
            if value < 1:
                raise ConfigError(f"{variable} must be at least 1")
        for value, variable in ((self.give_up_seconds, "RAG_GIVE_UP_SECONDS"),
                                (self.vector_timeout_seconds, "RAG_VECTOR_TIMEOUT_SECONDS"),
                                (self.aws_timeout_seconds, "RAG_AWS_TIMEOUT_SECONDS"),
                                (self.postgres_wait_seconds, "RAG_POSTGRES_WAIT_SECONDS"),
                                (self.postgres_idle_seconds, "RAG_POSTGRES_IDLE_SECONDS"),
                                (self.postgres_max_age_seconds, "RAG_POSTGRES_MAX_AGE_SECONDS")):
            if value <= 0:
                raise ConfigError(f"{variable} must be positive")
        if self.local_batch < 1:
            raise ConfigError("RAG_LOCAL_BATCH must be at least 1")
        if self.local_max_input_tokens < 1:
            raise ConfigError("RAG_LOCAL_MAX_INPUT_TOKENS must be at least 1")
        if self.text_index == "postgres" and not self.postgres_dsn:
            raise ConfigError("RAG_POSTGRES_DSN is required when RAG_TEXT_INDEX=postgres")
        if "sqlite" in (self.text_index, self.vectors, self.records) and not self.sqlite_path:
            raise ConfigError("RAG_SQLITE_PATH is required when a store is sqlite")

    def mode_for(self, kind: str) -> str:
        return self.type_modes.get(kind, self.default_mode)

    def min_terms_for(self, policy: str) -> int:
        return int(self.min_terms.get(policy, 1))

    def with_overrides(self, **overrides) -> "RagConfig":
        return replace(self, **overrides)

    @classmethod
    def from_env(cls, env: Optional[Mapping[str, str]] = None, **overrides) -> "RagConfig":
        env = os.environ if env is None else env

        def text(name: str) -> Optional[str]:
            value = env.get(name)
            return value.strip() if isinstance(value, str) and value.strip() else None

        def number(name: str, cast):
            value = text(name)
            if value is None:
                return None
            try:
                return cast(value)
            except ValueError:
                raise ConfigError(f"{name}: {value!r} is not a number") from None

        values: dict = {}
        for name, key, cast in (("RAG_RRF_K", "rrf_k", int), ("RAG_FLOOR", "floor", float),
                                ("RAG_CANDIDATES", "candidates", int),
                                ("RAG_QUERY_MAX_CHARS", "query_max_chars", int),
                                ("RAG_QUERY_MAX_WORDS", "query_max_words", int),
                                ("RAG_BATCH_CUTOFF_HOURS", "batch_cutoff_hours", float),
                                ("RAG_SWEEP_INTERVAL_MIN", "sweep_interval_min", int),
                                ("RAG_POLL_INTERVAL_MIN", "poll_interval_min", int),
                                ("RAG_SWEEP_MAX_ITEMS", "sweep_max_items", int),
                                ("RAG_PARTITION_MAX_ITEMS", "partition_max_items", int),
                                ("RAG_EMBED_PASS_CHUNKS", "embed_pass_chunks", int),
                                ("RAG_PROGRESS_CHUNKS", "progress_chunks", int),
                                ("RAG_STORE_ROWS", "store_rows", int),
                                ("RAG_VECTOR_TIMEOUT_SECONDS", "vector_timeout_seconds", float),
                                ("RAG_AWS_TIMEOUT_SECONDS", "aws_timeout_seconds", float),
                                ("RAG_MAX_DOCUMENT_CHARS", "max_document_chars", int),
                                ("RAG_MAX_ATTEMPTS", "max_attempts", int),
                                ("RAG_GIVE_UP_FAILURES", "give_up_failures", int),
                                ("RAG_GIVE_UP_SECONDS", "give_up_seconds", float),
                                ("RAG_POSTGRES_MAX_CONNECTIONS", "postgres_max_connections", int),
                                ("RAG_POSTGRES_WAIT_SECONDS", "postgres_wait_seconds", float),
                                ("RAG_POSTGRES_IDLE_SECONDS", "postgres_idle_seconds", float),
                                ("RAG_POSTGRES_MAX_AGE_SECONDS", "postgres_max_age_seconds", float),
                                ("RAG_LOCAL_BATCH", "local_batch", int),
                                ("RAG_LOCAL_MAX_INPUT_TOKENS", "local_max_input_tokens", int)):
            parsed = number(name, cast)
            if parsed is not None:
                values[key] = parsed
        for name, key in (("RAG_DEFAULT_MODE", "default_mode"), ("RAG_TEXT_INDEX", "text_index"),
                          ("RAG_VECTORS", "vectors"), ("RAG_RECORDS", "records"),
                          ("RAG_POSTGRES_DSN", "postgres_dsn"), ("RAG_SQLITE_PATH", "sqlite_path"),
                          ("RAG_MODELS_DIR", "models_dir"), ("RAG_TIKTOKEN_CACHE_DIR", "tiktoken_cache_dir"),
                          ("RAG_METRICS_HOST", "metrics_host")):
            value = text(name)
            if value is not None:
                values[key] = value
        if text("RAG_TYPE_MODES") is not None:
            values["type_modes"] = _parse_modes(text("RAG_TYPE_MODES"), "RAG_TYPE_MODES")
        if text("RAG_FLOORS") is not None:
            values["floors"] = _parse_floors(text("RAG_FLOORS"), "RAG_FLOORS")
        if text("RAG_MIN_TERMS") is not None:
            defaults = dict(cls.__dataclass_fields__["min_terms"].default_factory())
            values["min_terms"] = {**defaults, **_parse_min_terms(text("RAG_MIN_TERMS"), "RAG_MIN_TERMS")}
        unknown = set(overrides) - {f.name for f in fields(cls)}
        if unknown:
            raise ConfigError(f"unknown configuration: {', '.join(sorted(unknown))}")
        return cls(**{**values, **overrides})

    @classmethod
    def aws_timeout_from_env(cls, env: Optional[Mapping[str, str]] = None) -> float:
        """`aws_timeout_seconds` alone, for a module that makes its clients
        when it is imported: the rest of the environment may not be complete there."""
        name = "RAG_AWS_TIMEOUT_SECONDS"
        return cls.from_env({name: (os.environ if env is None else env).get(name, "")}).aws_timeout_seconds

    def __repr__(self) -> str:
        shown = {f.name: getattr(self, f.name) for f in fields(self) if f.name != "postgres_dsn"}
        shown["postgres_dsn"] = "***" if self.postgres_dsn else None
        return f"RagConfig({shown})"
