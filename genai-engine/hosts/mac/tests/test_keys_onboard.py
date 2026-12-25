"""Keys, models and the first run as This Mac against a real sidecar and a
fake host (UA-615, UA-616): a key typed in Settings goes to the vault through
the host socket and nowhere else, the model list and /onboard follow it, a
Chat turn runs on it, and consent and the wizard's flags are the partition's."""
import json
import os
import unittest

from hosts.mac.tests.harness import FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn

GOOD = "sk-good-" + "g" * 24
BAD = "sk-bad-" + "b" * 24


class KeysAndOnboardTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("eng")
        cls.sidecar = Sidecar(cls.base)
        cls.script = Script()
        cls.script.default_keys = set()
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, cls.script).start()
        cls.sidecar.start()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def get(self, path):
        from hosts.mac.tests.harness import IDENTITY

        return self.sidecar.get(path, headers={"X-Identity": IDENTITY})

    def test_1_a_fresh_mac_opens_on_consent_and_the_wizard_with_no_keys(self):
        onboard = self.sidecar.post("/api/v1/onboard", json={}).json()
        self.assertEqual(onboard["customerId"], "local")
        self.assertEqual(onboard["customerName"], "This Mac")
        self.assertIs(onboard["onboardingCompleted"], False)
        self.assertIs(onboard["aiDataConsentRequired"], True)
        self.assertEqual([(s["aiVendor"], s["status"]) for s in onboard["aiVendorAPIKeyStatusList"]],
                         [("OPENAI", "API Key is not set"), ("CLAUDE", "API Key is not set"),
                          ("GEMINI", "API Key is not set")])
        self.assertEqual(onboard["vectorDBConfigStatusList"], [])
        models = self.get("/api/v1/models?vendors=OPENAI,xai").json()
        self.assertEqual(models, {"aiVendorModelList": [{"aiVendor": "OPENAI", "modelsList": []},
                                                        {"aiVendor": "xai", "modelsList": []}]})

    def test_2_a_refused_key_is_not_kept_and_a_taken_one_lists_its_models(self):
        refused = self.sidecar.post("/api/v1/store-api-key", json={"aiVendor": "OPENAI", "apiKey": BAD}).json()
        self.assertEqual(refused["apiKeyStatus"]["status"], "API key is not valid")
        self.assertEqual(refused["apiKeyStatus"]["code"], "KEY_REJECTED")
        self.assertFalse(refused["apiKeyStatus"]["updateSuccessful"])
        self.assertEqual(self.script.vault, {})

        taken = self.sidecar.post("/api/v1/store-api-key", json={"aiVendor": "OPENAI", "apiKey": GOOD}).json()
        self.assertEqual(taken["apiKeyStatus"]["status"], "API key is valid")
        self.assertTrue(taken["apiKeyStatus"]["updateSuccessful"])
        self.assertEqual(self.script.vault, {("local", "llm", "openai"): GOOD})
        self.assertTrue(all(c["staged"] and c["auth"] == "Bearer gateway" for c in self.script.key_checks))

        models = self.get("/api/v1/models?vendors=OPENAI").json()["aiVendorModelList"][0]
        self.assertEqual(models["aiVendor"], "OPENAI")
        self.assertIn("gpt-4o", models["modelsList"])
        # The first key switches its vendor on: its default model selected, first in the failover order, mirrored
        # into the profile's preferred models, so the Chat home's Models card is ready without a toggle (UA-667).
        from hosts.mac import keys

        onboard = self.sidecar.post("/api/v1/onboard", json={}).json()
        openai = onboard["aiVendorAPIKeyStatusList"][0]
        self.assertEqual((openai["status"], openai["selectedModel"], openai["priority"]),
                         ("API key is valid", keys.default_model("openai"), 1))
        self.assertEqual(onboard["aiConfigPreferences"]["preferredModels"],
                         [{"aiVendor": "OPENAI", "model": keys.default_model("openai")}])

    def test_2b_a_second_vendor_takes_the_next_place_and_a_key_saved_again_keeps_its_settings(self):
        from hosts.mac import keys

        taken = self.sidecar.post("/api/v1/store-api-key", json={"aiVendor": "CLAUDE", "apiKey": GOOD}).json()
        self.assertEqual((taken["apiKeyStatus"]["selectedModel"], taken["apiKeyStatus"]["priority"]),
                         (keys.default_model("anthropic"), 2))
        self.sidecar.post("/api/v1/store-api-key", json={"aiVendor": "OPENAI", "apiKey": GOOD + "2"})
        onboard = self.sidecar.post("/api/v1/onboard", json={}).json()
        by_vendor = {s["aiVendor"]: (s["selectedModel"], s["priority"]) for s in onboard["aiVendorAPIKeyStatusList"]}
        self.assertEqual(by_vendor["OPENAI"], (keys.default_model("openai"), 1))
        self.assertEqual(by_vendor["CLAUDE"], (keys.default_model("anthropic"), 2))
        self.assertEqual([m["aiVendor"] for m in onboard["aiConfigPreferences"]["preferredModels"]], ["OPENAI", "CLAUDE"])

    def test_3_a_chat_turn_runs_on_the_key_the_sidecar_never_held(self):
        self.script.answers["Capital of France"] = "Paris."
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "mac",
                "prompt": {"prompt": "Capital of France?"}}
        response, frames = stream_turn(self.sidecar, body)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "Paris.")
        self.assertEqual(self.script.calls[-1]["auth"], "Bearer gateway")
        with open(os.path.join(self.sidecar.data_dir, "engine.sqlite"), "rb") as f:
            self.assertNotIn(GOOD.encode(), f.read())
        for name in os.listdir(self.sidecar.data_dir):
            path = os.path.join(self.sidecar.data_dir, name)
            if os.path.isfile(path):
                with open(path, "rb") as f:
                    self.assertNotIn(GOOD.encode(), f.read(), name)
        self.assertNotIn(GOOD, self.sidecar.logs())

    def test_4_the_vendor_config_and_preferences_are_kept_and_mirrored(self):
        missing = self.sidecar.post("/api/v1/store-vendor-config",
                                    json={"aiVendor": "GEMINI", "model": "gemini-x", "priority": 1})
        self.assertEqual((missing.status_code, missing.json()["code"]), (409, "KEY_VENDOR_KEY_MISSING"))
        self.assertEqual(self.sidecar.post("/api/v1/store-vendor-config",
                                           json={"aiVendor": "OPENAI", "model": " ", "priority": 1}).json()["code"],
                         "KEY_MODEL_BLANK")
        ok = self.sidecar.post("/api/v1/store-vendor-config",
                               json={"aiVendor": "OPENAI", "model": "gpt-4o", "priority": 1, "thinkingLevel": "low"})
        self.assertEqual(ok.json(), {"status": "success"})
        self.sidecar.post("/api/v1/save-ai-config", json={"aiConfigPreferences": {"preferredAgentId": "g1",
                                                                                   "indexChats": True}})
        self.sidecar.post("/api/v1/save-ai-config", json={"aiConfigPreferences": {"preferredAgentId": ""}})
        onboard = self.sidecar.post("/api/v1/onboard", json={}).json()
        from hosts.mac import keys

        self.assertEqual(onboard["aiConfigPreferences"]["indexChats"], True)
        self.assertEqual(sorted(onboard["aiConfigPreferences"]["preferredModels"], key=lambda m: m["aiVendor"]),
                         [{"aiVendor": "CLAUDE", "model": keys.default_model("anthropic")},
                          {"aiVendor": "OPENAI", "model": "gpt-4o", "thinkingLevel": "low"}])
        openai = onboard["aiVendorAPIKeyStatusList"][0]
        self.assertEqual((openai["selectedModel"], openai["priority"], openai["thinkingLevel"]), ("gpt-4o", 1, "low"))
        row = self.sidecar.db().execute("SELECT body FROM items WHERE tbl = 'VendorKeys' AND pk = 'llm/openai'").fetchone()
        meta = json.loads(row[0])
        self.assertEqual((meta["vendor"], meta["customerId"]), ("openai", "local"))
        self.assertTrue(meta["updatedAt"] and meta["setOn"])
        self.assertNotIn(GOOD, row[0])

    def test_5_consent_and_the_wizard_are_recorded_in_the_partition(self):
        at = self.sidecar.post("/api/v1/profile/ai-data-consent").json()["aiDataConsentAt"]
        self.assertTrue(at.endswith("Z"))
        self.sidecar.post("/api/v1/profile/onboarding-completed")
        onboard = self.sidecar.post("/api/v1/onboard", json={}).json()
        self.assertEqual((onboard["aiDataConsentRequired"], onboard["aiDataConsentAt"], onboard["onboardingCompleted"]),
                         (False, at, True))
        self.assertEqual(self.get("/api/v1/profile").json(),
                         {"customerId": "local", "name": "This Mac", "isDiscoverable": False})

    def test_6_embedding_vector_db_and_unknown_routes(self):
        statuses = self.get("/api/v1/embedding-keys").json()["statuses"]
        self.assertEqual([(s["vendor"], s["isAPIKeyValid"]) for s in statuses],
                         [("OPENAI", True), ("VOYAGE", False), ("HUGGINGFACE", False)])
        voyage = self.sidecar.post("/api/v1/store-embedding-key", json={"vendor": "VOYAGE", "apiKey": GOOD}).json()
        self.assertTrue(voyage["keyStatus"]["updateSuccessful"])
        self.assertEqual(self.script.vault[("local", "embedding", "voyage")], GOOD)
        hf = self.sidecar.post("/api/v1/store-embedding-key", json={"vendor": "HUGGINGFACE", "apiKey": "hf_" + "h" * 20})
        self.assertTrue(hf.json()["keyStatus"]["updateSuccessful"])
        with self.sidecar.client() as c:
            from hosts.mac.tests.harness import IDENTITY

            self.assertEqual(c.delete("/api/v1/embedding-keys/VOYAGE", headers={"X-Identity": IDENTITY}).json()["code"],
                             "KEY_EMBEDDING_KEY_NOT_DELETABLE")
            self.assertEqual(c.delete("/api/v1/embedding-keys/HUGGINGFACE", headers={"X-Identity": IDENTITY}).status_code, 204)
        self.assertNotIn(("local", "embedding", "huggingface"), self.script.vault)

        stored = self.sidecar.post("/api/v1/store-vector-db-config",
                                   json={"vendor": "ZILLIZ", "endpoint": "https://z.example", "token": "zt-" + "z" * 20})
        self.assertEqual(stored.json()["configStatus"]["status"], "PRESENT")
        onboard = self.sidecar.post("/api/v1/onboard", json={}).json()
        self.assertEqual(onboard["vectorDBConfigStatusList"],
                         [{"vendor": "ZILLIZ", "isConfigValid": True, "status": "PRESENT", "updateSuccessful": False}])

        unknown = self.get("/api/v1/nothing-here")
        self.assertEqual((unknown.status_code, unknown.json()), (404, {"code": "ENGINE_ROUTE_UNKNOWN"}))
        providers = self.get("/api/v1/providers").json()["providers"]
        self.assertTrue({"openai", "anthropic", "gemini"} <= {p["id"] for p in providers})
        self.assertNotIn("bedrock", {p["id"] for p in providers})


if __name__ == "__main__":
    unittest.main()
