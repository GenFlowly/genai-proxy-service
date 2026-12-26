"""Email has no source table, so its text would ride SQS, the Step Functions
execution history and the dead-letter queue whole. No route accepts it: the
email handler is gone, /encode-notes refuses the type, and a queued message
that still carries one never starts an execution or plans a batch."""
import importlib
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
os.environ.setdefault("STATE_MACHINE_ARN", "arn:aws:states:us-east-1:000000000000:stateMachine:test")

from handlers import ingest_notes_lambda, parse_and_chunk_lambda, trigger_lambda  # noqa: E402

SECRET = "PRIVATE-EMAIL-BODY"


def email_envelope(data_type="Email"):
    return {
        "dataType": data_type, "client": "REACT_APP", "modelType": "voyage", "modelName": "voyage-4-large",
        "data": {"message_id": "m-1", "subject": "Lab results", "body": SECRET, "from": "a@example.com",
                 "to": ["b@example.com"], "date": None, "folder": "INBOX"},
    }


def email_message():
    return {
        "data_type": "Email", "customer_id": "CU1", "client": "REACT_APP",
        "raw_data": email_envelope()["data"], "model_type": "voyage", "model_name": "voyage-4-large",
        "request_id": "rid-1",
    }


class EmailIsNotIngestedTest(unittest.TestCase):

    def test_the_email_handler_is_gone(self):
        with self.assertRaises(ModuleNotFoundError):
            importlib.import_module("handlers.ingest_email_lambda")

    def test_encode_notes_refuses_an_email_and_queues_nothing(self):
        for data_type in ("Email", "EMAIL", "email"):
            with self.subTest(data_type=data_type):
                sqs = mock.MagicMock()
                auth = mock.MagicMock()
                auth.verify_user.return_value = (True, "CU1", None)
                with mock.patch.object(ingest_notes_lambda, "sqs", sqs), \
                        mock.patch.object(ingest_notes_lambda, "auth_service", auth):
                    response = ingest_notes_lambda.handler({"body": json.dumps(email_envelope(data_type))}, None)

                self.assertEqual(response["statusCode"], 400)
                body = json.loads(response["body"])
                self.assertEqual(body["code"], "DATA_TYPE_NOT_ACCEPTED")
                self.assertNotIn(SECRET, response["body"])
                sqs.send_message.assert_not_called()

    def test_a_queued_email_starts_no_execution_and_leaves_the_queue(self):
        sfn = mock.MagicMock()
        context = mock.MagicMock(aws_request_id="req-1")
        with mock.patch.object(trigger_lambda, "sfn", sfn):
            result = trigger_lambda.handler(
                {"Records": [{"messageId": "m-1", "body": json.dumps(email_message())}]}, context
            )

        sfn.start_execution.assert_not_called()
        # Not a batch failure: a redelivered message would end in the
        # dead-letter queue with its text.
        self.assertEqual(result["batchItemFailures"], [])

    def test_parse_and_chunk_plans_no_batch_for_an_email(self):
        with mock.patch.object(parse_and_chunk_lambda, "require_within_caps"), \
                mock.patch.object(parse_and_chunk_lambda, "effective_embedding_model",
                                  side_effect=lambda customer_id, model_type, model_name: (model_type, model_name)):
            result = parse_and_chunk_lambda.handler(email_message(), None)

        self.assertEqual(result, {"batches": [], "code": "DATA_TYPE_NOT_ACCEPTED"})
        self.assertNotIn(SECRET, json.dumps(result))


if __name__ == "__main__":
    unittest.main()
