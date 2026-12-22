import { strict as assert } from 'node:assert';
import { beforeEach, test } from 'node:test';
import { MplusApiClientError, MplusApiDeserializationError, MplusApiSerializationError } from '../src/errors';
import { MplusKassaClient } from '../src/generated/client';
import type { HttpClient, HttpRequest, HttpResponse } from '../src/transport';

let postedBodies: string[] = [];
let postedRequests: HttpRequest[] = [];
let responseXml: string;
let responseFn: ((req: HttpRequest) => string | HttpResponse) | undefined;

const httpStub: HttpClient = async (req) => {
  postedBodies.push(req.body);
  postedRequests.push(req);
  const res = responseFn ? responseFn(req) : responseXml;
  return typeof res === 'string' ? { status: 200, body: res } : res;
};

beforeEach(() => {
  postedBodies = [];
  postedRequests = [];
  responseFn = undefined;
});

function makeClient() {
  return new MplusKassaClient({
    endpoint: 'https://test.invalid/',
    auth: { ident: 'i', secret: 's' },
    httpClient: httpStub,
  });
}

function envelope(inner: string): string {
  return (
    '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="urn:mplusqapi">' +
    `<SOAP-ENV:Body>${inner}</SOAP-ENV:Body></SOAP-ENV:Envelope>`
  );
}

const createOrderV3Ok = envelope(
  '<ns1:CreateOrderV3Response>' +
    '<ns1:idempotencyResult>IDEMPOTENCY-RESULT-ORIGINAL-RESPONSE</ns1:idempotencyResult>' +
    '<ns1:result>CREATE-ORDER-RESULT-OK</ns1:result>' +
    '</ns1:CreateOrderV3Response>',
);

test('createOrderV3 auto-fills idempotencyKey when absent', async () => {
  responseXml = createOrderV3Ok;
  await makeClient().createOrderV3({ order: { extOrderId: 'ext-1' } });
  assert.equal(postedBodies.length, 1);
  const m = postedBodies[0].match(/<ns1:idempotencyKey>([^<]+)<\/ns1:idempotencyKey>/);
  assert.ok(m, 'idempotencyKey must be auto-generated');
  assert.match(m![1], /^[0-9a-f-]{36}$/, 'auto key is a UUID');
});

test('createOrderV3 preserves a caller-provided idempotencyKey', async () => {
  responseXml = createOrderV3Ok;
  await makeClient().createOrderV3({ idempotencyKey: 'my-key', order: {} });
  assert.ok(postedBodies[0].includes('<ns1:idempotencyKey>my-key</ns1:idempotencyKey>'));
  assert.equal((postedBodies[0].match(/idempotencyKey>/g) ?? []).length, 2, 'exactly one key element');
});

test('absent optional complex response fields stay undefined (no fabricated objects)', async () => {
  responseXml = createOrderV3Ok;
  const resp = await makeClient().createOrderV3({ order: {} });
  assert.equal(resp.result, 'CREATE-ORDER-RESULT-OK');
  assert.equal(resp.order, undefined);
  assert.equal(resp.info, undefined);
});

test('missing required response field throws MplusApiDeserializationError', async () => {
  // result element omitted entirely
  responseXml = envelope(
    '<ns1:CreateOrderV3Response>' +
      '<ns1:idempotencyResult>IDEMPOTENCY-RESULT-ORIGINAL-RESPONSE</ns1:idempotencyResult>' +
      '</ns1:CreateOrderV3Response>',
  );
  await assert.rejects(makeClient().createOrderV3({ order: {} }), (err: unknown) => {
    assert.ok(err instanceof MplusApiDeserializationError);
    assert.match(err.message, /Missing required field 'result'/);
    return true;
  });
});

test('getRelation NOT-FOUND leaves relation undefined', async () => {
  responseXml = envelope(
    '<ns1:GetRelationResponse>' + '<ns1:result>GET-RELATION-RESULT-NOT-FOUND</ns1:result>' + '</ns1:GetRelationResponse>',
  );
  const resp = await makeClient().getRelation(99);
  assert.equal(resp.result, 'GET-RELATION-RESULT-NOT-FOUND');
  assert.equal(resp.relation, undefined);
});

test('rawCall sends custom SOAP body with per-call options and returns raw XML', async () => {
  responseXml = envelope('<ns1:CustomResponse><ns1:ok>true</ns1:ok></ns1:CustomResponse>');
  const raw = await makeClient().rawCall('customOp', '<ns1:foo>bar</ns1:foo>', {
    requestId: 'raw-1',
    context: { employeeNumber: 7 },
  });
  assert.ok(raw.includes('<ns1:ok>true</ns1:ok>'));
  assert.equal(postedRequests[0].headers['SOAPAction'], 'customOp');
  assert.equal(postedRequests[0].headers['X-Request-Id'], 'raw-1');
  assert.equal(postedRequests[0].headers['Mplus-Employee'], '7');
});

