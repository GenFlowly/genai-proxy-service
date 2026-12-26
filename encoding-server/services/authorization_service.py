import os
import boto3
import json
import logging
from typing import Dict, Any, FrozenSet, Optional, Tuple

from boto3.dynamodb.conditions import Key

from services.content_logging import mask_sub

logger = logging.getLogger()

# CustomerProfile's sort key per app, as genai-proxy-server's AppConfig names them.
CLIENT_REACT_APP = "REACT_APP"
CLIENT_ADMIN_PANEL = "ADMIN_PANEL"


def _client_ids(env_name: str) -> FrozenSet[str]:
    """Auth0 application client ids from a comma-separated env var, lower-cased."""
    return frozenset(
        part.strip().lower() for part in (os.environ.get(env_name) or "").split(",") if part.strip()
    )


def client_app_for_azp(azp: Optional[str]) -> Optional[str]:
    """The profile client of the Auth0 application a token was issued to (its
    azp), or None when no app claims it; the same mapping, from the same
    AUTH0_*_CLIENT_IDS lists, as genai-proxy-server's AppConfig.clientAppForAzp."""
    normalized = (azp or "").strip().lower() if isinstance(azp, str) else ""
    if not normalized:
        return None
    if normalized in _client_ids("AUTH0_REACT_APP_CLIENT_IDS"):
        return CLIENT_REACT_APP
    if normalized in _client_ids("AUTH0_ADMIN_PANEL_CLIENT_IDS"):
        return CLIENT_ADMIN_PANEL
    return None


def _refusal(status: int, error: str, code: str) -> Dict[str, Any]:
    return {
        'statusCode': status,
        'headers': {'Content-Type': 'application/json'},
        'body': json.dumps({'error': error, 'code': code}),
    }


class AuthorizationService:
    """
    Service to handle authorization checks and retrieve customer context.
    """

    def __init__(self):
        region = os.environ.get('AWS_REGION', 'us-east-1')
        self.dynamodb = boto3.resource('dynamodb', region_name=region)
        self.table_name = os.environ.get('CUSTOMER_PROFILE_TABLE_NAME', 'CustomerProfile')
        self.table = self.dynamodb.Table(self.table_name)

    def _profile(self, user_sub: str, client: Optional[str]) -> Optional[Dict[str, Any]]:
        """The caller's profile row, resolved as genai-proxy-server resolves it
        (CustomerProfileService.resolveIdentity): GetItem on (sub, client) when
        the azp names an app, with no fallback to another app's account; else
        the sub's web-app profile, or its only other one."""
        names = {'#cid': 'customerId', '#client': 'client'}
        if client is not None:
            return self.table.get_item(
                Key={'sub': user_sub, 'client': client},
                ProjectionExpression='#cid, #client',
                ExpressionAttributeNames=names,
            ).get('Item')
        items = self.table.query(
            KeyConditionExpression=Key('sub').eq(user_sub),
            ProjectionExpression='#cid, #client',
            ExpressionAttributeNames=names,
        ).get('Items') or []
        return next((item for item in items if item.get('client') == CLIENT_REACT_APP), None) \
            or (items[0] if items else None)

    def verify_user(self, event: Dict[str, Any]) -> Tuple[bool, Optional[str], Optional[Dict[str, Any]]]:
        """
        Verify that the user exists in the DynamoDB table and retrieve their customerId.

        Args:
            event: The Lambda event object containing the request context.

        Returns:
            Tuple containing:
            - bool: True if authorized, False otherwise.
            - str: customerId if authorized, None otherwise.
            - dict: Error response dict if unauthorized, None if authorized.
        """
        try:
            # API Gateway HTTP API (v2) structure: event['requestContext']['authorizer']['jwt']['claims']
            claims = event.get('requestContext', {}).get('authorizer', {}).get('jwt', {}).get('claims', {})
            user_sub = claims.get('sub')

            if not user_sub:
                logger.error("No 'sub' claim found in JWT")
                return False, None, _refusal(401, 'Unauthorized: Missing user identity', 'UNAUTHENTICATED')

            item = self._profile(user_sub, client_app_for_azp(claims.get('azp')))
            if not item:
                logger.warning(f"User {mask_sub(user_sub)} not found in CustomerProfile table")
                return False, None, _refusal(403, 'Forbidden: User profile not found', 'PROFILE_NOT_FOUND')

            customer_id = item.get('customerId')
            if not customer_id:
                logger.error(f"User {mask_sub(user_sub)} found but missing customerId")
                return False, None, _refusal(500, 'Internal Server Error: Invalid user profile', 'INTERNAL_ERROR')

            logger.info(f"User {mask_sub(user_sub)} authorized with customerId: {customer_id}")
            return True, customer_id, None

        except Exception as e:
            logger.error(f"Authorization check failed: {type(e).__name__}")
            return False, None, _refusal(500, 'Internal Server Error during authorization', 'INTERNAL_ERROR')
