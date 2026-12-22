/** Structured metadata attached to Mplus API errors when available. */
export interface MplusApiErrorContext {
  operationName?: string;
  requestId?: string;
  cause?: unknown;
}

/** Structured metadata attached to SOAP fault errors. */
export interface MplusApiFaultErrorContext extends MplusApiErrorContext {
  detail?: string;
}

export class MplusApiError extends Error {
  readonly xmlRequest: string;
  readonly xmlResponse: string;
  readonly operationName?: string;
  readonly requestId?: string;
  readonly cause?: unknown;

  constructor(message: string, xmlRequest: string, xmlResponse: string, context?: MplusApiErrorContext) {
    super(message);
    this.name = 'MplusApiError';
    this.xmlRequest = xmlRequest;
    this.xmlResponse = xmlResponse;
    this.operationName = context?.operationName;
    this.requestId = context?.requestId;
    if (context?.cause !== undefined) {
      this.cause = context.cause;
    }
  }
}

export class MplusApiFaultError extends MplusApiError {
  readonly faultCode: string;
  readonly detail?: string;

  constructor(message: string, faultCode: string, xmlRequest: string, xmlResponse: string, context?: MplusApiFaultErrorContext) {
    super(message, xmlRequest, xmlResponse, context);
    this.name = 'MplusApiFaultError';
    this.faultCode = faultCode;
    this.detail = context?.detail;
  }
}

/** Server rejected the request (`Client.*` SOAP fault) — fix the request before retrying. */
export class MplusApiClientError extends MplusApiFaultError {
  constructor(message: string, faultCode: string, xmlRequest: string, xmlResponse: string, context?: MplusApiFaultErrorContext) {
    super(message, faultCode, xmlRequest, xmlResponse, context);
    this.name = 'MplusApiClientError';
  }
}

/** Server-side SOAP fault (`Server.*`). Not automatically retried — inspect `faultCode`/`detail` before retrying. */
export class MplusApiServerError extends MplusApiFaultError {
  constructor(message: string, faultCode: string, xmlRequest: string, xmlResponse: string, context?: MplusApiFaultErrorContext) {
    super(message, faultCode, xmlRequest, xmlResponse, context);
    this.name = 'MplusApiServerError';
  }
}

/** Network or HTTP-level failure. */
export class MplusApiCommunicationError extends MplusApiError {
  /** Low-level error code (e.g. 'ECONNREFUSED', 'ECONNRESET', 'ERR_BAD_RESPONSE'). */
  readonly code?: string;
  /** HTTP status, when a response was received. */
  readonly httpStatus?: number;
  /** Parsed `Retry-After` delay in ms, when returned by the server (e.g. on HTTP 429). */
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    xmlRequest: string,
    xmlResponse: string,
    code?: string,
    httpStatus?: number,
    retryAfterMs?: number,
    context?: MplusApiErrorContext,
  ) {
    super(message, xmlRequest, xmlResponse, context);
    this.name = 'MplusApiCommunicationError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Failed to serialize request to XML. */
export class MplusApiSerializationError extends MplusApiError {
  constructor(message: string, context?: MplusApiErrorContext) {
    super(message, '', '', context);
    this.name = 'MplusApiSerializationError';
  }
}

/** Failed to deserialize XML response. */
export class MplusApiDeserializationError extends MplusApiError {
  constructor(message: string, xmlRequest: string, xmlResponse: string, context?: MplusApiErrorContext) {
    super(message, xmlRequest, xmlResponse, context);
    this.name = 'MplusApiDeserializationError';
  }
}
