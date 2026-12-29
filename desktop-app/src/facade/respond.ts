import { addressNotAllowedText, keyNotAllowedText } from '../connectors/mcpRemote';
import { FACADE_CODES, FacadeCode, Feature } from './types';

/** The header a generation answers with, naming the conversation the turn went into. */
export const CONVERSATION_ID_HEADER = 'X-Conversation-Id';
/** The header a generation answers with, naming the reply's message. */
export const RESPONSE_MESSAGE_ID_HEADER = 'X-Response-Message-Id';

const JSON_TYPE = 'application/json; charset=utf-8';
/** What the proxy's generation stream is sent as: one JSON frame per line. */
export const NDJSON_TYPE = 'application/x-ndjson; charset=utf-8';

/** A JSON answer, as the proxy sends one. */
export function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...init.headers } });
}

export function noContent(): Response {
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}

/** The proxy's error envelope (messages/ServerMessage.kt ErrorResponse): the English, the code the apps translate it by, and its params. */
export interface MessageBody {
  error: string;
  code: string;
  params?: Record<string, string>;
  detail?: string;
}

/** The English for each of the facade's own codes; the apps show their own wording of the code. */
const ENGLISH: Record<FacadeCode, (params: Record<string, string>) => string> = {
  LOGIN_REQUIRED: (params) => `Sign in to use ${params.feature ?? 'this'}.`,
  OFFLINE: (params) => `Unbiase AI can't be reached right now, and ${params.feature ?? 'this'} needs it.`,
  NOT_IMPLEMENTED_LOCALLY: () => "This isn't available on this Mac yet.",
  ENGINE_STARTING: () => 'Starting the engine…',
  ENGINE_STOPPED: () => 'The engine stopped before it answered. This may have been done, so check before you try again.',
  ANSWER_LOST: () => 'Something went wrong. This may have been done, so check before you try again.',
  ENGINE_FAILED: () => "The engine couldn't start.",
  ACCOUNT_CHANGED: () => "You switched accounts, so this wasn't done.",
  NO_INTERNET: () => 'No internet. Replies need your model provider; search and memory still work here.',
  VENDOR_UNREACHABLE: () => "Your model provider couldn't be reached. Check the connection and try again.",
  KEY_REPLACED_ELSEWHERE: (params) => `Your ${params.vendor ?? ''} key was replaced on ${params.setOn ?? 'another device'} (${params.replacedAt ?? 'another day'}). The newer key is the one in use.`,
  KEY_CHANGED_MEANWHILE: (params) => `Another key for ${params.name ?? 'a connector'} was saved in the cloud in the meantime, so this one wasn't saved there. To use it everywhere, type it again.`,
  SIGN_OUT_AFTER_SYNC: () => 'This Mac is still syncing. Signing out goes on as soon as that is done.',
  CONNECTOR_ADDRESS_NOT_ALLOWED: (params) => addressNotAllowedText(params.address ?? 'That address'),
  CONNECTOR_KEY_NOT_ALLOWED: (params) => keyNotAllowedText(params.address ?? 'its address'),
  KEY_NAME_INVALID: () => "The key's name has an invisible character in it that can't be used. Type the name again.",
};

/** A server message in the proxy's envelope: `code` and `params` for the apps, `error` for anyone else. */
export function message(status: number, code: string, params: Record<string, string> = {}, error?: string): Response {
  const english = error ?? (code in ENGLISH ? ENGLISH[code as FacadeCode](params) : code);
  const body: MessageBody = { error: english, code, ...(Object.keys(params).length && { params }) };
  return json(body, { status });
}

/** 401: the route needs the account, and the app is This Mac. */
export function loginRequired(feature: Feature): Response {
  return message(401, FACADE_CODES.LOGIN_REQUIRED, { feature });
}

/** 503: the route needs our server, and the account is cached. */
export function offline(feature: Feature): Response {
  return message(503, FACADE_CODES.OFFLINE, { feature });
}

/** 501: a local route with no handler in this build. */
export function notImplementedLocally(handlerName: string): Response {
  return message(501, FACADE_CODES.NOT_IMPLEMENTED_LOCALLY, { handler: handlerName });
}

export function notFound(code = 'NOT_FOUND', error = 'Not found.'): Response {
  return message(404, code, {}, error);
}

export function badRequest(code = 'INVALID_INPUT', error = 'Invalid input.'): Response {
  return message(400, code, {}, error);
}

/** A stream of NDJSON frames to write to while the handler works. `close` ends it; `fail` ends it early. */
export interface NdjsonStream {
  response: Response;
  write(frame: unknown): void;
  close(): void;
  /** The page stopped reading. */
  closed: Promise<void>;
}

/**
 * A streamed answer in the proxy's wire shape: one JSON frame per line, with the conversation and
 * reply ids in the headers so the page learns them before the first frame.
 */
export function ndjson(headers: Record<string, string> = {}): NdjsonStream {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let done = false;
  let onClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    onClosed = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c;
    },
    cancel: () => {
      done = true;
      onClosed();
    },
  });
  const response = new Response(body, {
    status: 200,
    headers: { 'content-type': NDJSON_TYPE, 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...headers },
  });
  return {
    response,
    closed,
    write: (frame) => {
      if (done) return;
      controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
    },
    close: () => {
      if (done) return;
      done = true;
      controller.close();
      onClosed();
    },
  };
}
