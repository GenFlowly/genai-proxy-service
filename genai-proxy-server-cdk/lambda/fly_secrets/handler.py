"""Custom resource that makes the Fly apps' credentials and keeps them in Parameter Store as SecureStrings.

CloudFormation can't create a SecureString, and it shows a custom resource's properties in the stack's
events: a value is made here, goes only to Parameter Store, and is in no property, response, or log line.

Custom::FlyAccessKey  UserName, Generation, ParameterName, KeyId  an access key of the user; its id is the resource's id
Custom::FlySharedKey  ParameterName, KeyId                        64 letters and digits, kept when there is one
"""
import json
import secrets
import string
import time
from http.client import HTTPSConnection
from urllib.parse import urlsplit

ACCESS_KEY = "Custom::FlyAccessKey"
SHARED_KEY = "Custom::FlySharedKey"
SHARED_KEY_LENGTH = 64
# The role's grants can take this long to work after the stack made them.
ATTEMPTS = 10
WAIT_SECONDS = 6


def error_code(error):
    """What kind of failure it was, never its message: AWS may quote the request in one."""
    response = getattr(error, "response", None) or {}
    return response.get("Error", {}).get("Code") or type(error).__name__


def _once_granted(call, sleep):
    for attempt in range(ATTEMPTS):
        try:
            return call()
        except Exception as error:
            if error_code(error) not in ("AccessDenied", "AccessDeniedException") or attempt == ATTEMPTS - 1:
                raise
            sleep(WAIT_SECONDS)


def _store(ssm, properties, value, overwrite):
    ssm.put_parameter(Name=properties["ParameterName"], Value=value, Type="SecureString", Tier="Standard",
                      KeyId=properties["KeyId"], Overwrite=overwrite)


def make_access_key(iam, ssm, properties, sleep):
    user = properties["UserName"]
    key = _once_granted(lambda: iam.create_access_key(UserName=user), sleep)["AccessKey"]
    value = json.dumps({"accessKeyId": key["AccessKeyId"], "secretAccessKey": key["SecretAccessKey"]})
    try:
        _once_granted(lambda: _store(ssm, properties, value, overwrite=True), sleep)
    except Exception:
        # A key nobody holds would count against the user's two.
        iam.delete_access_key(UserName=user, AccessKeyId=key["AccessKeyId"])
        raise
    return key["AccessKeyId"]


def make_shared_key(ssm, properties, sleep):
    value = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(SHARED_KEY_LENGTH))
    try:
        _once_granted(lambda: _store(ssm, properties, value, overwrite=False), sleep)
    except Exception as error:
        if error_code(error) != "ParameterAlreadyExists":
            raise
    return properties["ParameterName"]


def remove(iam, ssm, kind, physical_id, properties):
    try:
        if kind == SHARED_KEY:
            ssm.delete_parameter(Name=properties["ParameterName"])
        elif physical_id.startswith("AKIA"):
            iam.delete_access_key(UserName=properties["UserName"], AccessKeyId=physical_id)
    except Exception as error:
        if error_code(error) not in ("NoSuchEntity", "ParameterNotFound"):
            raise


def physical_id_after(event, iam, ssm, sleep=time.sleep):
    """Does what the event asks for and returns the resource's id."""
    kind, properties = event["ResourceType"], event["ResourceProperties"]
    if kind not in (ACCESS_KEY, SHARED_KEY):
        raise ValueError("unknown resource type")
    current = event.get("PhysicalResourceId")
    if event["RequestType"] == "Delete":
        remove(iam, ssm, kind, current, properties)
        return current
    if kind == SHARED_KEY:
        return make_shared_key(ssm, properties, sleep)
    if event["RequestType"] == "Update":
        # The stack gives each generation a resource of its own: a changed one would delete a key in use.
        raise ValueError("an access key generation never changes")
    return make_access_key(iam, ssm, properties, sleep)


def respond(event, status, physical_id, reason=""):
    body = json.dumps({
        "Status": status, "Reason": reason, "PhysicalResourceId": physical_id, "StackId": event["StackId"],
        "RequestId": event["RequestId"], "LogicalResourceId": event["LogicalResourceId"],
    }).encode()
    address = urlsplit(event["ResponseURL"])
    connection = HTTPSConnection(address.netloc, timeout=20)
    try:
        # The address is signed for a request without a content type.
        connection.request("PUT", f"{address.path}?{address.query}", body=body, headers={"Content-Type": ""})
        status_code = connection.getresponse().status
    finally:
        connection.close()
    if status_code >= 300:
        raise RuntimeError(f"CloudFormation's answer address said {status_code}")


def handler(event, _context, iam=None, ssm=None, sleep=time.sleep):
    subject = f"{event['RequestType']} {event['LogicalResourceId']}"
    try:
        if iam is None or ssm is None:
            import boto3
            iam, ssm = boto3.client("iam"), boto3.client("ssm")
        physical_id = physical_id_after(event, iam, ssm, sleep)
    except Exception as error:
        code = error_code(error)
        print(f"{subject} failed: {code}")
        respond(event, "FAILED", event.get("PhysicalResourceId") or "not-made", f"{subject}: {code}")
        return
    print(f"{subject} done")
    try:
        respond(event, "SUCCESS", physical_id)
    except Exception:
        if event["RequestType"] == "Create" and event["ResourceType"] == ACCESS_KEY:
            # The stack never learns this key's id, so nothing would ever delete it.
            remove(iam, ssm, ACCESS_KEY, physical_id, event["ResourceProperties"])
        raise
