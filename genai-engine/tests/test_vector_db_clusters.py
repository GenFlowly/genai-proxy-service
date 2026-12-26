"""/vector-db/clusters/check reads a platform cluster's token and endpoint
itself, by row id (UA-508): the token in use or a rotation's staged one,
calls only an allowed https endpoint without following redirects, and
returns an outcome and a short reason, never the endpoint, the token or the
cluster's response text. No AWS or cluster is reached."""
import json
import unittest
from unittest.mock import patch

import httpx

import routes.vector_db_clusters as clusters
from tests.service_auth_support import guarded_app, signed_client

ENDPOINT = "https://in03-abc.serverless.gcp-us-west1.cloud.zilliz.com"
TOKEN = "zilliz-" + "token-TEST0123456789"  # joined at run time: no token-shaped literal in the source
STAGED = "zilliz-" + "token-NEW9876543210"


def _app():
    return guarded_app(clusters.router)


def _cluster(key_id="SAK1", **extra) -> dict:
    row = {"keyId": key_id, "kind": "VECTOR_DB", "status": "ACTIVE",
           "encryptedKey": f"cipher:{TOKEN}", "encryptedEndpoint": f"cipher:{ENDPOINT}"}
    row.update(extra)
    return row


class ClusterCheckTest(unittest.TestCase):
    def setUp(self):
        self.rows = {"SAK1": _cluster()}
        self.others = []
        self.calls = []
        self.answers = {}
        for patcher in (
            patch.object(clusters, "_row", side_effect=lambda key_id: self.rows.get(key_id)),
            patch.object(clusters, "_live_cluster_rows", side_effect=lambda: self.others),
            patch.object(clusters, "_decrypt", side_effect=lambda c, key_id: c.removeprefix("cipher:")),
            patch.object(clusters, "_client", side_effect=self._client),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = signed_client(_app())
        self.client.headers["X-Service-Scope"] = "admin"

    def _client(self):
        def handle(request: httpx.Request) -> httpx.Response:
            self.calls.append(request)
            status, body = self.answers.get(request.url.path, (200, {"code": 0, "data": []}))
            return httpx.Response(status, json=body) if isinstance(body, dict) else httpx.Response(status, text=body)
        return httpx.AsyncClient(transport=httpx.MockTransport(handle), follow_redirects=False)

    def _check(self, **body):
        response = self.client.post("/vector-db/clusters/check", json={"platform_key_id": "SAK1", **body})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_an_accepted_token_lists_the_collections_with_the_stored_token(self):
        self.answers["/v2/vectordb/collections/list"] = (200, {"code": 0, "data": ["notes", "memories"]})
        out = self._check()
        self.assertEqual(out["outcome"], "ok")
        self.assertEqual(out["collections"], ["notes", "memories"])
        self.assertIsNone(out["rows"])
        self.assertEqual(str(self.calls[0].url), ENDPOINT + "/v2/vectordb/collections/list")
        self.assertEqual(self.calls[0].headers["authorization"], f"Bearer {TOKEN}")

    def test_a_rotation_checks_the_staged_token(self):
        self.rows["SAK1"] = _cluster(stagedEncryptedKey=f"cipher:{STAGED}")
        self.assertEqual(self._check(staged=True)["outcome"], "ok")
        self.assertEqual(self.calls[0].headers["authorization"], f"Bearer {STAGED}")

    def test_no_staged_token_is_a_conflict(self):
        response = self.client.post("/vector-db/clusters/check", json={"platform_key_id": "SAK1", "staged": True})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.calls, [])

    def test_an_unknown_or_non_cluster_row_is_not_found(self):
        self.rows["SAK2"] = {"keyId": "SAK2", "kind": "LLM", "encryptedKey": "cipher:x"}
        for key_id in ("SAK2", "SAK9"):
            response = self.client.post("/vector-db/clusters/check", json={"platform_key_id": key_id})
            self.assertEqual(response.status_code, 404)
        self.assertEqual(self.calls, [])

    def test_a_refusal_comes_back_as_a_short_reason_without_the_clusters_text(self):
        for path_answer, reason in (((401, {"message": f"bad token {TOKEN}"}), "HTTP 401"),
                                    ((200, {"code": 1800, "message": f"token {TOKEN} invalid"}), "code 1800")):
            self.calls.clear()
            self.answers["/v2/vectordb/collections/list"] = path_answer
            out = self._check()
            self.assertEqual((out["outcome"], out["reason"]), ("rejected", reason))
            self.assertNotIn(TOKEN, json.dumps(out))
            self.assertNotIn(ENDPOINT, json.dumps(out))

    def test_a_5xx_or_a_non_json_answer_is_unavailable(self):
        for answer in ((503, {"code": 0}), (200, "<html>maintenance</html>")):
            self.answers["/v2/vectordb/collections/list"] = answer
            self.assertEqual(self._check()["outcome"], "unavailable")

    def test_a_redirect_is_not_followed(self):
        self.answers["/v2/vectordb/collections/list"] = (302, {"code": 0})
        out = self._check()
        self.assertEqual((out["outcome"], out["reason"]), ("rejected", "HTTP 302"))
        self.assertEqual(len(self.calls), 1)

    def test_rows_are_counted_across_collections_and_unknown_when_one_count_fails(self):
        self.answers["/v2/vectordb/collections/list"] = (200, {"code": 0, "data": ["a", "b"]})
        self.answers["/v2/vectordb/collections/get_stats"] = (200, {"code": 0, "data": {"rowCount": 7}})
        self.assertEqual(self._check(count_rows=True)["rows"], 14)
        self.answers["/v2/vectordb/collections/get_stats"] = (503, {"code": 0})
        self.assertIsNone(self._check(count_rows=True)["rows"])

    def test_another_live_cluster_on_the_same_endpoint_is_a_duplicate_and_no_call_is_made(self):
        self.others = [_cluster("SAK1"), _cluster("SAK7", encryptedEndpoint=f"cipher:{ENDPOINT.upper()}/")]
        out = self._check(unique_endpoint=True)
        self.assertEqual((out["outcome"], out["duplicate_of"]), ("duplicate", "SAK7"))
        self.assertEqual(self.calls, [])

    def test_a_stored_endpoint_outside_the_allowed_hosts_is_never_called(self):
        for endpoint in ("http://in03.zillizcloud.com", "https://169.254.169.254", "https://localhost",
                         "https://evil.example.com", "https://a.zillizcloud.com:8080", "https://a.zillizcloud.com/path"):
            self.rows["SAK1"] = _cluster(encryptedEndpoint=f"cipher:{endpoint}")
            out = self._check()
            self.assertEqual((out["outcome"], out["reason"]), ("rejected", "endpoint not allowed"), endpoint)
        self.assertEqual(self.calls, [])


