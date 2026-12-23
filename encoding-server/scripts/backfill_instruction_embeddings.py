#!/usr/bin/env python3
"""
Backfill the vector index for existing instructions, or with --type parts
for existing parts.

Scans the Instructions (or Parts) table, picks the LATEST version of every
item, and pushes it into the embedding pipeline by sending a
MemoryRequestInternalState message straight to the ingestion SQS queue (the
same queue /encode-instructions and /encode-parts feed). Sending directly
avoids needing a per-creator bearer token — the pipeline stamps each row with
its creator's customer_id (the partition key of the shared collection). A
message carries the row's keys only; the pipeline reads the text from the
table, as it does for every source-backed type.

SYSTEM / PUBLIC items are included: their rows land under the
"SYSTEM"/"PUBLIC" partition and search finds them via the query-time
instruction_key / part_key allow-list filter, which doesn't care who created
a row.

Skipped rows:
  - rows with no creator
  - latest versions already stamped is_synced_with_milvus=true (re-runnable)
  - latest versions with no text

Usage:
    python scripts/backfill_instruction_embeddings.py \
        --queue-url https://sqs.us-east-1.amazonaws.com/<acct>/<ingestion-queue> \
        [--type instructions|parts] [--table Instructions] [--region us-east-1] [--dry-run]
"""
import argparse
import json
from dataclasses import dataclass

import boto3
from boto3.dynamodb.types import TypeDeserializer

MODEL_TYPE = "voyage"
MODEL_NAME = "voyage-4-large"


@dataclass(frozen=True)
class Kind:
    table: str
    id_attribute: str
    text_attribute: str
    data_type: str
    id_field: str


KINDS = {
    "instructions": Kind("Instructions", "instructionId", "instructions", "INSTRUCTION", "instruction_id"),
    "parts": Kind("Parts", "partId", "text", "PART", "part_id"),
}


def scan_latest(client, table_name: str, id_attribute: str) -> dict[str, dict]:
    """Full scan → {item id: highest-version row (deserialized)}."""
    deserializer = TypeDeserializer()
    latest: dict[str, dict] = {}
    kwargs = {"TableName": table_name}
    while True:
        page = client.scan(**kwargs)
        for raw in page.get("Items", []):
            item = {k: deserializer.deserialize(v) for k, v in raw.items()}
            item_id = item.get(id_attribute)
            if not item_id:
                continue
            version = int(item.get("version", 0))
            if item_id not in latest or version > int(latest[item_id].get("version", 0)):
                latest[item_id] = item
        if "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    return latest


def to_pipeline_message(kind: Kind, item: dict) -> dict:
    return {
        "data_type": kind.data_type,
        "customer_id": item["creator"],
        "client": "backfill",
        "raw_data": {
            kind.id_field: item[kind.id_attribute],
            "version": int(item["version"]),
            "created_at": item.get("createdAt", ""),
        },
        "model_type": MODEL_TYPE,
        "model_name": MODEL_NAME,
    }


def pending_messages(kind: Kind, latest: dict[str, dict]):
    """(item id, message) for every latest row the index lacks, and the skip counts."""
    skipped = {"creator": 0, "synced": 0, "empty": 0}
    messages = []
    for item_id, item in sorted(latest.items()):
        if not item.get("creator"):
            skipped["creator"] += 1
        elif item.get("is_synced_with_milvus"):
            skipped["synced"] += 1
        elif not item.get(kind.text_attribute):
            skipped["empty"] += 1
        else:
            messages.append((item_id, to_pipeline_message(kind, item)))
    return messages, skipped


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--queue-url", required=True)
    parser.add_argument("--type", choices=sorted(KINDS), default="instructions")
    parser.add_argument("--table", help="the source table (default: Instructions, or Parts with --type parts)")
    parser.add_argument("--region", default="us-east-1")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    kind = KINDS[args.type]

    dynamodb = boto3.client("dynamodb", region_name=args.region)
    sqs = boto3.client("sqs", region_name=args.region)

    latest = scan_latest(dynamodb, args.table or kind.table, kind.id_attribute)
    messages, skipped = pending_messages(kind, latest)

    for item_id, message in messages:
        creator = message["customer_id"]
        version = message["raw_data"]["version"]
        if args.dry_run:
            print(f"DRY RUN would send {item_id} v{version} (creator={creator})")
        else:
            sqs.send_message(
                QueueUrl=args.queue_url,
                MessageBody=json.dumps(message),
                MessageAttributes={
                    "customerId": {"StringValue": creator, "DataType": "String"}
                },
            )
            print(f"Sent {item_id} v{version} (creator={creator})")

    print(
        f"\nDone: {len(messages)} sent, {skipped['synced']} already synced, "
        f"{skipped['creator']} creator-less skipped, {skipped['empty']} empty skipped "
        f"({len(latest)} {args.type} total)"
    )


if __name__ == "__main__":
    main()
