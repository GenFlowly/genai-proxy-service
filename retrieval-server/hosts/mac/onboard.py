"""The profile as This Mac (UA-615, UA-616): /onboard, /profile*, /save-ai-config.

/onboard answers the proxy's OnboardCustomerResponse for the partition: the
key statuses from this Mac's vault, the preferences, the vector DB statuses,
and the real first-run flags, so the page's consent screen and setup wizard
open on a new Mac as they do on the web. Consent and "onboarding done" are kept
in the partition's profile row (`MacProfile`), which attach moves to the account
with the rest; sync carries them to the cloud's profile (phase 4).

A partition that already has conversations was set up before this route
existed: it counts as onboarded, so an update doesn't show the wizard again.
"""
import asyncio
import logging
from typing import Optional

from fastapi import APIRouter, Request

from hosts.mac import keys
from hosts.mac.identity import Identity, identity_of

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1")

TABLE = "MacProfile"
PROFILE_ID = "profile"
AI_DATA_CONSENT_VERSION = 1
THIS_MAC = "This Mac"
# Preferences whose empty string clears the stored value (saveAIConfigService.ts).
_CLEARABLE = {"preferredAgentId", "preferredCodeAgentId"}


def _storage():
    import ports

    return ports.installed("storage")


def profile(partition: str) -> dict:
    return _storage().get_item(partition, TABLE, {"profileId": PROFILE_ID}) or {"profileId": PROFILE_ID}


def _save(partition: str, row: dict) -> None:
    _storage().put_item(partition, TABLE, {**row, "profileId": PROFILE_ID})


def preferences(partition: str) -> dict:
    prefs = profile(partition).get("aiConfigPreferences")
    return prefs if isinstance(prefs, dict) else {}


def _has_history(partition: str) -> bool:
    return bool(_storage().query(partition, "Conversation", limit=1))


def onboarding_completed(partition: str, row: Optional[dict] = None) -> bool:
    row = row if row is not None else profile(partition)
    if isinstance(row.get("onboardingCompleted"), bool):
        return row["onboardingCompleted"]
    return _has_history(partition)


def consent_given(row: dict) -> bool:
    version = row.get("aiDataConsentVersion")
    return isinstance(version, int) and version >= AI_DATA_CONSENT_VERSION


def mirror_preferred_model(partition: str, ai_vendor: str, model: str, thinking_level: Optional[str]) -> None:
    """A vendor's configured model becomes its preferredModels entry, as the
    proxy's updateVendorConfig mirrors it."""
    row = profile(partition)
    prefs = dict(row.get("aiConfigPreferences") or {})
    current = [m for m in prefs.get("preferredModels") or [] if isinstance(m, dict)]
    existing = next((m for m in current if m.get("aiVendor") == ai_vendor), {})
    entry = {**existing, "aiVendor": ai_vendor, "model": model}
    if thinking_level:
        entry["thinkingLevel"] = thinking_level
    else:
        entry.pop("thinkingLevel", None)
    prefs["preferredModels"] = [m for m in current if m.get("aiVendor") != ai_vendor] + [entry]
    _save(partition, {**row, "aiConfigPreferences": prefs})


def _user(ident: Identity) -> dict:
    user = ident.user if isinstance(ident.user, dict) else {}
    return user if ident.mode != "local" else {}


def _instructions(ident: Identity) -> list:
    """The partition's instructions for the page's first list, once the item
    layer serves them (UA-612); none until then."""
    try:
        from hosts.mac import instructions
    except ImportError:
        return []
    latest = getattr(instructions, "latest_for_onboard", None)
    return latest(ident.partition) if callable(latest) else []


