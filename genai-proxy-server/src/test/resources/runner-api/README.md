# Runner API contract

Request and response shapes of the Mac app runner's routes (`/api/v1/desktop/...`) and of the coding preferences it reads and saves (`/api/v1/coding-preferences/...`, the `preference*` files), of the local MCP servers a coding agent may use (`/api/v1/local-mcp-servers/...`, the `local-mcp-*` files), and of the MCP bridge a running job calls connectors through (`.../jobs/{jobId}/mcp/...`, the `mcp-*` files), and of the questions a coding agent asks the person (`.../jobs/{jobId}/questions...`, the `question*` and `answer*` files). Three test suites read these files, so the sides can't drift:

- the proxy's route tests (`DesktopRunnerRoutesTest`, `CodingPreferenceRoutesTest`, `LocalMcpServerRoutesTest`, `McpBridgeRoutesTest`);
- the retrieval server's coding job tests (`tests/test_coding_jobs.py`), whose job and runner objects must have exactly these keys;
- the Mac app's fake server (`desktop-app/test/fake-server/`).

Change a shape here first, then make all three pass.
