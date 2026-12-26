#!/usr/bin/env python3
"""
One-off for the owner (F-24 follow-up, UA-703): bring the ContentReports rows
written before the bounded-report change in line with it.

  * contentSnapshot longer than 500 characters is cut the way the proxy cuts a
    new one (ContentReportService.excerpt: the first 499 characters and "...").
  * a row without expiresAt (the table's TTL attribute) gets the expiry the
    proxy gives a new one: createdAt + retention for an OPEN report,
    resolvedAt + retention for a RESOLVED one (CONTENT_REPORT_RETENTION_DAYS,
    90 by default). A row whose expiry has already passed is removed by
    DynamoDB TTL within about two days; the dry run counts those.

Dry run by default: it reads the table and prints what it would change, by
key only (no report text). --apply writes. Each write is conditional on the
row still being there and, for the expiry, on it still having none, so the
script can be run again safely.

  pip install boto3
  python3 tools/security/oneoff/content-reports-backfill.py --profile <aws-profile> --region us-east-1
  python3 tools/security/oneoff/content-reports-backfill.py --profile <aws-profile> --region us-east-1 --apply

--endpoint-url points it at DynamoDB Local for a rehearsal.
"""
import argparse
import sys
from datetime import datetime, timedelta, timezone

MAX_EXCERPT_CHARS = 500
ELLIPSIS = "…"


def excerpt(text: str) -> str:
    return text if len(text) <= MAX_EXCERPT_CHARS else text[: MAX_EXCERPT_CHARS - 1] + ELLIPSIS


def parse_instant(value):
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    except ValueError:
        return None


def expiry_of(item: dict, retention: timedelta, now: datetime) -> int:
    status = item.get("status", {}).get("S")
    start = parse_instant(item.get("resolvedAt", {}).get("S")) if status == "RESOLVED" else None
    start = start or parse_instant(item.get("createdAt", {}).get("S")) or now
    return int((start + retention).timestamp())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--region", required=True)
    parser.add_argument("--table", default="ContentReports")
    parser.add_argument("--retention-days", type=int, default=90)
    parser.add_argument("--endpoint-url")
    parser.add_argument("--apply", action="store_true", help="write the changes (default: dry run)")
    args = parser.parse_args()
    if args.retention_days <= 0:
        parser.error("--retention-days must be positive")

    import boto3
    from botocore.exceptions import ClientError

    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    ddb = session.client("dynamodb", endpoint_url=args.endpoint_url)
    retention = timedelta(days=args.retention_days)
    now = datetime.now(timezone.utc)

    scanned = cut = dated = already_due = skipped = 0
    paginator = ddb.get_paginator("scan")
    pages = paginator.paginate(
        TableName=args.table,
        ProjectionExpression="#e, #r, #c, #x, #s, #ca, #ra",
        ExpressionAttributeNames={
            "#e": "entityId", "#r": "reporterCustomerId", "#c": "contentSnapshot", "#x": "expiresAt",
            "#s": "status", "#ca": "createdAt", "#ra": "resolvedAt",
        },
    )
    for page in pages:
        for item in page.get("Items", []):
            scanned += 1
            key = {"entityId": item["entityId"], "reporterCustomerId": item["reporterCustomerId"]}
            label = f'{item["entityId"]["S"]} / {item["reporterCustomerId"]["S"]}'
            sets, values, names, conditions = [], {}, {"#e": "entityId"}, ["attribute_exists(#e)"]

            snapshot = item.get("contentSnapshot", {}).get("S")
            if snapshot is not None and len(snapshot) > MAX_EXCERPT_CHARS:
                sets.append("#c = :c")
                names["#c"] = "contentSnapshot"
                values[":c"] = {"S": excerpt(snapshot)}
                cut += 1
            if "expiresAt" not in item:
                expires = expiry_of(item, retention, now)
                sets.append("#x = :x")
                names["#x"] = "expiresAt"
                values[":x"] = {"N": str(expires)}
                conditions.append("attribute_not_exists(#x)")
                dated += 1
                if expires <= int(now.timestamp()):
                    already_due += 1
            if not sets:
                continue

            changes = ", ".join(("excerpt %d -> %d chars" % (len(snapshot), MAX_EXCERPT_CHARS)) if s.startswith("#c") else
                                ("expiresAt " + datetime.fromtimestamp(int(values[":x"]["N"]), timezone.utc).isoformat())
                                for s in sets)
            print(("apply " if args.apply else "would ") + label + ": " + changes)
            if args.apply:
                try:
                    ddb.update_item(
                        TableName=args.table, Key=key,
                        UpdateExpression="SET " + ", ".join(sets),
                        ConditionExpression=" AND ".join(conditions),
                        ExpressionAttributeNames=names, ExpressionAttributeValues=values,
                    )
                except ClientError as e:
                    if e.response.get("Error", {}).get("Code") != "ConditionalCheckFailedException":
                        raise
                    skipped += 1
                    print("  skipped: the row changed or went since the scan")

    print(f"{'applied' if args.apply else 'dry run'}: {scanned} report(s) read, {cut} excerpt(s) over "
          f"{MAX_EXCERPT_CHARS} characters, {dated} without an expiry ({already_due} already past it, "
          f"removed by TTL within about two days), {skipped} skipped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
