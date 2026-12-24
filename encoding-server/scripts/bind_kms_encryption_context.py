"""Binds every stored vendor key to its row with a KMS EncryptionContext (UA-510).

A ciphertext written without an EncryptionContext decrypts under any row, so
one copied from another customer's row would decrypt there too. This
re-encrypts each stored vendor key with its row's context, server-side
(KMS ReEncrypt: the plaintext never leaves KMS), and writes it back only if
the row still holds the ciphertext it read:

  * CustomerVendorApiKeys.apiKey (staging items included)
        context {"customerId": <customerId>, "vendor": <aiVendor without #PENDING>}
  * SystemApiKeys.encryptedKey, .stagedEncryptedKey and, on a VECTOR_DB row,
    .encryptedEndpoint
        context {"keyId": <keyId>}

These are the contexts encoding_library.utils.secrets_cache.customer_key_context
and platform_key_context read with. Since the proxy writes every key with its
context, and readers no longer fall back to a context-less decrypt (UA-510), a
row this finds to bind is one its readers can't open: run it after restoring a
key from an old backup, or to check that nothing is left to bind.

Dry run by default: it classifies every ciphertext (bind / already bound /
unreadable) and writes nothing. --apply writes. Prints counts and key ids
only, never a key, a ciphertext or a customer id.

    python bind_kms_encryption_context.py --stage development --profile default
    python bind_kms_encryption_context.py --stage development --profile default --apply
    python bind_kms_encryption_context.py --stage development --profile default --check-swap

Needs kms:ReEncryptFrom, kms:ReEncryptTo, kms:DescribeKey and kms:Decrypt on
the key (Decrypt only for --check-swap, which expects it to fail), and
dynamodb:Scan and dynamodb:UpdateItem on both tables.
"""
import argparse
import sys
from collections import Counter

import boto3
from botocore.exceptions import ClientError

STAGED_SUFFIX = "#PENDING"
CUSTOMER_TABLE = "CustomerVendorApiKeys"
PLATFORM_TABLE = "SystemApiKeys"
PLATFORM_FIELDS = ("encryptedKey", "stagedEncryptedKey", "encryptedEndpoint")


def customer_context(customer_id: str, vendor: str) -> dict:
    return {"customerId": customer_id, "vendor": vendor[: -len(STAGED_SUFFIX)] if vendor.endswith(STAGED_SUFFIX) else vendor}


def platform_context(key_id: str) -> dict:
    return {"keyId": key_id}


def code_of(error: ClientError) -> str:
    return error.response.get("Error", {}).get("Code", "")