class NormalizeEndpointTest(unittest.TestCase):
    def test_the_proxys_rule(self):
        self.assertEqual(clusters.normalize_endpoint(" HTTPS://In03-X.Zillizcloud.com/ "), "https://in03-x.zillizcloud.com")
        self.assertEqual(clusters.normalize_endpoint("https://x.zilliz.com:19530"), "https://x.zilliz.com:19530")
        for bad in (None, "", "https://user@x.zilliz.com", "https://x.zilliz.com?q=1", "https://x.zilliz.com#f",
                    "https://[::1]", "https://10.0.0.1", "https://x.zilliz.com:22", "ftp://x.zilliz.com",
                    "https://in03-abc.cloud.zilliz.com.evil.example", "https://evilzilliz.com", "in03-abc.cloud.zilliz.com",
                    "https://in03-abc.cloud.zilliz.com/v2/vectordb", "https://127.0.0.1"):
            self.assertIsNone(clusters.normalize_endpoint(bad), bad)

    def test_the_host_suffixes_come_from_the_environment(self):
        with patch.dict("os.environ", {"PLATFORM_VECTOR_DB_HOST_SUFFIXES": "milvus.internal.test"}):
            self.assertEqual(clusters.normalize_endpoint("https://a.milvus.internal.test"), "https://a.milvus.internal.test")
            self.assertIsNone(clusters.normalize_endpoint("https://a.zillizcloud.com"))


if __name__ == "__main__":
    unittest.main()