test('iterateOrders walks pages via maxSyncMarker + 1 and stops on short page', async () => {
  const pages = [
    envelope(
      '<ns1:GetOrdersResponse><ns1:orderList>' +
        '<ns1:order><ns1:orderId>o1</ns1:orderId><ns1:syncMarker>10</ns1:syncMarker></ns1:order>' +
        '<ns1:order><ns1:orderId>o2</ns1:orderId><ns1:syncMarker>12</ns1:syncMarker></ns1:order>' +
        '</ns1:orderList></ns1:GetOrdersResponse>',
    ),
    envelope(
      '<ns1:GetOrdersResponse><ns1:orderList>' +
        '<ns1:order><ns1:orderId>o3</ns1:orderId><ns1:syncMarker>15</ns1:syncMarker></ns1:order>' +
        '</ns1:orderList></ns1:GetOrdersResponse>',
    ),
  ];
  let idx = 0;
  responseFn = () => pages[idx++];

  const ids: string[] = [];
  for await (const order of makeClient().iterateOrders({ syncMarker: 5, syncMarkerLimit: 2 })) {
    ids.push(order.orderId ?? '');
  }

  assert.deepEqual(ids, ['o1', 'o2', 'o3']);
  assert.equal(postedBodies.length, 2);
  assert.ok(postedBodies[0].includes('<ns1:syncMarker>5</ns1:syncMarker>'));
  assert.ok(postedBodies[1].includes('<ns1:syncMarker>13</ns1:syncMarker>'), 'next page must start at maxSyncMarker + 1');
});

test('iterateOrders throws if syncMarker fails to advance (guards against infinite loop)', async () => {
  responseXml = envelope(
    '<ns1:GetOrdersResponse><ns1:orderList>' +
      '<ns1:order><ns1:orderId>o1</ns1:orderId><ns1:syncMarker>5</ns1:syncMarker></ns1:order>' +
      '<ns1:order><ns1:orderId>o2</ns1:orderId><ns1:syncMarker>5</ns1:syncMarker></ns1:order>' +
      '</ns1:orderList></ns1:GetOrdersResponse>',
  );

  await assert.rejects(async () => {
    for await (const _ of makeClient().iterateOrders({ syncMarker: 6, syncMarkerLimit: 2 })) {
      // consume
    }
  }, /Pagination did not advance/);
});

test('serialization failures throw MplusApiSerializationError with operationName and cause', async () => {
  await assert.rejects(makeClient().createOrderV3({ order: { entryTimestamp: new Date('invalid') } }), (err: unknown) => {
    assert.ok(err instanceof MplusApiSerializationError);
    assert.equal(err.operationName, 'createOrderV3');
    assert.ok(err.cause instanceof RangeError);
    return true;
  });
  assert.equal(postedBodies.length, 0, 'failed serialization must not send HTTP request');
});

test('non-XML HTTP 200 response throws MplusApiDeserializationError with request context', async () => {
  responseXml = '<html><body>Proxy maintenance</body></html>';
  await assert.rejects(makeClient().getApiVersion({ requestId: 'rid-html' }), (err: unknown) => {
    assert.ok(err instanceof MplusApiDeserializationError);
    assert.equal(err.operationName, 'getApiVersion');
    assert.equal(err.requestId, 'rid-html');
    assert.equal(err.xmlResponse, responseXml);
    assert.ok(err.cause instanceof Error);
    return true;
  });
});

test('HTTP 200 SOAP fault surfaces detail, operationName, and requestId', async () => {
  responseXml = envelope(
    '<SOAP-ENV:Fault><faultcode>SOAP-ENV:Client.DENIED</faultcode><faultstring>Denied</faultstring><detail>no rights</detail></SOAP-ENV:Fault>',
  );
  await assert.rejects(makeClient().getApiVersion({ requestId: 'rid-fault' }), (err: unknown) => {
    assert.ok(err instanceof MplusApiClientError);
    assert.equal(err.faultCode, 'Client.DENIED');
    assert.equal(err.detail, 'no rights');
    assert.equal(err.operationName, 'getApiVersion');
    assert.equal(err.requestId, 'rid-fault');
    return true;
  });
});

test('read-only get* operations automatically retry transient HTTP 503', async () => {
  let attempts = 0;
  responseFn = () => {
    if (++attempts === 1) return { status: 503, body: 'Temporarily Unavailable' };
    return envelope('<ns1:GetOrdersResponse><ns1:orderList/></ns1:GetOrdersResponse>');
  };
  const client = new MplusKassaClient({
    endpoint: 'https://test.invalid/',
    auth: { ident: 'i', secret: 's' },
    retryDelay: 1,
    httpClient: httpStub,
  });
  const orders = await client.getOrders({});
  assert.deepEqual(orders, []);
  assert.equal(attempts, 2);
  client.close();
});