class Binder:
    def __init__(self, session, stage: str, apply: bool):
        self.kms = session.client("kms")
        self.ddb = session.client("dynamodb")
        self.key_arn = self.kms.describe_key(KeyId=f"alias/gen-ai-proxy-service-{stage}-vendor-api-key-encryption-key")["KeyMetadata"]["Arn"]
        self.apply = apply
        self.counts = Counter()
        self.unreadable = []

    def classify(self, ciphertext, context: dict):
        """('bind', new blob) for a context-less ciphertext of our key,
        ('bound', None) when it already carries `context`, else ('unreadable', None)."""
        try:
            out = self.kms.re_encrypt(CiphertextBlob=ciphertext, DestinationKeyId=self.key_arn,
                                      DestinationEncryptionContext=context)
            if out["SourceKeyId"] != self.key_arn:
                return "other_key", None
            return "bind", out["CiphertextBlob"]
        except ClientError as e:
            if code_of(e) != "InvalidCiphertextException":
                raise
        try:
            self.kms.re_encrypt(CiphertextBlob=ciphertext, SourceEncryptionContext=context,
                                DestinationKeyId=self.key_arn, DestinationEncryptionContext=context)
            return "bound", None
        except ClientError as e:
            if code_of(e) != "InvalidCiphertextException":
                raise
            return "unreadable", None

    def write(self, table: str, key: dict, field: str, old_b64: str, new_blob: bytes) -> bool:
        import base64
        try:
            self.ddb.update_item(
                TableName=table, Key=key,
                UpdateExpression="SET #f = :new", ConditionExpression="#f = :old",
                ExpressionAttributeNames={"#f": field},
                ExpressionAttributeValues={":new": {"S": base64.b64encode(new_blob).decode()}, ":old": {"S": old_b64}},
            )
            return True
        except ClientError as e:
            if code_of(e) == "ConditionalCheckFailedException":
                return False
            raise

    def one(self, table: str, key: dict, field: str, value_b64: str, context: dict, label: str):
        import base64
        outcome, blob = self.classify(base64.b64decode(value_b64), context)
        self.counts[f"{table}.{field}:{outcome}"] += 1
        if outcome == "unreadable":
            self.unreadable.append(label)
        if outcome == "bind" and self.apply:
            if self.write(table, key, field, value_b64, blob):
                self.counts[f"{table}.{field}:written"] += 1
            else:
                self.counts[f"{table}.{field}:changed meanwhile"] += 1

    def scan(self, table: str, projection: str, names: dict):
        start = None
        while True:
            args = {"TableName": table, "ProjectionExpression": projection, "ExpressionAttributeNames": names}
            if start:
                args["ExclusiveStartKey"] = start
            page = self.ddb.scan(**args)
            yield from page.get("Items", [])
            start = page.get("LastEvaluatedKey")
            if not start:
                return

    def run(self):
        for item in self.scan(CUSTOMER_TABLE, "#c, #v, apiKey", {"#c": "customerId", "#v": "aiVendor"}):
            value = item.get("apiKey", {}).get("S")
            if not value:
                continue
            customer, vendor = item["customerId"]["S"], item["aiVendor"]["S"]
            self.one(CUSTOMER_TABLE, {"customerId": {"S": customer}, "aiVendor": {"S": vendor}}, "apiKey", value,
                     customer_context(customer, vendor), f"{CUSTOMER_TABLE} row ({vendor})")
        names = {"#k": "keyId", **{f"#f{i}": f for i, f in enumerate(PLATFORM_FIELDS)}}
        for item in self.scan(PLATFORM_TABLE, ", ".join(names), names):
            key_id = item["keyId"]["S"]
            for field in PLATFORM_FIELDS:
                value = item.get(field, {}).get("S")
                if value:
                    self.one(PLATFORM_TABLE, {"keyId": {"S": key_id}}, field, value, platform_context(key_id),
                             f"{PLATFORM_TABLE} {key_id}.{field}")

    def check_swap(self) -> bool:
        """A bound platform ciphertext read under another row's context must
        fail: the protection this migration exists for."""
        import base64
        bound = []
        for item in self.scan(PLATFORM_TABLE, "#k, encryptedKey", {"#k": "keyId"}):
            value = item.get("encryptedKey", {}).get("S")
            if value and self.classify(base64.b64decode(value), platform_context(item["keyId"]["S"]))[0] == "bound":
                bound.append((item["keyId"]["S"], value))
        if not bound:
            print("check-swap: no bound platform key yet; run --apply first")
            return False
        key_id, value = bound[0]
        try:
            self.kms.decrypt(CiphertextBlob=base64.b64decode(value), EncryptionContext=platform_context("SAKnot-this-row"))
        except ClientError as e:
            ok = code_of(e) == "InvalidCiphertextException"
            print(f"check-swap: {key_id}'s ciphertext under another row's context -> {code_of(e)} ({'as expected' if ok else 'UNEXPECTED'})")
            return ok
        print(f"check-swap: {key_id}'s ciphertext decrypted under another row's context (UNEXPECTED)")
        return False


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--stage", required=True, choices=["development", "production"])
    parser.add_argument("--profile", required=True)
    parser.add_argument("--region", default="us-east-1")
    parser.add_argument("--apply", action="store_true", help="write the re-encrypted ciphertexts (default: dry run)")
    parser.add_argument("--check-swap", action="store_true", help="verify a bound ciphertext fails under another row's context")
    args = parser.parse_args()
    binder = Binder(boto3.Session(profile_name=args.profile, region_name=args.region), args.stage, args.apply)
    if args.check_swap:
        sys.exit(0 if binder.check_swap() else 1)
    binder.run()
    print(("APPLIED" if args.apply else "DRY RUN") + f" on {args.stage}:")
    for name, n in sorted(binder.counts.items()):
        print(f"  {name}: {n}")
    if binder.unreadable:
        print("  unreadable (left as they are):", ", ".join(binder.unreadable[:20]))


if __name__ == "__main__":
    main()
