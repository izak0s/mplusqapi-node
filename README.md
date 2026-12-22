# mplusqapi-node

[![CI](https://github.com/izak0s/mplusqapi-node/actions/workflows/ci.yml/badge.svg)](https://github.com/izak0s/mplusqapi-node/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40izak0s%2Fmplusqapi-node)](https://www.npmjs.com/package/@izak0s/mplusqapi-node)
[![docs](https://img.shields.io/badge/docs-API%20reference-blue)](https://izak0s.github.io/mplusqapi-node/)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A fully-typed TypeScript client for the [MplusKASSA](https://www.mpluskassa.nl) SOAP API (`urn:mplusqapi`), auto-generated from the official WSDL.

> **Community package** — This is not an official MplusKASSA package. It is independently developed and maintained by the community. Use at your own risk. For the official PHP client, see [MplusKASSA/mplusqapi-php](https://github.com/MplusKASSA/mplusqapi-php).

---

📖 **[Full API reference](https://izak0s.github.io/mplusqapi-node/)** — every operation, enum, and interface, generated from the source.

## Features

- **394 typed async methods** covering the full MplusKASSA API surface — see the [API reference](https://izak0s.github.io/mplusqapi-node/) or [API.md](API.md)
- **Sync-marker auto-pagination** — `iterateOrders()`, `iterateRelations()`, `iterateReceipts()`, etc. walk `syncMarker` / `syncMarkerLimit` pages automatically via `for await`
- **Auto-generated** from the official WSDL URL — regenerate anytime the WSDL changes
- **Fully typed** — 304 enum types and 1425 interfaces, all derived from the WSDL
- **List flattening** — `*List` wrapper types (e.g. `OrderList`) are transparently unwrapped to plain arrays (`Order[]`)
- **Decimal-safe** — `xsd:decimal` fields typed as `string` to avoid floating-point precision loss
- **Date handling** — `SoapMplusDateTime` structs and ISO date fields both map to `Date`
- **Rich error types** — errors carry the raw `xmlRequest` / `xmlResponse` (where available) for easy debugging
- **Dual module** — ships both ESM and CommonJS builds with type declarations for each

---

## Installation

```bash
npm install @izak0s/mplusqapi-node
```

**Runtime dependencies:**
- [`fast-xml-parser`](https://github.com/NaturalIntelligence/fast-xml-parser) — XML parsing

HTTP uses the built-in `node:https` module — no HTTP client dependency.

---

## Quick Start

```typescript
import {
  MplusKassaClient,
  MplusApiClientError,
  MplusApiServerError,
  MplusApiCommunicationError,
} from '@izak0s/mplusqapi-node';

const client = new MplusKassaClient({
  endpoint: process.env.MPLUS_ENDPOINT!, // e.g. 'https://api.mpluskassa.nl:12345/'
  auth: {
    ident: process.env.MPLUS_IDENT!,
    secret: process.env.MPLUS_SECRET!,
  },
});

async function main() {
  // Fetch API version
  const version = await client.getApiVersion();
  console.log(`API: ${version.majorNumber}.${version.minorNumber}.${version.revisionNumber}`);

  // Fetch orders (returns Order[] directly — list wrappers are unwrapped)
  const orders = await client.getOrders({ syncMarker: 0, syncMarkerLimit: 10 });
  for (const order of orders) {
    console.log(order.orderId, order.financialDate);
  }

  // Fetch a single relation — `relation` is undefined when result is NOT-FOUND
  const { result, relation } = await client.getRelation(42);
  if (result === 'GET-RELATION-RESULT-OK') {
    console.log(relation?.name, relation?.email);
  }
}

main().catch(console.error);
```

---

## Connection & Authentication

Provide your full HTTPS API `endpoint` (a string or `URL`, preserving any path prefix) along with an `auth` object:

- **`{ ident, secret }`** (or **`type: 'header'`**) *(default)* — sends an HTTP Basic `Authorization` header (`Authorization: Basic base64(ident:secret)`), keeping credentials out of URLs and access logs. Supported in MplusKASSA API **v43.1.1 and higher**.
- **`{ type: 'query', ident, secret }`** — appends `?ident=X&secret=Y` as URL query parameters. Works with all API versions.

```typescript
const client = new MplusKassaClient({
  endpoint: process.env.MPLUS_ENDPOINT!, // https://<host>:<port>/<optional-path>
  auth: {
    ident: process.env.MPLUS_IDENT!,
    secret: process.env.MPLUS_SECRET!,
    // type: 'query', // uncomment for API versions below 43.1.1
  },
});
```

> **Backwards compatibility:** Passing `{ host, port, ident, secret }` directly continues to work (using query-parameter authentication) and emits a one-time `MPLUSQAPI_DEP0001` `DeprecationWarning`. Migrate to `{ endpoint, auth }` when convenient

### Transport options

| Option | Default | Description |
|---|---|---|
| `context` | — | Optional `{ employeeNumber?, workplace?: { branchNumber, workplaceNumber } }` sent as `Mplus-Employee` / `Mplus-Workplace` headers (not supported by all calls) |
| `timeout` | `30` | Request timeout in seconds |
| `maxRetries` | `3` | Retry attempts on retryable transport errors (see below; SOAP faults are never retried) |
| `retryDelay` | `500` | Base retry delay in ms, doubled per attempt (exponential backoff with jitter) |
| `timezone` | `'Europe/Amsterdam'` | IANA zone used to interpret/emit the API's wall-clock date structs (see [Dates](#dates)) |
| `signal` | — | `AbortSignal` to cancel all in-flight requests from this client (e.g. on shutdown) |
| `httpsAgent` | keep-alive `https.Agent` | Optional custom Node.js `https.Agent` for connection pooling, proxies, or custom TLS certificates |
| `httpClient` | `node:https` | Optional custom `HttpClient` transport (useful for mocking in tests or custom proxies) |
| `onRequest` / `onResponse` / `onRetry` | — | Optional lifecycle hooks for structured logging and metrics (`operationName`, `requestId`, `attempt`, `durationMs`, `httpStatus`) |

Call `client.close()` when shutting down short-lived scripts to close idle keep-alive sockets owned by the client. The built-in `node:https` transport automatically requests and decompresses `gzip`, `deflate`, and `br` responses.

#### Execution context

Pass `context` to attribute API actions to a specific employee and/or workplace via the `Mplus-Employee` and `Mplus-Workplace` headers (not supported by all API calls):

```typescript
const client = new MplusKassaClient({
  endpoint: process.env.MPLUS_ENDPOINT!,
  auth: {
    ident: process.env.MPLUS_IDENT!,
    secret: process.env.MPLUS_SECRET!,
  },
  context: {
    employeeNumber: 5,
    workplace: { branchNumber: 1, workplaceNumber: 3 },
  },
});
```

### Retries and idempotency

Retrying a mutation after an ambiguous network failure (e.g. a connection reset after the request was sent) could execute it twice — duplicate orders, double payments. The client guards against this:

- **Rate limits (`HTTP 429`)**: retried for any call, honoring the server's `Retry-After` header (seconds or HTTP-date) when present.
- **Idempotent operations** (read-only `get*` calls and mutations carrying an `idempotencyKey`, e.g. `createOrderV3`, `payOrderV2`): transport errors and gateway errors (`502`/`503`/`504`) are retried automatically. For keyed mutations, `idempotencyKey` is auto-generated (UUID) when omitted — provide your own key to make retries safe across process restarts.
- **Other mutating operations**: only errors where the request provably never reached the server are retried (`ECONNREFUSED`, `ENOTFOUND`, DNS failures, unreachable host/network). Timeouts, connection resets, and HTTP 5xx responses are **not** retried unless you opt in per call via `{ idempotent: true }`.

All attempts of one call share the same `X-Request-Id` header.

### Response guarantees

- List fields are always present on responses (`[]` when the server omits them).
- Complex response fields (e.g. `GetRelationResponse.relation`) are `undefined` when the server omits them — check the accompanying `result` field.
- A required scalar field missing from a response throws `MplusApiDeserializationError` instead of silently producing `''`/`NaN`/`false`.

---

## Error Handling

All errors extend `MplusApiError` and carry the raw XML (`xmlRequest`, `xmlResponse`) plus structured metadata (`operationName`, `requestId`, `cause`, and `detail` on SOAP faults) for debugging:

```typescript
import {
  MplusApiClientError,      // SOAP fault with Client.* faultcode
  MplusApiServerError,      // SOAP fault with Server.* faultcode
  MplusApiCommunicationError, // network / HTTP error
  MplusApiSerializationError, // failed to build request XML
  MplusApiDeserializationError, // failed to parse response XML
} from '@izak0s/mplusqapi-node';

try {
  await client.getOrder('invalid-id');
} catch (err) {
  if (err instanceof MplusApiClientError) {
    console.error(`Client fault [${err.faultCode}]: ${err.message}`);
    console.error('Request XML:', err.xmlRequest);
    console.error('Response XML:', err.xmlResponse);
  } else if (err instanceof MplusApiServerError) {
    console.error(`Server fault [${err.faultCode}]: ${err.message}`);
  } else if (err instanceof MplusApiCommunicationError) {
    console.error(`Network error: ${err.message}`);
  }
}
```

---

## Type System

### Enums

Enum fields are typed as TypeScript string unions:

```typescript
import type { OrderType, ArticleType } from '@izak0s/mplusqapi-node';

const type: OrderType = 'ORDER-TYPE-SALES-ORDER';
```

### Money and decimal fields

The WSDL uses two conventions for money/quantity values, and the generated types mirror them faithfully:

- **`xsd:decimal` → `string`** — fractional values like `"12.50"`. Kept as strings end-to-end to preserve precision (the XML parser is configured to never coerce them to floats).
- **`xsd:long` → `number`** — scaled integers, typically cents (look for sibling fields like `minimumAmountDecimalPlaces`). Safe as JS numbers.

```typescript
// xsd:decimal — string, e.g. SalesLineContractLine
const price: string = contractLine.priceIncl; // "12.50", not 12.5

// xsd:long — integer cents, e.g. Payment
const payment = { method: 'CASH', amount: 1000 }; // €10.00
```

The same field name (e.g. `priceIncl`) can be a `string` on one type and a `number` on another — trust the TypeScript type, it reflects what the API sends.

### Dates

The API has two date structs, handled differently:

**`SoapMplusDateTime`** (full timestamp) — carries its own UTC offset (`timezone`, in minutes). Deserialized to an exact `Date` using that offset, independent of host or config:

```typescript
// struct { year:2026, mon:6, day:12, hour:13, min:45, sec:30, timezone:120 }
// -> 2026-06-12T11:45:30.000Z   (exact instant; +120 min == +02:00)
```

If a `SoapMplusDateTime` ever omits its offset, the client's configured `timezone` (default `Europe/Amsterdam`) is used as a fallback to interpret the wall-clock. The configured zone is also used when **serializing** outbound timestamps (to fill `timezone`/`isdst`).

**`SoapMplusDate`** (calendar date, e.g. `financialDate`) — has only day/mon/year, no time and no offset. Deserialized to **UTC midnight**, so it reads as the intended calendar date with no off-by-one:

```typescript
// struct { year:2018, mon:6, day:18 }  ->  2018-06-18T00:00:00.000Z
order.financialDate?.toISOString().slice(0, 10);   // '2018-06-18'
order.financialDate?.getUTCDate();                 // 18
```

> Read date-only fields with the **UTC** accessors (`getUTCFullYear/Month/Date`) or `.toISOString().slice(0, 10)` — not `getDate()`/`toLocaleDateString()`, which shift by your host's zone. When **sending** a date-only field, build a UTC-midnight `Date`: `new Date('2018-06-18')` or `new Date(Date.UTC(y, m - 1, d))`.

> **Note:** the configured `timezone` is process-wide — constructing multiple clients with different `timezone` values in one process is not supported. `setTimeZone(tz)` / `getTimeZone()` are also exported for direct control.

### List fields

`*List` wrapper types are flattened to plain arrays in both requests and responses:

```typescript
// Response: getOrders returns Order[] directly, not { orderList: ... }
const orders = await client.getOrders({});
const first: Order = orders[0];

// Request: pass an array directly
await client.payTableOrder({
  terminal: { branchNumber: 1, terminalNumber: 40 },
  paymentList: [{ method: 'CASH', amount: 1000 }], // amount in cents
});
```

### Request input types

Request parameters use `Input<T>` — a deep-partial variant of the response types. All fields are optional when building requests; fields the WSDL marks required describe what *responses* are guaranteed to contain (e.g. `Order.orderId` is assigned by the server on create). Omitted fields are simply not serialized. The server validates true requirements at runtime and responds with a SOAP fault.

```typescript
// Order without orderId — server assigns it
await client.createOrderV3({
  order: { lineList: [{ articleNumber: 123, data: { quantity: 1 } }] },
});
```

---

## Sync-marker pagination

Every `get*` operation that supports `syncMarker` / `syncMarkerLimit` has a matching `iterate*` async generator (`iterateOrders`, `iterateRelations`, `iterateReceipts`, `iterateProducts`, `iterateInvoices`, etc.). It handles paging automatically (`syncMarker` defaults to `0`; `syncMarkerLimit` is the records-per-page limit and defaults to `1000`, max `10_000`), advancing via `maxSyncMarker + 1`, stopping on a short/empty page, and throwing if the marker fails to advance:

```typescript
// Full sync from the start (uses default syncMarker = 0, syncMarkerLimit = 1000)
for await (const order of client.iterateOrders()) {
  console.log(order.orderId, order.syncMarker);
}

// Incremental sync from your last saved marker (optionally override syncMarkerLimit)
for await (const order of client.iterateOrders({ syncMarker: lastMarker + 1 })) {
  await processOrder(order);
}
```

---

## Per-request options & escape hatch

Every method accepts an optional trailing `MplusRequestOptions` object:

```typescript
// Per-request overrides (great when sharing one client across POS employees)
await client.createOrderV3(
  { order: { /* ... */ } },
  {
    requestId: 'req-abc-123',
    timeout: 10,
    signal: controller.signal,
    context: { employeeNumber: 12, workplace: { branchNumber: 1, workplaceNumber: 4 } },
  },
);
```

> **Backwards compatibility:** Passing a bare `requestId` string as the last argument (`client.getRelations({ syncMarker: 0 }, 'req-abc-123')`) still works and emits a one-time `MPLUSQAPI_DEP0002` `DeprecationWarning` (scheduled for removal in v2.0.0).

For raw SOAP XML access (e.g. undocumented operations or debugging), use `client.rawCall()`:

```typescript
const rawXml = await client.rawCall('getApiVersion', '<ns1:getApiVersion/>');
```

---

## Contributing & security

Building from source, regenerating from the WSDL, the source layout, and the PR workflow are all in [CONTRIBUTING.md](CONTRIBUTING.md).

Vulnerabilities: report privately via [SECURITY.md](SECURITY.md), not public issues.

---

## License

[MIT](LICENSE)