def onboard_answer(ident: Identity) -> dict:
    row = profile(ident.partition)
    user = _user(ident)
    consented = consent_given(row)
    return {
        "customerId": ident.partition,
        "aiConfigPreferences": row.get("aiConfigPreferences") or {},
        "aiVendorAPIKeyStatusList": keys.api_key_statuses(ident.partition),
        "customerName": user.get("name") or THIS_MAC,
        **({"customerPicture": user["picture"]} if user.get("picture") else {}),
        "customerInstructions": _instructions(ident),
        "vectorDBConfigStatusList": keys.vector_db_statuses(ident.partition),
        "onboardingCompleted": onboarding_completed(ident.partition, row),
        "aiDataConsentRequired": not consented,
        "aiDataConsentAt": row.get("aiDataConsentAt") if consented else None,
        "cacheVersions": None,
    }


@router.post("/onboard")
async def onboard(request: Request):
    ident = identity_of(request)
    return await asyncio.to_thread(onboard_answer, ident)


@router.get("/profile")
async def get_profile(request: Request):
    ident = identity_of(request)
    user = _user(ident)
    row = await asyncio.to_thread(profile, ident.partition)
    return {"customerId": user.get("id") or ident.partition, "name": user.get("name") or THIS_MAC,
            **({"email": user["email"]} if user.get("email") else {}),
            **({"picture": user["picture"]} if user.get("picture") else {}),
            **({"username": row["username"]} if row.get("username") else {}),
            "isDiscoverable": False}


@router.post("/profile/username")
async def update_username(request: Request):
    """Usernames are for people search, which needs the account: kept here, sent nowhere."""
    ident = identity_of(request)
    body = await _body(request)
    username = body.get("username") if body else None
    if not isinstance(username, str) or not username.strip():
        return keys.message(400, "INVALID_REQUEST_FORMAT")

    def save():
        _save(ident.partition, {**profile(ident.partition), "username": username.strip()})

    await asyncio.to_thread(save)
    return {}


@router.post("/profile/discoverability")
async def update_discoverability(request: Request):
    identity_of(request)
    return {}


@router.post("/profile/ai-data-consent")
async def ai_data_consent(request: Request):
    ident = identity_of(request)
    at = keys.now_iso()

    def save():
        _save(ident.partition, {**profile(ident.partition), "aiDataConsentAt": at,
                                "aiDataConsentVersion": AI_DATA_CONSENT_VERSION})

    await asyncio.to_thread(save)
    logger.info("AI data consent given on this Mac for %s", "This Mac" if ident.mode == "local" else "an account")
    return {"aiDataConsentAt": at}


@router.post("/profile/onboarding-completed")
async def complete_onboarding(request: Request):
    ident = identity_of(request)

    def save():
        _save(ident.partition, {**profile(ident.partition), "onboardingCompleted": True})

    await asyncio.to_thread(save)
    return {}


def _merged(current: dict, given: dict) -> dict:
    """The stored preferences with the given ones on top: an omitted one keeps
    its value, an empty clearable one goes, a blank snapshot model goes back
    to automatic."""
    out = dict(current)
    for name, value in given.items():
        if (name in _CLEARABLE and value == "") or (
                name == "contextSnapshotModel" and isinstance(value, dict) and not str(value.get("model") or "").strip()):
            out.pop(name, None)
        elif value is not None:
            out[name] = value
    return out


@router.post("/save-ai-config")
async def save_ai_config(request: Request):
    ident = identity_of(request)
    body = await _body(request)
    given = body.get("aiConfigPreferences") if body else None
    if not isinstance(given, dict):
        return keys.message(400, "INVALID_REQUEST_FORMAT")

    def save():
        row = profile(ident.partition)
        other = body.get("otherPreferences")
        _save(ident.partition, {**row, "aiConfigPreferences": _merged(row.get("aiConfigPreferences") or {}, given),
                                **({"otherPreferences": {**(row.get("otherPreferences") or {}), **other}}
                                   if isinstance(other, dict) else {})})

    await asyncio.to_thread(save)
    return {}


async def _body(request: Request) -> Optional[dict]:
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None
