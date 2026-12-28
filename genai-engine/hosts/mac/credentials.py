"""No keys on the Mac (I-9 rule 3): every vendor call carries this marker in
place of a key, and the gateway puts the partition's real key in its place.
Whether a key exists is the vault's to answer: has_key asks Electron for the
partition's key names (hosts/mac/keys.py), never a value. A tool's credential is the marker
too: web search sends it to the gateway's tavily route; connectors reach the
gateway as `connector:<id>` once the item layer serves them (phase 3). The marker
goes to any address and any place in a request: the gateway checks where the real key goes."""
from graph_tools.providers.keys import StoredKey
from ports.credentials import GATEWAY


class GatewayCredentials:
    def llm(self, account_id, provider, platform_key_id=None):
        return {f"{provider}_api_key": GATEWAY}

    def api_key(self, account_id, provider):
        return GATEWAY

    def tools(self, account_id, refs):
        return {ref: StoredKey(ref, {"api_key": GATEWAY}, any_place=True) for ref in refs if ref}

    def has_key(self, account_id, provider):
        from hosts.mac import keys

        return keys.has_provider_key(account_id, provider)
