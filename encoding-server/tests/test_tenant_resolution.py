"""services/authorization_service.py resolves the customer the way
genai-proxy-server does (CustomerProfileService.resolveIdentity): the token's
azp names the app, and the profile is the (sub, client) row; an azp no app
claims falls back to the sub's web-app profile, never to whichever row sorts
first."""
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

from services import authorization_service  # noqa: E402

WEB_CLIENT_ID = "WebAppClientId123"
ADMIN_CLIENT_ID = "AdminPanelClientId456"
SUB = "auth0|person-1"


class FakeProfileTable:
    """CustomerProfile (PK sub, SK client); a query returns rows in sort-key order."""

    def __init__(self, rows):
        self.rows = sorted(rows, key=lambda r: (r["sub"], r["client"]))
        self.calls = []

    def get_item(self, Key, **kwargs):
        self.calls.append("GetItem")
        for row in self.rows:
            if row["sub"] == Key["sub"] and row["client"] == Key["client"]:
                return {"Item": dict(row)}
        return {}

    def query(self, KeyConditionExpression, **kwargs):
        self.calls.append("Query")
        sub = KeyConditionExpression.get_expression()["values"][1]
        return {"Items": [dict(r) for r in self.rows if r["sub"] == sub]}

    def scan(self, **kwargs):
        raise AssertionError("a profile is never found by Scan")


ROWS = [
    {"sub": SUB, "client": "ADMIN_PANEL", "customerId": "CU-ADMIN"},
    {"sub": SUB, "client": "REACT_APP", "customerId": "CU-WEB"},
]


def event(azp=None, sub=SUB):
    claims = {"sub": sub}
    if azp is not None:
        claims["azp"] = azp
    return {"requestContext": {"authorizer": {"jwt": {"claims": claims}}}}


class TenantResolutionTest(unittest.TestCase):

    def resolve(self, ev, rows=ROWS, client_ids=True):
        table = FakeProfileTable(rows)
        resource = mock.MagicMock()
        resource.Table.return_value = table
        env = {"AUTH0_REACT_APP_CLIENT_IDS": f" other-web , {WEB_CLIENT_ID}",
               "AUTH0_ADMIN_PANEL_CLIENT_IDS": ADMIN_CLIENT_ID} if client_ids else \
            {"AUTH0_REACT_APP_CLIENT_IDS": "", "AUTH0_ADMIN_PANEL_CLIENT_IDS": ""}
        with mock.patch.dict(os.environ, env), mock.patch("boto3.resource", return_value=resource):
            result = authorization_service.AuthorizationService().verify_user(ev)
        return result, table

    def test_a_web_app_token_resolves_the_web_app_profile(self):
        (ok, customer_id, _), table = self.resolve(event(azp=WEB_CLIENT_ID))
        self.assertTrue(ok)
        self.assertEqual(customer_id, "CU-WEB")
        self.assertEqual(table.calls, ["GetItem"])

    def test_an_admin_panel_token_resolves_the_admin_panel_profile(self):
        # azp matching is case-insensitive, as in the proxy.
        (ok, customer_id, _), _ = self.resolve(event(azp=ADMIN_CLIENT_ID.lower()))
        self.assertTrue(ok)
        self.assertEqual(customer_id, "CU-ADMIN")

    def test_an_unknown_azp_falls_back_to_the_web_app_profile_not_the_first_row(self):
        for azp in ("some-other-app", None):
            with self.subTest(azp=azp):
                (ok, customer_id, _), table = self.resolve(event(azp=azp))
                self.assertTrue(ok)
                self.assertEqual(customer_id, "CU-WEB")
                self.assertEqual(table.calls, ["Query"])

    def test_unconfigured_client_ids_fall_back_the_same_way(self):
        (ok, customer_id, _), _ = self.resolve(event(azp=WEB_CLIENT_ID), client_ids=False)
        self.assertTrue(ok)
        self.assertEqual(customer_id, "CU-WEB")

    def test_an_app_without_a_profile_is_refused_not_given_another_apps_account(self):
        (ok, customer_id, error), _ = self.resolve(event(azp=ADMIN_CLIENT_ID), rows=ROWS[1:])
        self.assertFalse(ok)
        self.assertIsNone(customer_id)
        self.assertEqual(error["statusCode"], 403)
        self.assertEqual(json.loads(error["body"])["code"], "PROFILE_NOT_FOUND")

    def test_a_token_without_sub_is_refused(self):
        (ok, _, error), _ = self.resolve({"requestContext": {"authorizer": {"jwt": {"claims": {}}}}})
        self.assertFalse(ok)
        self.assertEqual(error["statusCode"], 401)
        self.assertNotIn("Access-Control-Allow-Origin", error["headers"])


if __name__ == "__main__":
    unittest.main()
