import { strict as assert } from 'node:assert';
import { Agent } from 'node:https';
import { Readable } from 'node:stream';
import { beforeEach, test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { MplusApiClientError, MplusApiCommunicationError, MplusApiServerError } from '../src/errors';
import {
  decompressResponse,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type RequestHookEvent,
  type ResponseHookEvent,
  type RetryHookEvent,
  SoapTransport,
} from '../src/transport';

// SoapTransport takes an injectable HttpClient; stub it so tests never touch a socket.
let postCalls = 0;
let postRequests: HttpRequest[] = [];
let postHeaders: Array<Record<string, string>> = [];
let httpImpl: (req: HttpRequest) => Promise<HttpResponse>;

const httpStub: HttpClient = (req) => {
  postCalls++;
  postRequests.push(req);
  postHeaders.push(req.headers);
  return httpImpl(req);
};

beforeEach(() => {
  postCalls = 0;
  postRequests = [];
  postHeaders = [];
});

function makeTransport(signal?: AbortSignal) {
  return new SoapTransport(
    {
      endpoint: 'https://test.invalid/',
      auth: { ident: 'ident', secret: 'secret' },
      maxRetries: 2,
      retryDelay: 1,
      signal,
    },
    httpStub,
  );
}

function faultEnvelope(faultcode: string, faultstring: string): string {
  return (
    '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">' +
    '<SOAP-ENV:Body><SOAP-ENV:Fault>' +
    `<faultcode>SOAP-ENV:${faultcode}</faultcode>` +
    `<faultstring>${faultstring}</faultstring>` +
    '</SOAP-ENV:Fault></SOAP-ENV:Body></SOAP-ENV:Envelope>'
  );
}

/** A transport-level failure carrying a low-level error code (no response received). */
function codedError(code: string, message = code): NodeJS.ErrnoException {
  const e = new Error(message) as NodeJS.ErrnoException;
  e.code = code;
  return e;
}

test('send returns response body on success', async () => {
  httpImpl = async () => ({ status: 200, body: '<ok/>' });
  const result = await makeTransport().send('getApiVersion', '<xml/>');
  assert.equal(result, '<ok/>');
  assert.equal(postCalls, 1);
});

test('HTTP error with Client.* fault throws MplusApiClientError without retry', async () => {
  httpImpl = async () => ({ status: 500, body: faultEnvelope('Client.ORDER_NOT_FOUND', 'Order not found') });
  await assert.rejects(makeTransport().send('getOrder', '<xml/>'), (err: unknown) => {
    assert.ok(err instanceof MplusApiClientError);
    assert.equal(err.name, 'MplusApiClientError');
    assert.equal(err.faultCode, 'Client.ORDER_NOT_FOUND');
    assert.match(err.message, /getOrder: Order not found/);
    assert.equal(err.xmlRequest, '<xml/>');
    assert.ok(err.xmlResponse.includes('ORDER_NOT_FOUND'));
    return true;
  });
  assert.equal(postCalls, 1, 'client faults must not be retried');
});

test('HTTP error with Server.* fault throws MplusApiServerError without retry', async () => {
  httpImpl = async () => ({ status: 500, body: faultEnvelope('Server.INTERNAL', 'boom') });
  await assert.rejects(
    makeTransport().send('getOrder', '<xml/>'),
    (err: unknown) => err instanceof MplusApiServerError && err.name === 'MplusApiServerError',
  );
  assert.equal(postCalls, 1);
});

test('connection-refused errors are retried (request never reached the server)', async () => {
  httpImpl = async () => {
    throw codedError('ECONNREFUSED', 'connect ECONNREFUSED');
  };
  await assert.rejects(makeTransport().send('getOrders', '<xml/>'), MplusApiCommunicationError);
  assert.equal(postCalls, 3, 'maxRetries=2 means 3 total attempts');
});

test('ambiguous network errors are NOT retried for non-idempotent calls', async () => {
  httpImpl = async () => {
    throw codedError('ECONNRESET', 'socket hang up');
  };
  await assert.rejects(makeTransport().send('createOrder', '<xml/>'), (err: unknown) => {
    assert.ok(err instanceof MplusApiCommunicationError);
    assert.equal(err.code, 'ECONNRESET');
    return true;
  });
  assert.equal(postCalls, 1, 'reset after send could mean the order was created — no retry');
});

test('ambiguous network errors ARE retried for idempotent calls', async () => {
  httpImpl = async () => {
    throw codedError('ECONNRESET', 'socket hang up');
  };
  await assert.rejects(makeTransport().send('createOrderV3', '<xml/>', undefined, true), MplusApiCommunicationError);
  assert.equal(postCalls, 3);
});

test('HTTP error without fault body is not retried for non-idempotent calls', async () => {
  httpImpl = async () => ({ status: 502, body: '<html>Bad Gateway</html>' });
  await assert.rejects(makeTransport().send('createOrder', '<xml/>'), (err: unknown) => {
    assert.ok(err instanceof MplusApiCommunicationError);
    assert.match(err.message, /HTTP 502/);
    assert.equal(err.httpStatus, 502);
    return true;
  });
  assert.equal(postCalls, 1, 'server received the request — retry could duplicate it');
});

test('X-Request-Id is identical across retry attempts', async () => {
  httpImpl = async () => {
    throw codedError('ECONNREFUSED', 'connect ECONNREFUSED');
  };
  await assert.rejects(makeTransport().send('getOrders', '<xml/>'));
  assert.equal(postCalls, 3);
  const ids = postHeaders.map((h) => h['X-Request-Id']);
  assert.ok(ids[0], 'request id auto-generated');
  assert.equal(ids[0], ids[1]);
  assert.equal(ids[1], ids[2]);
});

test('aborted requests are not retried', async () => {
  const controller = new AbortController();
  controller.abort();
  httpImpl = async () => {
    throw codedError('ABORT_ERR', 'Request aborted');
  };
  await assert.rejects(makeTransport(controller.signal).send('getOrders', '<xml/>'), MplusApiCommunicationError);
  assert.equal(postCalls, 1, 'aborted call must not be retried');
});

test('aborting during retry backoff cancels immediately', async () => {
  const controller = new AbortController();
  httpImpl = async () => {
    setTimeout(() => controller.abort(), 10);
    throw codedError('ECONNREFUSED', 'connect ECONNREFUSED');
  };
  const transport = new SoapTransport(
    {
      endpoint: 'https://test.invalid/',
      auth: { ident: 'ident', secret: 'secret' },
      maxRetries: 2,
      retryDelay: 60_000,
      signal: controller.signal,
    },
    httpStub,
  );

  const start = Date.now();
  await assert.rejects(
    transport.send('getOrders', '<xml/>'),
    (err: unknown) => err instanceof MplusApiCommunicationError && err.code === 'ABORT_ERR',
  );
  assert.ok(Date.now() - start < 2000, 'should abort promptly instead of waiting for backoff');
  assert.equal(postCalls, 1);
});

test('recovers when a retry succeeds', async () => {
  let n = 0;
  httpImpl = async () => {
    if (++n < 2) throw codedError('ECONNREFUSED', 'connect ECONNREFUSED');
    return { status: 200, body: '<recovered/>' };
  };
  const result = await makeTransport().send('getOrders', '<xml/>');
  assert.equal(result, '<recovered/>');
  assert.equal(postCalls, 2);
});

test('per-request options override requestId, timeout, context, and signal', async () => {
  httpImpl = async () => ({ status: 200, body: '<ok/>' });
  const transport = new SoapTransport({
    endpoint: 'https://test.invalid/',
    auth: { ident: 'ident', secret: 'secret' },
    context: { employeeNumber: 1, workplace: { branchNumber: 1, workplaceNumber: 1 } },
    timeout: 30,
    httpClient: httpStub,
  });

  const controller = new AbortController();
  await transport.send('getOrders', '<xml/>', {
    requestId: 'custom-req-1',
    timeout: 5,
    signal: controller.signal,
    context: { employeeNumber: 42, workplace: { branchNumber: 2, workplaceNumber: 9 } },
  });

  assert.equal(postHeaders[0]['X-Request-Id'], 'custom-req-1');
  assert.equal(postHeaders[0]['Mplus-Employee'], '42');
  assert.equal(postHeaders[0]['Mplus-Workplace'], '2.9');
  assert.equal(postRequests[0].timeoutMs, 5000);
  assert.equal(postRequests[0].signal, controller.signal);
});

test('HTTP 429 is retried even on non-idempotent calls and honors Retry-After', async () => {
  let n = 0;
  httpImpl = async () => {
    if (++n === 1) return { status: 429, body: 'Too Many Requests', headers: { 'Retry-After': '0' } };
    return { status: 200, body: '<ok/>' };
  };
  const result = await makeTransport().send('createOrder', '<xml/>');
  assert.equal(result, '<ok/>');
  assert.equal(postCalls, 2);
});

test('HTTP 502/503/504 are retried on idempotent calls, but 401 is not', async () => {
  let n = 0;
  httpImpl = async () => {
    if (++n < 3) return { status: 503, body: 'Service Unavailable' };
    return { status: 200, body: '<ok/>' };
  };
  const result = await makeTransport().send('createOrderV3', '<xml/>', undefined, true);
  assert.equal(result, '<ok/>');
  assert.equal(postCalls, 3);

  postCalls = 0;
  httpImpl = async () => ({ status: 401, body: 'Unauthorized' });
  await assert.rejects(makeTransport().send('createOrderV3', '<xml/>', undefined, true), MplusApiCommunicationError);
  assert.equal(postCalls, 1, '4xx auth errors must never be retried even when idempotent');
});

test('deprecated string requestId still works and emits MPLUSQAPI_DEP0002 once', async () => {
  httpImpl = async () => ({ status: 200, body: '<ok/>' });
  const original = process.emitWarning;
  const warnings: unknown[][] = [];
  process.emitWarning = ((...args: unknown[]) => {
    warnings.push(args);
  }) as typeof process.emitWarning;
  try {
    await makeTransport().send('getOrders', '<xml/>', 'legacy-req-1');
    await makeTransport().send('getOrders', '<xml/>', 'legacy-req-2');
    assert.equal(postHeaders[0]['X-Request-Id'], 'legacy-req-1');
    assert.equal(postHeaders[1]['X-Request-Id'], 'legacy-req-2');
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0][1], { type: 'DeprecationWarning', code: 'MPLUSQAPI_DEP0002' });
  } finally {
    process.emitWarning = original;
  }
});

