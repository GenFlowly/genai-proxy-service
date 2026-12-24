"""Credentials from DynamoDB + KMS: the engine's existing resolvers."""


class CloudCredentials:
    def llm(self, account_id, provider, platform_key_id=None):
        from graph.credentials import credentials_for
        return credentials_for({"customer_id": account_id, "llm_provider": provider,
                                "platform_key_id": platform_key_id})

    def api_key(self, account_id, provider):
        from graph.credentials import resolve_api_key
        return resolve_api_key(provider, account_id, None, source="port")

    def tools(self, account_id, refs):
        from graph.tool_credentials import resolve_tool_credentials
        return resolve_tool_credentials(account_id, refs)

    def has_key(self, account_id, provider):
        from graph.credentials import resolve_credentials
        return bool((resolve_credentials(account_id, provider) or {}).get(f"{provider}_api_key"))
