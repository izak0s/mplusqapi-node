import { randomUUID } from 'node:crypto';
import { Agent, request as httpsRequest } from 'node:https';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { setTimeZone } from './datetime';
import { MplusApiClientError, MplusApiCommunicationError, MplusApiFaultError, MplusApiServerError } from './errors';
import { parseEnvelopeBody, type SoapFault } from './soap';

declare const __PKG_VERSION__: string | undefined;
const USER_AGENT = `mplusqapi-node/${typeof __PKG_VERSION__ !== 'undefined' ? __PKG_VERSION__ : 'dev'}`;

/** Errors where the connection was never established — the request cannot have been processed. */
const SAFE_RETRY_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
/** Gateway HTTP statuses safe to retry on idempotent calls. */
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
const MAX_RETRY_AFTER_MS = 60_000;

/** Payload passed to `onRequest` before each HTTP attempt. */
export interface RequestHookEvent {
  operationName: string;
  requestId: string;
  attempt: number;
}

/** Payload passed to `onResponse` after each HTTP attempt settles. */
export interface ResponseHookEvent extends RequestHookEvent {
  durationMs: number;
  httpStatus?: number;
  error?: unknown;
}

/** Payload passed to `onRetry` before waiting to retry a failed attempt. */
export interface RetryHookEvent extends RequestHookEvent {
  delayMs: number;
  error: MplusApiCommunicationError;
}

/** Per-request overrides accepted by every client method. */
export interface MplusRequestOptions {
  /** Correlation ID sent as `X-Request-Id`. Auto-generated when omitted. */
  requestId?: string;
  /** Abort this individual request (including pending retry waits). */
  signal?: AbortSignal;
  /** Override the client's per-attempt timeout (in seconds) for this request. */
  timeout?: number;
  /** Override client-level `Mplus-Employee` / `Mplus-Workplace` headers for this request. */
  context?: ContextOptions;
  /** Override whether transient network and 502/503/504 errors may be retried for this call. */
  idempotent?: boolean;
}

/** Authentication configuration for the MplusKASSA API. Defaults to `type: 'header'` (API v43.1.1+). */
export type AuthOptions =
  /** HTTP Basic auth header (`Authorization: Basic …`). Requires API v43.1.1+. Default when `type` is omitted. */
  | { type?: 'header'; ident: string; secret: string }
  /** Legacy URL query parameters (`?ident=…&secret=…`). Works on all API versions. */
  | { type: 'query'; ident: string; secret: string };

/** Optional Mplus-* headers (`Mplus-Employee`, `Mplus-Workplace`). Not supported by all API calls. */
export interface ContextOptions {
  /** Which employee executes the action (`Mplus-Employee`). Matches WSDL `employeeNumber`. */
  employeeNumber?: number;
  /** Which branch and workplace execute the action (`Mplus-Workplace`). Structurally compatible with WSDL `WorkplaceIdentifier`. */
  workplace?: {
    branchNumber: number;
    workplaceNumber: number;
  };
}

/**
 * @deprecated Legacy `{ host, port, ident, secret }` options — scheduled for removal in v2.0.0.
 * Use `endpoint` and `auth` instead.
 */
export interface LegacyConnectionOptions {
  /** @deprecated Use `endpoint` and `auth` instead. */
  host: string;
  /** @deprecated Use `endpoint` and `auth` instead. */
  port: number;
  /** @deprecated Use `endpoint` and `auth` instead. */
  ident: string;
  /** @deprecated Use `endpoint` and `auth` instead. */
  secret: string;
  endpoint?: never;
  auth?: never;
}

type ConnectionOptions =
  | {
      /** Full HTTPS endpoint URL, including optional port and path (e.g. `https://api.mpluskassa.nl:12345/`). */
      endpoint: string | URL;
      /** Authentication method and credentials. */
      auth: AuthOptions;
      host?: never;
      port?: never;
      ident?: never;
      secret?: never;
    }
  | LegacyConnectionOptions;

export type TransportOptions = ConnectionOptions & {
  /** Optional Mplus-* context headers (`Mplus-Employee`, `Mplus-Workplace`). */
  context?: ContextOptions;
  /** Request timeout in seconds. Default: 30. */
  timeout?: number;
  /** Max retry attempts on network/transport errors. Default: 3. */
  maxRetries?: number;
  /** Base retry delay in ms (exponential backoff). Default: 500. */
  retryDelay?: number;
  /**
   * IANA time zone used to interpret/emit the API's wall-clock date structs.
   * Default: 'Europe/Amsterdam'. Process-wide — see setTimeZone in datetime.ts.
   */
  timezone?: string;
  /** Abort all in-flight requests from this client (e.g. on shutdown). */
  signal?: AbortSignal;
  /** Custom Node.js HTTPS Agent for connection pooling, proxies, or custom TLS certificates. Ignored when `httpClient` is provided. */
  httpsAgent?: Agent;
  /** Custom HTTP transport (e.g. for testing or proxying). Defaults to built-in `node:https`. */
  httpClient?: HttpClient;
  /** Invoked before each HTTP attempt. */
  onRequest?: (event: RequestHookEvent) => void;
  /** Invoked after each HTTP attempt settles (success or error). */
  onResponse?: (event: ResponseHookEvent) => void;
  /** Invoked right before waiting to retry a failed attempt. */
  onRetry?: (event: RetryHookEvent) => void;
};