test('hooks report request, retry, and response lifecycle with timing and metadata', async () => {
  const requests: RequestHookEvent[] = [];
  const responses: ResponseHookEvent[] = [];
  const retries: RetryHookEvent[] = [];

  let n = 0;
  httpImpl = async () => {
    if (++n === 1) return { status: 503, body: 'Service Unavailable' };
    return { status: 200, body: '<ok/>' };
  };

  const transport = new SoapTransport({
    endpoint: 'https://test.invalid/',
    auth: { ident: 'i', secret: 's' },
    maxRetries: 2,
    retryDelay: 1,
    httpClient: httpStub,
    onRequest: (e) => requests.push(e),
    onResponse: (e) => responses.push(e),
    onRetry: (e) => retries.push(e),
  });

  await transport.send('getOrders', '<xml/>', { requestId: 'req-hook-1' }, true);

  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((r) => [r.operationName, r.requestId, r.attempt]),
    [
      ['getOrders', 'req-hook-1', 0],
      ['getOrders', 'req-hook-1', 1],
    ],
  );
  assert.equal(retries.length, 1);
  assert.equal(retries[0].attempt, 0);
  assert.equal(retries[0].error.httpStatus, 503);
  assert.equal(responses.length, 2);
  assert.equal(responses[0].httpStatus, 503);
  assert.ok(responses[0].error instanceof MplusApiCommunicationError);
  assert.equal(responses[1].httpStatus, 200);
  assert.equal(responses[1].error, undefined);
  assert.ok(responses[1].durationMs >= 0);
});

