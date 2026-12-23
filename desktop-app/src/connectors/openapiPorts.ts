import type { CredentialMap } from '../runner/secrets';

/**
 * What the facade and the MCP host need of the OpenAPI connector modules (connectors/openapi.ts and
 * connectors/httpTool.ts, built as their own pieces): until main.ts hands them in, the OpenAPI routes
 * answer 501 NOT_IMPLEMENTED_LOCALLY and a run leaves an OpenAPI connector out.
 */

/** A refusal in the proxy's envelope: the status, the code the apps translate, its params and the English. */
export interface OpenApiRefusal {
  status: number;
  code: string;
  params?: Record<string, string>;
  error: string;
}

export interface OpenApiReader {
  /** POST /connectors/openapi/preview's answer, as the cloud's (SpecPreviewResult): a failure is `ok: false` with its code. */
  preview(request: { specUrl: string; credentialRef: string }): Promise<unknown>;
  /** The ticked operations checked as the cloud's import checks them: the tool records to keep, or why nothing is kept. */
  importOperations(request: { specUrl: string; credentialRef: string; operations: unknown[] }): Promise<{ operations: unknown[] } | { refusal: OpenApiRefusal }>;
}

export interface OperationRunner {
  /** One operation sent with the call's arguments and the key, its answer transformed as the cloud's HttpTool does. */
  run(operation: unknown, args: Record<string, unknown>, credentials: CredentialMap): Promise<{ content: string; isError: boolean }>;
}
