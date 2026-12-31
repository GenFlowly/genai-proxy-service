import unittest

from encoding_library.core import ConfigError, Rag, RagConfig, UnknownKind, embed_everything
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, POLICY_RECALL, POLICY_SEARCH, POLICY_TOOL
from encoding_library.core.search.policy import GRANULARITY_CHUNK, GRANULARITY_ITEM, recall_policy, search_policy, tool_policy
from encoding_library.core.registry import ModelSpec


class RagConfigTest(unittest.TestCase):
    def test_defaults(self):
        config = RagConfig()
        self.assertEqual(config.rrf_k, 60)
        self.assertEqual(config.floor, 0.6)
        self.assertEqual((config.min_terms_for(POLICY_SEARCH), config.min_terms_for(POLICY_TOOL),
                          config.min_terms_for(POLICY_RECALL)), (1, 2, 2))
        self.assertEqual(config.batch_cutoff_hours, 12.0)
        self.assertEqual(config.mode_for("anything"), MODE_BATCH)

    def test_the_lambda_shape_from_env(self):
        config = RagConfig.from_env({
            "RAG_TEXT_INDEX": "postgres", "RAG_VECTORS": "zilliz", "RAG_RECORDS": "dynamo",
            "RAG_POSTGRES_DSN": "postgresql://u@h/db?sslmode=verify-full", "RAG_METRICS_HOST": "lambda",
            "RAG_TYPE_MODES": "conversation:batch, memory:batch,instruction:sync,part:sync",
            "RAG_BATCH_CUTOFF_HOURS": "6", "RAG_SWEEP_MAX_ITEMS": "500",
        })
        self.assertEqual(config.mode_for("instruction"), MODE_SYNC)
        self.assertEqual(config.mode_for("conversation"), MODE_BATCH)
        self.assertEqual((config.batch_cutoff_hours, config.sweep_max_items), (6.0, 500))

    def test_the_retry_limits_from_env(self):
        config = RagConfig()
        self.assertEqual((config.max_attempts, config.give_up_failures, config.give_up_seconds), (8, 25, 30.0))
        env = {"RAG_MAX_ATTEMPTS": "5", "RAG_GIVE_UP_FAILURES": "10", "RAG_GIVE_UP_SECONDS": "12.5"}
        config = RagConfig.from_env(env)
        self.assertEqual((config.max_attempts, config.give_up_failures, config.give_up_seconds), (5, 10, 12.5))

    def test_the_time_of_a_request_to_the_vector_store_from_env(self):
        self.assertEqual(RagConfig().vector_timeout_seconds, 10.0)
        self.assertEqual(RagConfig.from_env({"RAG_VECTOR_TIMEOUT_SECONDS": "2.5"}).vector_timeout_seconds, 2.5)

    def test_the_time_of_a_request_to_aws_from_env(self):
        self.assertEqual((RagConfig().aws_timeout_seconds, RagConfig.aws_timeout_from_env({})), (2.0, 2.0))
        env = {"RAG_AWS_TIMEOUT_SECONDS": "0.5", "RAG_TYPE_MODES": "not asked for here"}
        self.assertEqual(RagConfig.aws_timeout_from_env(env), 0.5)
        del env["RAG_TYPE_MODES"]
        self.assertEqual(RagConfig.from_env(env).aws_timeout_seconds, 0.5)

    def test_how_much_of_a_query_is_read_from_env(self):
        config = RagConfig()
        self.assertEqual((config.query_max_chars, config.query_max_words), (32_000, 1_000))
        config = RagConfig.from_env({"RAG_QUERY_MAX_CHARS": "4000", "RAG_QUERY_MAX_WORDS": "300"})
        self.assertEqual((config.query_max_chars, config.query_max_words), (4_000, 300))

    def test_the_postgres_connections_from_env(self):
        def of(config):
            return (config.postgres_max_connections, config.postgres_wait_seconds, config.postgres_idle_seconds,
                    config.postgres_max_age_seconds)

        self.assertEqual(of(RagConfig()), (4, 5.0, 120.0, 1800.0))
        self.assertEqual(of(RagConfig.from_env({
            "RAG_POSTGRES_MAX_CONNECTIONS": "1", "RAG_POSTGRES_WAIT_SECONDS": "2.5", "RAG_POSTGRES_IDLE_SECONDS": "60",
            "RAG_POSTGRES_MAX_AGE_SECONDS": "600"})), (1, 2.5, 60.0, 600.0))

    def test_the_engine_shape_from_env(self):
        config = RagConfig.from_env({"RAG_TEXT_INDEX": "postgres", "RAG_VECTORS": "zilliz", "RAG_RECORDS": "dynamo",
                                     "RAG_POSTGRES_DSN": "postgresql://h/db", "RAG_METRICS_HOST": "engine",
                                     "RAG_FLOOR": "0.55", "RAG_MIN_TERMS": "tool:3"})
        self.assertEqual(config.floor, 0.55)
        self.assertEqual((config.min_terms_for(POLICY_TOOL), config.min_terms_for(POLICY_RECALL)), (3, 2))

    def test_the_mac_shape_from_env(self):
        config = RagConfig.from_env({"RAG_TEXT_INDEX": "sqlite", "RAG_VECTORS": "sqlite", "RAG_RECORDS": "sqlite",
                                     "RAG_SQLITE_PATH": "/data/engine.sqlite", "RAG_MODELS_DIR": "/models",
                                     "RAG_TIKTOKEN_CACHE_DIR": "/engine/tiktoken", "RAG_METRICS_HOST": "mac",
                                     "RAG_DEFAULT_MODE": "sync", "RAG_LOCAL_BATCH": "1",
                                     "RAG_LOCAL_MAX_INPUT_TOKENS": "1500"})
        self.assertEqual((config.sqlite_path, config.models_dir), ("/data/engine.sqlite", "/models"))
        self.assertEqual(config.default_mode, "sync")
        self.assertEqual((config.local_batch, config.local_max_input_tokens), (1, 1500))
        self.assertEqual(RagConfig().local_max_input_tokens, 2048)

    def test_errors_name_the_variable(self):
        cases = {
            "RAG_TYPE_MODES": {"RAG_TYPE_MODES": "conversation:later"},
            "RAG_TEXT_INDEX": {"RAG_TEXT_INDEX": "opensearch"},
            "RAG_POSTGRES_DSN": {"RAG_TEXT_INDEX": "postgres"},
            "RAG_SQLITE_PATH": {"RAG_VECTORS": "sqlite"},
            "RAG_FLOOR": {"RAG_FLOOR": "high"},
            "RAG_BATCH_CUTOFF_HOURS": {"RAG_BATCH_CUTOFF_HOURS": "0"},
            "RAG_METRICS_HOST": {"RAG_METRICS_HOST": "phone"},
            "RAG_MAX_ATTEMPTS": {"RAG_MAX_ATTEMPTS": "0"},
            "RAG_GIVE_UP_FAILURES": {"RAG_GIVE_UP_FAILURES": "0"},
            "RAG_STORE_ROWS": {"RAG_STORE_ROWS": "0"},
            "RAG_PARTITION_MAX_ITEMS": {"RAG_PARTITION_MAX_ITEMS": "0"},
            "RAG_PROGRESS_CHUNKS": {"RAG_PROGRESS_CHUNKS": "-1"},
            "RAG_MAX_DOCUMENT_CHARS": {"RAG_MAX_DOCUMENT_CHARS": "0"},
            "RAG_QUERY_MAX_CHARS": {"RAG_QUERY_MAX_CHARS": "0"},
            "RAG_QUERY_MAX_WORDS": {"RAG_QUERY_MAX_WORDS": "0"},
            "RAG_GIVE_UP_SECONDS": {"RAG_GIVE_UP_SECONDS": "0"},
            "RAG_VECTOR_TIMEOUT_SECONDS": {"RAG_VECTOR_TIMEOUT_SECONDS": "0"},
            "RAG_AWS_TIMEOUT_SECONDS": {"RAG_AWS_TIMEOUT_SECONDS": "0"},
            "RAG_POLL_INTERVAL_MIN": {"RAG_POLL_INTERVAL_MIN": "0"},
            "RAG_POSTGRES_MAX_CONNECTIONS": {"RAG_POSTGRES_MAX_CONNECTIONS": "0"},
            "RAG_POSTGRES_WAIT_SECONDS": {"RAG_POSTGRES_WAIT_SECONDS": "0"},
            "RAG_POSTGRES_IDLE_SECONDS": {"RAG_POSTGRES_IDLE_SECONDS": "soon"},
            "RAG_POSTGRES_MAX_AGE_SECONDS": {"RAG_POSTGRES_MAX_AGE_SECONDS": "-1"},
            "RAG_LOCAL_BATCH": {"RAG_LOCAL_BATCH": "0"},
            "RAG_LOCAL_MAX_INPUT_TOKENS": {"RAG_LOCAL_MAX_INPUT_TOKENS": "0"},
        }
        for variable, env in cases.items():
            with self.subTest(variable=variable):
                with self.assertRaises(ConfigError) as raised:
                    RagConfig.from_env(env)
                self.assertIn(variable, str(raised.exception))

    def test_overrides_win_and_unknown_ones_are_refused(self):
        self.assertEqual(RagConfig.from_env({"RAG_RRF_K": "10"}, rrf_k=20).rrf_k, 20)
        with self.assertRaises(ConfigError):
            RagConfig.from_env({}, no_such_setting=1)

    def test_the_dsn_is_never_shown(self):
        config = RagConfig(text_index="postgres", postgres_dsn="postgresql://user:hunter2@host/db")
        self.assertNotIn("hunter2", repr(config))