test('per-request idempotent option overrides default retry behavior', async () => {
  httpImpl = async () => ({ status: 503, body: 'Service Unavailable' });
  await assert.rejects(makeTransport().send('createOrder', '<xml/>', { idempotent: true }, false), MplusApiCommunicationError);
  assert.equal(postCalls, 3, 'idempotent: true enables gateway retries');

  postCalls = 0;
  await assert.rejects(makeTransport().send('getOrders', '<xml/>', { idempotent: false }, true), MplusApiCommunicationError);
  assert.equal(postCalls, 1, 'idempotent: false disables gateway retries');
});

test('errors carry operationName, requestId, detail, and cause; User-Agent includes version', async () => {
  const faultBody =
    '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">' +
    '<SOAP-ENV:Body><SOAP-ENV:Fault>' +
    '<faultcode>SOAP-ENV:Client.INVALID</faultcode><faultstring>Invalid</faultstring><detail>bad field</detail>' +
    '</SOAP-ENV:Fault></SOAP-ENV:Body></SOAP-ENV:Envelope>';
  httpImpl = async () => ({ status: 500, body: faultBody });

  await assert.rejects(makeTransport().send('getOrder', '<xml/>'), (err: unknown) => {
    assert.ok(err instanceof MplusApiClientError);
    assert.equal(err.operationName, 'getOrder');
    assert.equal(err.detail, 'bad field');
    assert.match(err.requestId ?? '', /^[0-9a-f-]{36}$/);
    return true;
  });
  assert.match(postHeaders[0]['User-Agent'], /^mplusqapi-node\/.+/);

  const rootCause = codedError('ECONNRESET', 'reset');
  httpImpl = async () => {
    throw rootCause;
  };
  await assert.rejects(makeTransport().send('createOrder', '<xml/>', { requestId: 'rid-err' }), (err: unknown) => {
    assert.ok(err instanceof MplusApiCommunicationError);
    assert.equal(err.operationName, 'createOrder');
    assert.equal(err.requestId, 'rid-err');
    assert.equal(err.cause, rootCause);
    return true;
  });
});

