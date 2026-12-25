#!/usr/bin/env python3
"""One-off owner script (UA-723): removes the CustomerProfile pictures that Auth0's
/userinfo did not give. Older apps sent a picture URL in the onboarding body and the
proxy stored it when /userinfo had none; such a URL is shown to other people (shared
conversations, project members) and can be any address the sender chose.

A row's picture is removed when it is not an https URL the proxy accepts today
(profilePictureUrl: https, a host, no user info, no whitespace or control characters,
at most 2048 characters), or when the row lacks pictureFromUserinfo = true, the marker
the proxy writes beside every picture it takes from /userinfo since this fix.

Run it after the fix is deployed: each sign-in from then on marks the Auth0 picture
(or removes an unmarked one), so an unmarked picture left is one an older app sent,
or one of an account that hasn't signed in since; Auth0's picture comes back at that
account's next sign-in. Before the deploy, pass --invalid-only to remove only the
pictures that aren't acceptable https URLs.

Dry run by default: it only counts. Pass --apply to remove. Each removal is
conditional on the row still holding the picture it read (and, unless the picture is
invalid, still lacking the marker), so a sign-in meanwhile wins. It prints counts
only, never a URL.

    AWS_PROFILE=<dev or prod> AWS_REGION=us-east-1 \\
        python3 tools/security/oneoff/remove-request-pictures.py [--table CustomerProfile] [--invalid-only] [--apply]

Needs boto3 and dynamodb:Scan + dynamodb:UpdateItem on the table.
"""
import argparse
import sys
import unicodedata
from urllib.parse import urlsplit

import boto3
from botocore.exceptions import ClientError

MAX_PICTURE_URL_CHARS = 2048
MARKER = "pictureFromUserinfo"


def acceptable(raw: str) -> bool:
    value = raw.strip()
    if not value or len(value) > MAX_PICTURE_URL_CHARS:
        return False
    if any(ch.isspace() or unicodedata.category(ch) == "Cc" for ch in value):
        return False
    try:
        parts = urlsplit(value)
    except ValueError:
        return False
    return parts.scheme == "https" and bool(parts.hostname) and "@" not in parts.netloc


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--table", default="CustomerProfile")
    parser.add_argument("--invalid-only", action="store_true", help="remove only pictures that aren't acceptable https URLs")
    parser.add_argument("--apply", action="store_true", help="remove the pictures (default: dry run)")
    args = parser.parse_args()

    client = boto3.client("dynamodb")
    names = {"#sub": "sub", "#client": "client", "#picture": "picture", "#marker": MARKER}
    counts = {"pictures": 0, "invalid": 0, "unmarked": 0, "removed": 0, "changed meanwhile": 0}
    start_key = None
    while True:
        scan = {
            "TableName": args.table,
            "ProjectionExpression": "#sub, #client, #picture, #marker",
            "FilterExpression": "attribute_exists(#picture)",
            "ExpressionAttributeNames": names,
        }
        if start_key:
            scan["ExclusiveStartKey"] = start_key
        page = client.scan(**scan)
        for item in page.get("Items", []):
            counts["pictures"] += 1
            picture = item["picture"].get("S")
            invalid = picture is None or not acceptable(picture)
            unmarked = item.get(MARKER, {}).get("BOOL") is not True
            if invalid:
                counts["invalid"] += 1
            elif unmarked:
                counts["unmarked"] += 1
            if not (invalid or (unmarked and not args.invalid_only)) or not args.apply:
                continue
            condition = "#picture = :seen" if invalid else "#picture = :seen AND attribute_not_exists(#marker)"
            try:
                client.update_item(
                    TableName=args.table,
                    Key={"sub": item["sub"], "client": item["client"]},
                    UpdateExpression="REMOVE #picture",
                    ConditionExpression=condition,
                    ExpressionAttributeNames={"#picture": "picture", **({} if invalid else {"#marker": MARKER})},
                    ExpressionAttributeValues={":seen": item["picture"]},
                )
                counts["removed"] += 1
            except ClientError as error:
                if error.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
                    counts["changed meanwhile"] += 1
                else:
                    raise
        start_key = page.get("LastEvaluatedKey")
        if not start_key:
            break

    mode = ("apply" if args.apply else "dry run") + (", invalid only" if args.invalid_only else "")
    print(f"{mode}: " + "; ".join(f"{key} {value}" for key, value in counts.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
