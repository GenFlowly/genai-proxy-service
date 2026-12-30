import contextlib
import io
import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import handler  # noqa: E402

SECRET = "made-up-secret-value"


class Refused(Exception):
    def __init__(self, code):
        super().__init__(f"{code}: {SECRET}")
        self.response = {"Error": {"Code": code}}


class FakeIam:
    def __init__(self):
        self.keys = []
        self.refusals = []

    def create_access_key(self, UserName):
        if self.refusals:
            raise self.refusals.pop(0)
        self.keys.append((UserName, f"AKIA{len(self.keys)}"))
        return {"AccessKey": {"AccessKeyId": self.keys[-1][1], "SecretAccessKey": SECRET}}

    def delete_access_key(self, UserName, AccessKeyId):
        if (UserName, AccessKeyId) not in self.keys:
            raise Refused("NoSuchEntity")
        self.keys.remove((UserName, AccessKeyId))


class FakeSsm:
    def __init__(self):
        self.stored = {}
        self.refusals = []

    def put_parameter(self, **given):
        if self.refusals:
            raise self.refusals.pop(0)
        if given["Name"] in self.stored and not given["Overwrite"]:
            raise Refused("ParameterAlreadyExists")
        self.stored[given["Name"]] = given

    def delete_parameter(self, Name):
        if self.stored.pop(Name, None) is None:
            raise Refused("ParameterNotFound")


class FlySecretsTest(unittest.TestCase):
    def setUp(self):
        self.iam, self.ssm = FakeIam(), FakeSsm()

    def run_event(self, request, kind, properties, physical_id=None):
        event = {"RequestType": request, "ResourceType": kind, "ResourceProperties": properties, "StackId": "s",
                 "RequestId": "r", "LogicalResourceId": "L", "ResponseURL": "https://example.com/answer?signature=x%2Fy"}
        if physical_id:
            event["PhysicalResourceId"] = physical_id
        printed = io.StringIO()
        with mock.patch.object(handler, "HTTPSConnection") as https, contextlib.redirect_stdout(printed):
            https.return_value.getresponse.return_value.status = 200
            handler.handler(event, None, self.iam, self.ssm, sleep=lambda _: None)
        self.printed = printed.getvalue()
        https.assert_called_once_with("example.com", timeout=20)
        put = https.return_value.request.call_args
        self.assertEqual(put.args, ("PUT", "/answer?signature=x%2Fy"))
        self.sent = put.kwargs["body"].decode()
        return json.loads(self.sent)

    def access_key(self, request="Create", physical_id=None):
        return self.run_event(request, handler.ACCESS_KEY,
                              {"UserName": "proxy", "Generation": "2", "ParameterName": "p", "KeyId": "k"}, physical_id)

    def shared_key(self, request="Create", physical_id=None):
        return self.run_event(request, handler.SHARED_KEY, {"ParameterName": "e", "KeyId": "k"}, physical_id)

    def test_an_access_key_is_stored_encrypted_and_its_id_is_the_resource(self):
        answer = self.access_key()
        self.assertEqual((answer["Status"], answer["PhysicalResourceId"]), ("SUCCESS", "AKIA0"))
        stored = self.ssm.stored["p"]
        self.assertEqual((stored["Type"], stored["KeyId"], stored["Tier"]), ("SecureString", "k", "Standard"))
        self.assertEqual(json.loads(stored["Value"]), {"accessKeyId": "AKIA0", "secretAccessKey": SECRET})

    def test_no_value_is_in_the_answer_or_the_log(self):
        self.access_key()
        self.assertNotIn(SECRET, self.sent + self.printed)
        self.shared_key()
        self.assertNotIn(self.ssm.stored["e"]["Value"], self.sent + self.printed)
        self.ssm.refusals = [Refused("ValidationException")]
        self.assertEqual(self.access_key()["Status"], "FAILED")
        self.assertIn("ValidationException", self.sent)
        self.assertNotIn(SECRET, self.sent + self.printed)

    def test_a_key_that_could_not_be_stored_is_deleted(self):
        self.ssm.refusals = [Refused("ValidationException")]
        self.assertEqual(self.access_key()["Status"], "FAILED")
        self.assertEqual(self.iam.keys, [])

    def test_grants_that_do_not_work_yet_are_waited_for(self):
        self.iam.refusals = [Refused("AccessDenied")] * 2
        self.ssm.refusals = [Refused("AccessDeniedException")] * 2
        self.assertEqual(self.access_key()["Status"], "SUCCESS")
        self.assertEqual(len(self.iam.keys), 1)

    def test_the_wait_ends_before_the_lambda_does(self):
        self.iam.refusals = [Refused("AccessDenied")] * 100
        self.assertEqual(self.access_key()["Status"], "FAILED")
        self.assertEqual(len(self.iam.refusals), 100 - handler.ATTEMPTS)

    def test_a_dropped_generation_deletes_its_own_key_only(self):
        self.access_key()
        self.access_key()
        self.assertEqual(self.access_key("Delete", "AKIA0")["Status"], "SUCCESS")
        self.assertEqual(self.iam.keys, [("proxy", "AKIA1")])
        self.assertIn("p", self.ssm.stored)
        self.assertEqual(self.access_key("Delete", "AKIA0")["Status"], "SUCCESS")

    def test_the_cleanup_of_a_key_that_was_never_made_succeeds(self):
        self.assertEqual(self.access_key("Delete", "not-made")["Status"], "SUCCESS")

    def test_a_changed_generation_is_refused(self):
        self.access_key()
        self.assertEqual(self.access_key("Update", "AKIA0")["Status"], "FAILED")
        self.assertEqual(len(self.iam.keys), 1)

    def test_the_shared_key_is_64_letters_and_digits_and_is_never_replaced(self):
        self.assertEqual(self.shared_key()["PhysicalResourceId"], "e")
        value = self.ssm.stored["e"]["Value"]
        self.assertRegex(value, r"\A[A-Za-z0-9]{64}\Z")
        self.assertEqual(self.shared_key("Update", "e")["Status"], "SUCCESS")
        self.assertEqual(self.ssm.stored["e"]["Value"], value)

    def test_the_shared_key_goes_with_its_resource(self):
        self.shared_key()
        self.shared_key("Delete", "e")
        self.assertEqual(self.ssm.stored, {})

    def test_a_key_whose_answer_is_lost_is_deleted(self):
        event = {"RequestType": "Create", "ResourceType": handler.ACCESS_KEY, "StackId": "s", "RequestId": "r",
                 "LogicalResourceId": "L", "ResponseURL": "https://example.com/answer?signature=x%2Fy",
                 "ResourceProperties": {"UserName": "proxy", "ParameterName": "p", "KeyId": "k"}}
        for lost in ({"side_effect": OSError}, {"return_value": mock.Mock(status=403)}):
            with self.subTest(lost), mock.patch.object(handler, "HTTPSConnection") as https, \
                    contextlib.redirect_stdout(io.StringIO()), self.assertRaises((OSError, RuntimeError)):
                https.return_value.getresponse.configure_mock(**lost)
                handler.handler(event, None, self.iam, self.ssm, sleep=lambda _: None)
            self.assertEqual(self.iam.keys, [])

    def test_an_unknown_resource_is_refused(self):
        self.assertEqual(self.run_event("Create", "Custom::Other", {})["Status"], "FAILED")


if __name__ == "__main__":
    unittest.main()