test('decompressResponse handles gzip, deflate, br, and identity payloads', async () => {
  const readAll = async (stream: Readable) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  };

  const xml = '<SOAP-ENV:Envelope><SOAP-ENV:Body><ok/></SOAP-ENV:Body></SOAP-ENV:Envelope>';
  assert.equal(await readAll(decompressResponse(Readable.from([gzipSync(xml)]), 'gzip')), xml);
  assert.equal(await readAll(decompressResponse(Readable.from([deflateSync(xml)]), 'deflate')), xml);
  assert.equal(await readAll(decompressResponse(Readable.from([brotliCompressSync(xml)]), 'br')), xml);
  assert.equal(await readAll(decompressResponse(Readable.from([Buffer.from(xml)]), undefined)), xml);
});

test('close() does not destroy a caller-provided httpsAgent', () => {
  const customAgent = new Agent({ keepAlive: true });
  let destroyed = false;
  const origDestroy = customAgent.destroy.bind(customAgent);
  customAgent.destroy = () => {
    destroyed = true;
    origDestroy();
  };
  const transport = new SoapTransport({
    endpoint: 'https://test.invalid/',
    auth: { ident: 'i', secret: 's' },
    httpsAgent: customAgent,
  });
  transport.close();
  assert.equal(destroyed, false);
  origDestroy();
});
