"""Voice on the Mac (UA-621): the Realtime client secret minted and the page's
WebRTC offer sent on through Electron's gateway with the partition's key, and
the call's sideband opened through the gateway's WebSocket, against a fake
Realtime endpoint on the fake host."""
import time
import unittest

from hosts.mac.tests.harness import IDENTITY, FakeHost, Script, Sidecar, cleanup, short_dir


class VoiceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("vox")
        cls.sidecar = Sidecar(cls.base)
        cls.script = Script()
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, cls.script).start()
        cls.sidecar.start()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def setUp(self):
        self.script.realtime.clear()
        self.script.realtime_fail_with_transcription = False

    def post(self, path: str, body: dict):
        return self.sidecar.post(path, json=body, headers={"X-Identity": IDENTITY})

    def test_the_client_secret_is_minted_through_the_gateway_and_transcription_is_best_effort(self):
        self.script.realtime_fail_with_transcription = True
        answer = self.post("/api/v1/voice/client-secret", {"model": "gpt-realtime-2.1", "instructions": "Be brief.",
                                                           "voice": "marin", "inputTranscriptionModel": "whisper-1"})
        self.assertEqual(answer.json(), {"value": "ek_test_secret", "expiresAt": 1999999999, "model": "gpt-realtime-2.1"})
        first, second = self.script.realtime
        self.assertEqual((first["auth"], first["partition"]), ("Bearer gateway", "local"))
        self.assertEqual(first["body"]["session"]["audio"]["input"], {"transcription": {"model": "whisper-1"}})
        self.assertEqual(second["body"]["session"], {"type": "realtime", "model": "gpt-realtime-2.1",
                                                     "instructions": "Be brief.", "audio": {"output": {"voice": "marin"}}})
        self.assertEqual(self.post("/api/v1/voice/client-secret", {"model": "m"}).json(),
                         {"code": "VOICE_MODEL_AND_INSTRUCTIONS_REQUIRED"})

    def test_the_pages_offer_goes_to_the_vendor_and_the_sideband_counts_the_calls_usage(self):
        offer = self.post("/api/v1/voice/calls", {"sdp": "v=0 offer", "model": "gpt-realtime-2.1",
                                                   "instructions": "Be brief.", "voice": "marin"})
        self.assertEqual(offer.json(), {"sdp": "v=0 answer", "callId": "rtc_test1"})
        [call] = self.script.realtime
        self.assertEqual((call["auth"], call["sdp"], call["session"]["model"]), ("Bearer gateway", "v=0 offer", "gpt-realtime-2.1"))

        attached = self.post("/api/v1/voice/calls/attach", {"callId": "rtc_test1",
                                                            "sessionUpdate": {"instructions": "Be briefer."}})
        self.assertTrue(attached.json()["attached"], attached.json())
        sideband = next(e for e in self.script.realtime if e["kind"] == "sideband")
        self.assertEqual((sideband["call_id"], sideband["auth"], sideband["partition"]), ("rtc_test1", "Bearer gateway", "local"))
        self.assertEqual(self.post("/api/v1/voice/calls/events", {"callId": "rtc_test1", "events": [
            {"type": "response.create"}]}).json(), {"sent": 1})
        self.assertEqual(self.post("/api/v1/voice/calls/events", {"callId": "rtc_test1", "events": [
            {"type": "input_audio_buffer.append"}]}).json()["sent"], 0)
        deadline = time.time() + 10
        status = {}
        while time.time() < deadline:
            status = self.post("/api/v1/voice/calls/status", {"callId": "rtc_test1"}).json()
            if status.get("usage", {}).get("responses") == 2:
                break
            time.sleep(0.1)
        # The model's function call gets the no-webhook answer and a new response: two responses.
        self.assertEqual(status["usage"]["total_tokens"], 24)
        self.assertEqual(status["usage"]["input_audio_tokens"], 8)
        self.assertEqual(status["tool_calls_relayed"], 1)
        sent = [e["event"] for e in self.script.realtime if e["kind"] == "event"]
        self.assertEqual(sent[0], {"type": "session.update", "session": {"instructions": "Be briefer."}})
        self.assertIn("function_call_output", [e.get("item", {}).get("type") for e in sent])
        final = self.post("/api/v1/voice/calls/detach", {"callId": "rtc_test1"}).json()
        self.assertEqual(final["usage"]["responses"], 2)
        self.assertEqual(self.post("/api/v1/voice/calls/status", {"callId": "rtc_test1"}).json(),
                         {"attached": False, "error": "Unknown call"})

    def test_another_partition_never_sees_this_ones_call(self):
        other = '{"mode": "signedIn", "partition": "cust-2", "user": {"id": "cust-2", "name": "B", "email": null}}'
        self.post("/api/v1/voice/calls", {"sdp": "v=0 offer", "model": "m", "instructions": "i"})
        self.assertTrue(self.post("/api/v1/voice/calls/attach", {"callId": "rtc_test1"}).json()["attached"])
        response = self.sidecar.post("/api/v1/voice/calls/status", json={"callId": "rtc_test1"}, headers={"X-Identity": other})
        self.assertEqual(response.json(), {"attached": False, "error": "Unknown call"})
        self.post("/api/v1/voice/calls/detach", {"callId": "rtc_test1"})


if __name__ == "__main__":
    unittest.main()
