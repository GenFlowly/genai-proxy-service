#!/usr/bin/env python3
"""One-off owner script (UA-705): removes the `encryptedKey` attribute from the
CustomerDeveloperApiKeys rows that still hold it. Since cc65a5f57 the proxy
never writes or reads it; the row keeps its keyHash and display fields.

Dry run by default: it only counts the rows that would change. Pass --apply to
remove the attribute. It never prints or reads back a ciphertext: the scan
projects keyHash alone and filters on attribute_exists(encryptedKey).

    AWS_PROFILE=<dev or prod> AWS_REGION=us-east-1 \
        python3 tools/security/oneoff/remove-developer-key-ciphertext.py [--table CustomerDeveloperApiKeys] [--apply]

Needs boto3 and dynamodb:Scan + dynamodb:UpdateItem on the table.
"""
import argparse
import sys

import boto3
from botocore.exceptions import ClientError


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--table", default="CustomerDeveloperApiKeys")
    parser.add_argument("--apply", action="store_true", help="remove the attribute (default: dry run)")
    args = parser.parse_args()

    client = boto3.client("dynamodb")
    found = removed = skipped = 0
    start_key = None
    while True:
        scan = {
            "TableName": args.table,
            "ProjectionExpression": "#hash",
            "FilterExpression": "attribute_exists(#enc)",
            "ExpressionAttributeNames": {"#hash": "keyHash", "#enc": "encryptedKey"},
        }
        if start_key:
            scan["ExclusiveStartKey"] = start_key
        page = client.scan(**scan)
        for item in page.get("Items", []):
            found += 1
            if not args.apply:
                continue
            try:
                client.update_item(
                    TableName=args.table,
                    Key={"keyHash": item["keyHash"]},
                    UpdateExpression="REMOVE #enc",
                    ConditionExpression="attribute_exists(#hash)",
                    ExpressionAttributeNames={"#hash": "keyHash", "#enc": "encryptedKey"},
                )
                removed += 1
            except ClientError as error:
                if error.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
                    skipped += 1
                else:
                    raise
        start_key = page.get("LastEvaluatedKey")
        if not start_key:
            break

    mode = "apply" if args.apply else "dry run"
    print(f"{mode}: {found} row(s) hold encryptedKey; removed {removed}; gone meanwhile {skipped}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
