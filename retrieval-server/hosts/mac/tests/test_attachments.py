"""Attachments as This Mac (UA-622): the proxy's upload and view routes with
same-origin URLs, the bytes in the blobs folder under the cloud's key, the
GenerationRequestValidator's checks on a turn, and an image and a PDF read
from the folder into a Chat turn to the vendor."""
import base64
import io
import json
import os
import unittest

from hosts.mac.tests.harness import IDENTITY, FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn

OTHER = json.dumps({"mode": "signedIn", "partition": "cust-2", "user": {"id": "cust-2", "name": "B", "email": None}})


def png() -> bytes:
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGB", (4, 4), (200, 30, 30)).save(out, format="PNG")
    return out.getvalue()


def pdf() -> bytes:
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"]
    out, offsets = io.BytesIO(), []
    out.write(b"%PDF-1.4\n")
    for i, body in enumerate(objects, start=1):
        offsets.append(out.tell())
        out.write(b"%d 0 obj\n" % i + body + b"\nendobj\n")
    xref = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1))
    for offset in offsets:
        out.write(b"%010d 00000 n \n" % offset)
    out.write(b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref))
    return out.getvalue()


PDF_AGENT = "GRpdf"


def _pdf_agent() -> dict:
    nodes = [
        {"nodeId": "writer", "nodeType": "RESPONSE_GENERATOR", "name": "Writer", "config": json.dumps(
            {"input_template": "{original_query}", "output_key": "generated_response", "is_streaming": True,
             "include_conversation_history": False, "tools": ["generate_pdf"]})},
        {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "name": "Tools", "config": json.dumps({"tools": ["generate_pdf"]})},
    ]
    return {"graphId": PDF_AGENT, "customerId": "local", "name": "Writer", "isDefault": False, "entryPoint": "writer",
            "maxIterations": 5, "nodes": nodes, "edges": json.dumps({
                "edges": [{"from": "tools", "to": "writer"}],
                "conditional_edges": [{"from": "writer", "condition_type": "tool_route",
                                       "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]})}


class AttachmentsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import sqlite3

        cls.base = short_dir("att")
        cls.sidecar = Sidecar(cls.base)
        cls.script = Script()
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, cls.script).start()
        cls.sidecar.start()
        conn = sqlite3.connect(f"{cls.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                     (PDF_AGENT, json.dumps(_pdf_agent())))
        conn.commit()
        conn.close()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def presign(self, name: str, media_type, size: int, identity: str = IDENTITY):
        return self.sidecar.post("/api/v1/attachments", json={"fileName": name, "mediaType": media_type, "sizeBytes": size},
                                 headers={"X-Identity": identity})

    def put(self, url: str, data: bytes, content_type: str, identity: str = IDENTITY):
        with self.sidecar.client() as c:
            return c.put(url, content=data, headers={"X-Identity": identity, "Content-Type": content_type})

    def get(self, url: str, identity: str = IDENTITY):
        with self.sidecar.client() as c:
            return c.get(url, headers={"X-Identity": identity})

    def upload(self, name: str, media_type: str, data: bytes) -> dict:
        presigned = self.presign(name, media_type, len(data)).json()
        self.assertEqual(self.put(presigned["uploadUrl"], data, presigned["mediaType"]).status_code, 200)
        return {"attachmentId": presigned["attachmentId"], "s3Key": presigned["s3Key"],
                "mediaType": presigned["mediaType"], "filename": name}

    def test_an_upload_is_same_origin_and_lands_in_the_blobs_folder_under_the_clouds_key(self):
        data = png()
        presigned = self.presign("photo.png", "image/png; charset=x", len(data))
        self.assertEqual(presigned.status_code, 200)
        body = presigned.json()
        attachment_id = body["attachmentId"]
        self.assertEqual(body, {"attachmentId": attachment_id, "s3Key": f"customers/local/attachments/{attachment_id}",
                                "mediaType": "image/png", "uploadUrl": f"/api/v1/attachments/{attachment_id}/content"})
        self.assertEqual(self.put(body["uploadUrl"], data, "image/jpeg").status_code, 403)
        self.assertEqual(self.put(body["uploadUrl"], data, "image/png", identity=OTHER).status_code, 403)
        self.assertEqual(self.put(body["uploadUrl"], data, "image/png").status_code, 200)
        self.assertEqual(self.put(body["uploadUrl"], data, "image/png").status_code, 403)
        stored = os.path.join(self.sidecar.data_dir, "blobs", "customers", "local", "attachments", attachment_id)
        with open(stored, "rb") as f:
            self.assertEqual(f.read(), data)
        self.assertEqual(os.stat(stored).st_mode & 0o777, 0o600)

        view = self.get(f"/api/v1/attachments/url?attachmentId={attachment_id}")
        self.assertEqual(view.json(), {"attachmentId": attachment_id, "url": f"/api/v1/attachments/{attachment_id}/content"})
        served = self.get(view.json()["url"])
        self.assertEqual((served.status_code, served.headers["content-type"], served.content), (200, "image/png", data))
        self.assertEqual(served.headers["x-content-type-options"], "nosniff")
        self.assertEqual(self.get(f"/api/v1/attachments/url?attachmentId={attachment_id}", identity=OTHER).json(),
                         {"code": "ATTACHMENT_NOT_FOUND"})
        self.assertEqual(self.get(f"/api/v1/attachments/{attachment_id}/content", identity=OTHER).status_code, 404)

    def test_the_media_type_is_normalised_and_the_size_capped_as_the_proxy_does(self):
        self.assertEqual(self.presign("x.svg", "image/svg+xml", 10).json()["mediaType"], "application/octet-stream")
        self.assertEqual(self.presign("x.html", "text/html", 10).json()["mediaType"], "application/octet-stream")
        self.assertEqual(self.presign("x.heic", "", 10).json()["mediaType"], "application/octet-stream")
        self.assertEqual(self.presign("x.pdf", "APPLICATION/PDF", 10).json()["mediaType"], "application/pdf")
        self.assertEqual(self.presign("x.png", "image/png", 0).json(), {"code": "ATTACHMENT_SIZE_TOO_SMALL"})
        self.assertEqual(self.presign("big.pdf", "application/pdf", 10 * 1024 * 1024 + 1).json(),
                         {"code": "ATTACHMENT_UPLOAD_PDF_TOO_LARGE", "params": {"maxMb": "10"}})
        self.assertEqual(self.presign("big.png", "image/png", 50 * 1024 * 1024).status_code, 200)
        lying = self.presign("small.pdf", "application/pdf", 10).json()
        too_big = b"%PDF-1.4\n" + b"0" * (10 * 1024 * 1024)
        self.assertEqual(self.put(lying["uploadUrl"], too_big, "application/pdf").json()["code"],
                         "ATTACHMENT_UPLOAD_PDF_TOO_LARGE")
        self.assertEqual(self.sidecar.post("/api/v1/attachments", json={"fileName": 3}).json(), {"code": "ATTACHMENT_INVALID"})
        self.assertEqual(self.get("/api/v1/attachments/url?attachmentId=../../x").status_code, 404)

    def test_a_turn_checks_its_attachments_as_the_generation_validator_does(self):
        def refused(attachments):
            body = {"aiConfig": {"aiVendor": "CLAUDE", "model": "claude-test"}, "conversationId": "", "client": "mac",
                    "prompt": {"prompt": "look", "attachments": attachments}}
            response = self.sidecar.post("/api/v1/generate-text-stream", json=body)
            return response.status_code, response.json()

        image = self.upload("a.png", "image/png", png())
        never = {"attachmentId": "00000000-0000-4000-8000-000000000000",
                 "s3Key": "customers/local/attachments/00000000-0000-4000-8000-000000000000", "mediaType": "image/png"}
        self.assertEqual(refused([image] * 11), (400, {"code": "GENERATION_TOO_MANY_ATTACHMENTS", "params": {"max": "10"}}))
        self.assertEqual(refused([{**image, "mediaType": "application/pdf"}] * 6)[1]["code"], "GENERATION_TOO_MANY_PDFS")
        self.assertEqual(refused([{**image, "s3Key": "customers/cust-9/attachments/x"}]),
                         (400, {"code": "GENERATION_ATTACHMENT_NOT_OWNED", "params": {"attachmentId": image["attachmentId"]}}))
        self.assertEqual(refused([{**image, "mediaType": "text/plain"}])[1]["code"], "GENERATION_ATTACHMENT_TYPE_UNSUPPORTED")
        self.assertEqual(refused([never])[1]["code"], "GENERATION_ATTACHMENT_NOT_UPLOADED")
        self.assertEqual(refused([{**image, "mediaType": "application/pdf"}])[1],
                         {"code": "GENERATION_ATTACHMENT_NOT_PDF", "params": {"attachmentId": image["attachmentId"],
                                                                              "contentType": "image/png"}})

    def test_an_image_and_a_pdf_reach_the_vendor_from_the_folder(self):
        image = self.upload("red.png", "image/png", png())
        document = self.upload("report.pdf", "application/pdf", pdf())
        self.script.answers["What is in these"] = "A red square and an empty page."
        body = {"aiConfig": {"aiVendor": "CLAUDE", "model": "claude-test"}, "conversationId": "", "client": "REACT_APP",
                "prompt": {"prompt": "What is in these files?", "attachments": [image, document]}}
        response, frames = stream_turn(self.sidecar, body)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        # The turn's own call: memory's learning after it goes to the same vendor, with text only.
        call = next(c for c in self.script.calls if c.get("vendor") == "anthropic"
                    and any(isinstance(m["content"], list) for m in c["body"]["messages"] if m["role"] == "user"))
        blocks = [b for m in call["body"]["messages"] if m["role"] == "user" and isinstance(m["content"], list)
                  for b in m["content"]]
        kinds = {b["type"] for b in blocks}
        self.assertIn("image", kinds)
        self.assertIn("document", kinds)
        sent_image = next(b for b in blocks if b["type"] == "image")["source"]
        self.assertEqual(base64.b64decode(sent_image["data"])[:8], b"\x89PNG\r\n\x1a\n")
        sent_pdf = next(b for b in blocks if b["type"] == "document")["source"]
        self.assertEqual(base64.b64decode(sent_pdf["data"]), pdf())

    def test_a_generated_pdf_lands_in_the_folder_and_is_served_from_the_reply(self):
        self.script.tool_calls["Make a PDF"] = [{"id": "call_pdf", "type": "function", "function": {
            "name": "generate_pdf", "arguments": json.dumps({"content_markdown": "# Plan\n\nShip it.", "filename": "plan"})}}]
        self.script.answers["Make a PDF"] = "Here is your PDF."
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "REACT_APP",
                "agentId": PDF_AGENT, "prompt": {"prompt": "Make a PDF of the plan"}}
        response, frames = stream_turn(self.sidecar, body, timeout=120)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        # The live frame and the terminal one name the same file; the page merges them by id.
        generated = {a["artifact_id"]: a for f in frames if f["t"] == "ga" for a in f["v"]}
        self.assertEqual(len(generated), 1, frames)
        [artifact] = generated.values()
        self.assertEqual(artifact["key"], f"customers/local/attachments/{artifact['artifact_id']}")
        self.assertEqual(artifact["media_type"], "application/pdf")
        view = self.get(f"/api/v1/attachments/url?attachmentId={artifact['artifact_id']}").json()
        served = self.get(view["url"])
        self.assertEqual(served.headers["content-type"], "application/pdf")
        self.assertTrue(served.content.startswith(b"%PDF-"))

    def test_removing_a_partition_removes_its_attachments(self):
        data = png()
        presigned = self.presign("gone.png", "image/png", len(data), identity=OTHER).json()
        self.assertEqual(presigned["s3Key"].split("/")[:2], ["customers", "cust-2"])
        self.assertEqual(self.put(presigned["uploadUrl"], data, "image/png", identity=OTHER).status_code, 200)
        with self.sidecar.client() as c:
            removed = c.delete("/engine/partitions/cust-2")
        self.assertEqual(removed.status_code, 200)
        self.assertGreaterEqual(removed.json()["blobs"], 1)
        self.assertFalse(os.path.exists(os.path.join(self.sidecar.data_dir, "blobs", "customers", "cust-2")))


if __name__ == "__main__":
    unittest.main()