class KindsAndPoliciesTest(unittest.TestCase):
    def _rag(self, **config):
        return Rag(RagConfig(**config), text=object(), may_embed=embed_everything)

    def test_a_kind_takes_its_mode_from_registration_then_configuration(self):
        rag = self._rag(type_modes={"conversation": MODE_BATCH, "instruction": MODE_SYNC})
        rag.register_kind("conversation", group_key="conversation_key")
        rag.register_kind("instruction")
        rag.register_kind("part", mode=MODE_SYNC)
        self.assertEqual([rag.mode_for(k) for k in ("conversation", "instruction", "part")],
                         [MODE_BATCH, MODE_SYNC, MODE_SYNC])
        self.assertEqual(rag.kind("conversation").group_key, "conversation_key")
        rag.validate()

    def test_an_unregistered_kind_is_an_error_at_registration_time(self):
        rag = self._rag(type_modes={"memory": MODE_BATCH})
        rag.register_kind("conversation")
        with self.assertRaises(UnknownKind):
            rag.validate()
        with self.assertRaises(UnknownKind):
            rag.mode_for("memory")
        with self.assertRaises(ValueError):
            rag.register_kind("memory", mode="later")

    def test_policies(self):
        config = RagConfig()
        self.assertEqual((search_policy(config).min_terms, search_policy(config).granularity), (1, GRANULARITY_ITEM))
        self.assertEqual((tool_policy(config).min_terms, tool_policy(config).granularity), (2, GRANULARITY_CHUNK))
        self.assertEqual((recall_policy(config).min_terms, recall_policy(config).granularity), (2, GRANULARITY_ITEM))

    def test_the_floor_is_the_call_s_then_the_model_s_then_the_configured_one(self):
        config = RagConfig(floor=0.6)
        granite = ModelSpec(id="g", vendor="onnx", name="g", dims=384, max_tokens=512, floor=0.45)
        plain = ModelSpec(id="v/x", vendor="v", name="x", dims=8, max_tokens=100)
        self.assertEqual(search_policy(config).floor_for(config, granite), 0.45)
        self.assertEqual(search_policy(config).floor_for(config, plain), 0.6)
        self.assertEqual(search_policy(config).floor_for(config, None), 0.6)
        self.assertEqual(search_policy(config, floor=0.2).floor_for(config, granite), 0.2)

    def test_a_policy_s_own_floor_stands_over_the_model_s_and_under_the_call_s(self):
        config = RagConfig.from_env({"RAG_FLOORS": " search:0.3, recall:0.5 ,"})
        granite = ModelSpec(id="g", vendor="onnx", name="g", dims=384, max_tokens=512, floor=0.45)
        self.assertEqual(search_policy(config).floor_for(config, granite), 0.3)
        self.assertEqual(tool_policy(config).floor_for(config, granite), 0.45)
        self.assertEqual(recall_policy(config).floor_for(config, None), 0.5)
        self.assertEqual(search_policy(config, floor=0.0).floor_for(config, granite), 0.0)
        for value in ("search", "search:high", "search:1.5", "bar:0.5", "search:nan"):
            with self.subTest(value=value), self.assertRaisesRegex(ConfigError, "RAG_FLOORS"):
                RagConfig.from_env({"RAG_FLOORS": value})


if __name__ == "__main__":
    unittest.main()