function contextHeaders(context?: ContextOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (context?.employeeNumber !== undefined) {
    headers['Mplus-Employee'] = String(context.employeeNumber);
  }
  if (context?.workplace) {
    headers['Mplus-Workplace'] = `${context.workplace.branchNumber}.${context.workplace.workplaceNumber}`;
  }
  return headers;
}

function parseRetryAfterMs(headers?: HttpResponse['headers']): number | undefined {
  const raw = headers && Object.entries(headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value) return undefined;

  const seconds = Number(value);
  const delayMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(delayMs) ? undefined : Math.min(Math.max(0, delayMs), MAX_RETRY_AFTER_MS);
}

let legacyWarningEmitted = false;
let legacyRequestIdWarningEmitted = false;

/** Resolves connection, auth, and context options into a target URL and base headers. */
export function resolveConnection(options: TransportOptions): { url: string; headers: Record<string, string> } {
  const isLegacy = options.endpoint === undefined;
  const endpoint = isLegacy ? `https://${options.host}:${options.port}/` : options.endpoint;
  const auth: AuthOptions = isLegacy ? { type: 'query', ident: options.ident, secret: options.secret } : options.auth;

  const url = new URL(endpoint);
  if (url.protocol !== 'https:') throw new Error(`Endpoint URL must use https: (got ${url.protocol})`);
  if (url.username || url.password) throw new Error('Endpoint URL must not contain credentials');
  url.hash = '';

  const headers: Record<string, string> = {};
  const authType = auth.type ?? 'header';

  if (authType === 'header') {
    headers['Authorization'] = `Basic ${Buffer.from(`${auth.ident}:${auth.secret}`, 'utf8').toString('base64')}`;
  } else if (authType === 'query') {
    url.searchParams.set('ident', auth.ident);
    url.searchParams.set('secret', auth.secret);
  } else {
    throw new Error(`Unknown auth type: ${String(authType)}`);
  }

  Object.assign(headers, contextHeaders(options.context));

  if (isLegacy && !legacyWarningEmitted) {
    legacyWarningEmitted = true;
    process.emitWarning(
      'Passing `host`, `port`, `ident`, and `secret` directly to MplusKassaClient is deprecated. Use `endpoint` and `auth` instead.',
      { type: 'DeprecationWarning', code: 'MPLUSQAPI_DEP0001' },
    );
  }

  return { url: url.toString(), headers };
}

/** A completed HTTP response. Any status — non-2xx is not an error here. */
export interface HttpResponse {
  status: number;
  body: string;
  headers?: Record<string, string | string[] | undefined>;
}

export interface HttpRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Performs one HTTP POST. Resolves for any completed response (including 4xx/5xx);
 * rejects only on transport failure, with `code` set (e.g. 'ECONNREFUSED').
 * Injectable so tests can run without sockets; defaults to built-in `node:https`.
 */
export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

