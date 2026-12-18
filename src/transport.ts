import { Agent, request as httpsRequest } from 'node:https';
import { setTimeZone } from './datetime';
import { MplusApiClientError, MplusApiCommunicationError, MplusApiFaultError, MplusApiServerError } from './errors';
import { parseEnvelopeBody } from './soap';

/** Errors where the connection was never established — the request cannot have been processed. */
const SAFE_RETRY_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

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
};

let legacyWarningEmitted = false;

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

  if (options.context?.employeeNumber !== undefined) {
    headers['Mplus-Employee'] = String(options.context.employeeNumber);
  }
  if (options.context?.workplace) {
    headers['Mplus-Workplace'] = `${options.context.workplace.branchNumber}.${options.context.workplace.workplaceNumber}`;
  }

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
 * Injectable so tests can run without sockets; defaults to {@link nodeHttpsClient}.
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

const keepAliveAgent = new Agent({ keepAlive: true });

const nodeHttpsClient: HttpClient = (req) =>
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
        agent: keepAliveAgent,
        headers: { ...req.headers, 'Content-Length': Buffer.byteLength(req.body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', (err) => {
          cleanup();
          reject(err);
        });
        res.on('end', () => {
          cleanup();
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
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

export class SoapTransport {
  private readonly url: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelay: number;
  private readonly signal?: AbortSignal;
  private readonly httpClient: HttpClient;

  constructor(options: TransportOptions, httpClient: HttpClient = nodeHttpsClient) {
    const { url, headers } = resolveConnection(options);
    if (options.timezone !== undefined) {
      setTimeZone(options.timezone);
    }
    this.url = url;
    this.baseHeaders = {
      'Content-Type': 'text/xml; charset=utf-8',
      'User-Agent': 'mplusqapi-node',
      ...headers,
    };
    this.timeoutMs = (options.timeout ?? 30) * 1000;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelay = options.retryDelay ?? 500;
    this.signal = options.signal;
    this.httpClient = httpClient;
  }

  async send(operationName: string, xmlRequest: string, requestId?: string, idempotent = false): Promise<string> {
    // One ID across all retry attempts so a single logical call traces as one
    // entry if the server logs the header. Correlation only — dedup of retried
    // mutations is handled by idempotencyKey, not this header.
    const rid = requestId ?? `mpac_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) {
        // Full jitter on exponential backoff to avoid synchronized retries.
        const backoff = this.retryDelay * 2 ** (attempt - 1);
        try {
          await sleep(backoff * (0.5 + Math.random() * 0.5), this.signal);
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          throw new MplusApiCommunicationError(e.message, xmlRequest, '', e.code);
        }
      }
      try {
        return await this.sendOnce(operationName, xmlRequest, rid);
      } catch (err) {
        lastError = err;
        if (!this.isRetryable(err, idempotent)) {
          throw err;
        }
      }
    }
    throw lastError;
  }

  /**
   * Idempotent calls (request carries an idempotencyKey) may retry any
   * communication error. For everything else, only retry when the request
   * provably never reached the server — a timeout or reset after sending a
   * non-idempotent mutation (e.g. createOrder) could otherwise duplicate it.
   */
  private isRetryable(err: unknown, idempotent: boolean): boolean {
    if (!(err instanceof MplusApiCommunicationError) || this.signal?.aborted) return false;
    if (idempotent) return true;
    return err.code !== undefined && SAFE_RETRY_CODES.has(err.code);
  }

  private async sendOnce(operationName: string, xmlRequest: string, requestId: string): Promise<string> {
    let response: HttpResponse;
    try {
      response = await this.httpClient({
        url: this.url,
        headers: {
          ...this.baseHeaders,
          SOAPAction: operationName,
          'X-Request-Id': requestId,
        },
        body: xmlRequest,
        timeoutMs: this.timeoutMs,
        signal: this.signal,
      });
    } catch (err) {
      // Transport-level failure: no response was received.
      const code = (err as NodeJS.ErrnoException).code;
      const message = err instanceof Error ? err.message : String(err);
      throw new MplusApiCommunicationError(message, xmlRequest, '', code);
    }

    const xmlResponse = response.body;
    if (response.status >= 200 && response.status < 300) {
      return xmlResponse;
    }

    // Non-2xx: the server responded. Surface a SOAP fault if one is present,
    // otherwise a generic communication error carrying the HTTP status.
    try {
      const parsed = parseEnvelopeBody(xmlResponse);
      if ('fault' in parsed) {
        const { faultcode, faultstring } = parsed.fault;
        const message = `[${faultcode}] ${operationName}: ${faultstring}`;
        if (faultcode.startsWith('Client')) {
          throw new MplusApiClientError(message, faultcode, xmlRequest, xmlResponse);
        } else if (faultcode.startsWith('Server')) {
          throw new MplusApiServerError(message, faultcode, xmlRequest, xmlResponse);
        } else {
          throw new MplusApiFaultError(message, faultcode, xmlRequest, xmlResponse);
        }
      }
    } catch (parseErr) {
      if (
        parseErr instanceof MplusApiClientError ||
        parseErr instanceof MplusApiServerError ||
        parseErr instanceof MplusApiFaultError
      ) {
        throw parseErr;
      }
    }

    throw new MplusApiCommunicationError(`HTTP ${response.status}`, xmlRequest, xmlResponse, undefined, response.status);
  }
}
