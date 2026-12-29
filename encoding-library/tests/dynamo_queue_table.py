"""The queue table of adapters/dynamo_pending.py in DynamoDB Local, for the tests that need one."""
import os
import unittest
import uuid

ENDPOINT = os.environ.get("RAG_TEST_DYNAMODB_ENDPOINT")
SKIP_REASON = "RAG_TEST_DYNAMODB_ENDPOINT is not set"


def client():
    import boto3

    return boto3.client("dynamodb", endpoint_url=ENDPOINT, region_name="us-east-1", aws_access_key_id="local",
                        aws_secret_access_key="local")


def table_request(name: str, *, queue_index: str = "queue-index", job_index: str = "job-index") -> dict:
    """The CreateTable request of the schema the adapter's docstring states."""
    return {
        "TableName": name,
        "BillingMode": "PAY_PER_REQUEST",
        "KeySchema": [{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
        "AttributeDefinitions": [{"AttributeName": "pk", "AttributeType": "S"}, {"AttributeName": "sk", "AttributeType": "S"},
                                 {"AttributeName": "queue", "AttributeType": "S"},
                                 {"AttributeName": "turn", "AttributeType": "S"},
                                 {"AttributeName": "jobId", "AttributeType": "S"}],
        "GlobalSecondaryIndexes": [{
            "IndexName": queue_index, "Projection": {"ProjectionType": "ALL"},
            "KeySchema": [{"AttributeName": "queue", "KeyType": "HASH"}, {"AttributeName": "turn", "KeyType": "RANGE"}],
        }],
        "LocalSecondaryIndexes": [{
            "IndexName": job_index, "Projection": {"ProjectionType": "ALL"},
            "KeySchema": [{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "jobId", "KeyType": "RANGE"}],
        }],
    }


@unittest.skipUnless(ENDPOINT, SKIP_REASON)
class DynamoCase(unittest.TestCase):
    """Each test has a table of its own, deleted after it."""

    def table(self, **indexes) -> str:
        if not hasattr(type(self), "_client"):
            type(self)._client = client()
        self.client = type(self)._client
        name = f"rag-queue-test-{uuid.uuid4().hex}"
        self.client.create_table(**table_request(name, **indexes))
        self.addCleanup(self.client.delete_table, TableName=name)
        self.client.get_waiter("table_exists").wait(TableName=name, WaiterConfig={"Delay": 1, "MaxAttempts": 30})
        return name

    def table_rows(self, name: str) -> list[dict]:
        return self.client.scan(TableName=name)["Items"]