function abortError(): NodeJS.ErrnoException {
  const e = new Error('Request aborted') as NodeJS.ErrnoException;
  e.code = 'ABORT_ERR';
  return e;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Converts a parsed SOAP fault into the appropriate typed error subclass. */
export function faultToError(
  fault: SoapFault,
  operationName: string,
  xmlRequest: string,
  xmlResponse: string,
  requestId?: string,
): MplusApiFaultError {
  const { faultcode, faultstring, detail } = fault;
  const message = `[${faultcode}] ${operationName}: ${faultstring}`;
  const context = { operationName, requestId, detail };
  if (faultcode.startsWith('Client')) {
    return new MplusApiClientError(message, faultcode, xmlRequest, xmlResponse, context);
  }
  if (faultcode.startsWith('Server')) {
    return new MplusApiServerError(message, faultcode, xmlRequest, xmlResponse, context);
  }
  return new MplusApiFaultError(message, faultcode, xmlRequest, xmlResponse, context);
}

export function decompressResponse(res: Readable, encodingHeader?: string | string[]): Readable {
  const encoding = (Array.isArray(encodingHeader) ? encodingHeader[0] : (encodingHeader ?? '')).toLowerCase().trim();
  if (encoding === 'gzip' || encoding === 'x-gzip') return res.pipe(createGunzip());
  if (encoding === 'deflate') return res.pipe(createInflate());
  if (encoding === 'br') return res.pipe(createBrotliDecompress());
  return res;
}

function createNodeHttpsClient(getAgent: () => Agent): HttpClient {
  return (req) =>
    new Promise<HttpResponse>((resolve, reject) => {
      if (req.signal?.aborted) {
        reject(abortError());
        return;
      }

      const url = new URL(req.url);
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (onAbort) {
          req.signal?.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };

      const clientReq = httpsRequest(
        {
          method: 'POST',
          hostname: url.hostname,
          port: url.port,
          path: url.pathname + url.search,
          agent: getAgent(),
          headers: {
            'Accept-Encoding': 'gzip, deflate, br',
            ...req.headers,
            'Content-Length': Buffer.byteLength(req.body),
          },
        },
        (res) => {
          const stream = decompressResponse(res, res.headers['content-encoding']);
          const chunks: Buffer[] = [];
          const onError = (err: Error) => {
            cleanup();
            if (stream !== res) stream.destroy();
            reject(err);
          };
          res.on('error', onError);
          if (stream !== res) stream.on('error', onError);
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('end', () => {
            cleanup();
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers });
          });
        },
      );

      clientReq.on('error', (err) => {
        cleanup();
        reject(err);
      });
      clientReq.on('close', cleanup);

      if (req.timeoutMs > 0) {
        clientReq.setTimeout(req.timeoutMs, () => {
          const e = new Error(`Request timed out after ${req.timeoutMs}ms`) as NodeJS.ErrnoException;
          e.code = 'ETIMEDOUT';
          clientReq.destroy(e);
        });
      }

      if (req.signal) {
        onAbort = () => clientReq.destroy(abortError());
        req.signal.addEventListener('abort', onAbort, { once: true });
      }

      clientReq.write(req.body);
      clientReq.end();
    });
}

export class SoapTransport {
  private readonly url: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelay: number;
  private readonly signal?: AbortSignal;
  private readonly httpClient: HttpClient;
  private readonly onRequest?: (event: RequestHookEvent) => void;
  private readonly onResponse?: (event: ResponseHookEvent) => void;
  private readonly onRetry?: (event: RetryHookEvent) => void;
  private ownedAgent?: Agent;

  constructor(options: TransportOptions, httpClient?: HttpClient) {
    const { url, headers } = resolveConnection(options);
    if (options.timezone !== undefined) {
      setTimeZone(options.timezone);
    }
    this.url = url;
    this.baseHeaders = {
      'Content-Type': 'text/xml; charset=utf-8',
      'User-Agent': USER_AGENT,
      ...headers,
    };
    this.timeoutMs = (options.timeout ?? 30) * 1000;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelay = options.retryDelay ?? 500;
    this.signal = options.signal;
    this.onRequest = options.onRequest;
    this.onResponse = options.onResponse;
    this.onRetry = options.onRetry;
    const customClient = httpClient ?? options.httpClient;
    this.httpClient =
      customClient ??
      createNodeHttpsClient(() => {
        if (options.httpsAgent) return options.httpsAgent;
        this.ownedAgent ??= new Agent({ keepAlive: true, maxSockets: 50 });
        return this.ownedAgent;
      });
  }

  /** Destroys idle keep-alive sockets owned by this transport. Does not close a caller-supplied `httpsAgent`. */
  close(): void {
    this.ownedAgent?.destroy();
    this.ownedAgent = undefined;
  }

  async send(
    operationName: string,
    xmlRequest: string,
    options?: string | MplusRequestOptions,
    idempotent = false,
  ): Promise<string> {
    const { body } = await this.sendWithMeta(operationName, xmlRequest, options, idempotent);
    return body;
  }

  /** Sends a SOAP request and returns both the XML response body and the resolved `requestId`. */
  async sendWithMeta(
    operationName: string,
    xmlRequest: string,
    options?: string | MplusRequestOptions,
    idempotent = false,
  ): Promise<{ body: string; requestId: string }> {
    let opts: MplusRequestOptions;
    if (typeof options === 'string') {
      if (!legacyRequestIdWarningEmitted) {
        legacyRequestIdWarningEmitted = true;
        process.emitWarning(
          'Passing `requestId` as a string argument is deprecated. Pass `{ requestId }` in the options object instead.',
          { type: 'DeprecationWarning', code: 'MPLUSQAPI_DEP0002' },
        );
      }
      opts = { requestId: options };
    } else {
      opts = options ?? {};
    }
    const signal = this.signal && opts.signal ? AbortSignal.any([this.signal, opts.signal]) : (opts.signal ?? this.signal);
    const timeoutMs = opts.timeout !== undefined ? opts.timeout * 1000 : this.timeoutMs;
    const extraHeaders = contextHeaders(opts.context);
    const effectiveIdempotent = opts.idempotent ?? idempotent;

    // One ID across all retry attempts so a single logical call traces as one
    // entry if the server logs the header. Correlation only — dedup of retried
    // mutations is handled by idempotencyKey, not this header.
    const rid = opts.requestId ?? randomUUID();
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const body = await this.sendOnce(operationName, xmlRequest, rid, attempt, extraHeaders, timeoutMs, signal);
        return { body, requestId: rid };
      } catch (err) {
        lastError = err;
        if (attempt >= this.maxRetries || !this.isRetryable(err, effectiveIdempotent, signal)) {
          throw err;
        }
        const commErr = err as MplusApiCommunicationError;
        // Honor Retry-After when present; otherwise full jitter on exponential backoff.
        const backoff = this.retryDelay * 2 ** attempt;
        const waitMs = commErr.retryAfterMs ?? Math.round(backoff * (0.5 + Math.random() * 0.5));
        this.onRetry?.({ operationName, requestId: rid, attempt, delayMs: waitMs, error: commErr });
        try {
          await sleep(waitMs, signal);
        } catch (sleepErr) {
          const e = sleepErr as NodeJS.ErrnoException;
          throw new MplusApiCommunicationError(e.message, xmlRequest, '', e.code, undefined, undefined, {
            operationName,
            requestId: rid,
            cause: sleepErr,
          });
        }
      }
    }
    throw lastError;
  }

  /**
   * HTTP 429 is retried for any call (request was not processed). Idempotent
   * calls (reads and operations carrying an idempotencyKey) also retry network
   * errors and 502/503/504 gateway responses. Non-idempotent mutations only
   * retry errors where the connection was never established.
   */
  private isRetryable(err: unknown, idempotent: boolean, signal?: AbortSignal): boolean {
    if (!(err instanceof MplusApiCommunicationError) || signal?.aborted) return false;
    if (err.httpStatus === 429) return true;
    if (idempotent) {
      return err.httpStatus === undefined || RETRYABLE_HTTP_STATUSES.has(err.httpStatus);
    }
    return err.code !== undefined && SAFE_RETRY_CODES.has(err.code);
  }

  private async sendOnce(
    operationName: string,
    xmlRequest: string,
    requestId: string,
    attempt: number,
    extraHeaders: Record<string, string>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const startedAt = Date.now();
    this.onRequest?.({ operationName, requestId, attempt });

    let response: HttpResponse;
    try {
      response = await this.httpClient({
        url: this.url,
        headers: {
          ...this.baseHeaders,
          ...extraHeaders,
          SOAPAction: operationName,
          'X-Request-Id': requestId,
        },
        body: xmlRequest,
        timeoutMs,
        signal,
      });
    } catch (err) {
      // Transport-level failure: no response was received.
      const code = (err as NodeJS.ErrnoException).code;
      const message = err instanceof Error ? err.message : String(err);
      const commErr = new MplusApiCommunicationError(message, xmlRequest, '', code, undefined, undefined, {
        operationName,
        requestId,
        cause: err,
      });
      this.onResponse?.({ operationName, requestId, attempt, durationMs: Date.now() - startedAt, error: commErr });
      throw commErr;
    }

    const xmlResponse = response.body;
    if (response.status >= 200 && response.status < 300) {
      this.onResponse?.({
        operationName,
        requestId,
        attempt,
        durationMs: Date.now() - startedAt,
        httpStatus: response.status,
      });
      return xmlResponse;
    }

    // Non-2xx: the server responded. Surface a SOAP fault if one is present,
    // otherwise a generic communication error carrying the HTTP status.
    let failure: MplusApiFaultError | MplusApiCommunicationError | undefined;
    try {
      const parsed = parseEnvelopeBody(xmlResponse);
      if ('fault' in parsed) {
        failure = faultToError(parsed.fault, operationName, xmlRequest, xmlResponse, requestId);
      }
    } catch {
      // Non-SOAP body (e.g. gateway HTML error page) — fall through to HTTP communication error.
    }

    failure ??= new MplusApiCommunicationError(
      `HTTP ${response.status}`,
      xmlRequest,
      xmlResponse,
      undefined,
      response.status,
      parseRetryAfterMs(response.headers),
      { operationName, requestId },
    );

    this.onResponse?.({
      operationName,
      requestId,
      attempt,
      durationMs: Date.now() - startedAt,
      httpStatus: response.status,
      error: failure,
    });
    throw failure;
  }
}
