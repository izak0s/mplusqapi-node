import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { type HttpClient, type HttpRequest, resolveConnection, SoapTransport, type TransportOptions } from '../src/transport';

const basic = (ident: string, secret: string) => `Basic ${Buffer.from(`${ident}:${secret}`).toString('base64')}`;

test('default auth uses Authorization header with no credentials in the URL', () => {
  const { url, headers } = resolveConnection({
    endpoint: 'https://api.mpluskassa.nl:12345/',
    auth: { ident: 'my-ident', secret: 's3cr3t' },
  });
  assert.equal(url, 'https://api.mpluskassa.nl:12345/');
  assert.equal(headers['Authorization'], basic('my-ident', 's3cr3t'));
});

test('header auth: non-ASCII credentials are UTF-8 encoded (btoa would throw)', () => {
  const { headers } = resolveConnection({
    endpoint: 'https://api.mpluskassa.nl/',
    auth: { type: 'header', ident: 'ïdent', secret: 'sécret€' },
  });
  assert.equal(headers['Authorization'], `Basic ${Buffer.from('ïdent:sécret€', 'utf8').toString('base64')}`);
});

test('query auth: credentials as query params, no Authorization header', () => {
  const { url, headers } = resolveConnection({
    endpoint: 'https://api.mpluskassa.nl:12345',
    auth: { type: 'query', ident: 'a b', secret: 'x&y' },
  });
  assert.equal(url, 'https://api.mpluskassa.nl:12345/?ident=a+b&secret=x%26y');
  assert.equal(headers['Authorization'], undefined);
});

test('endpoint path is preserved for both auth types', () => {
  const endpoint = 'https://api.mpluskassa.nl/mplus/v2/';
  const header = resolveConnection({ endpoint, auth: { ident: 'i', secret: 's' } });
  const query = resolveConnection({ endpoint, auth: { type: 'query', ident: 'i', secret: 's' } });
  assert.equal(header.url, 'https://api.mpluskassa.nl/mplus/v2/');
  assert.equal(query.url, 'https://api.mpluskassa.nl/mplus/v2/?ident=i&secret=s');
});

test('query auth keeps existing endpoint params and drops the fragment', () => {
  const { url } = resolveConnection({
    endpoint: 'https://api.mpluskassa.nl/api?tenant=7#frag',
    auth: { type: 'query', ident: 'i', secret: 's' },
  });
  assert.equal(url, 'https://api.mpluskassa.nl/api?tenant=7&ident=i&secret=s');
});

test('endpoint accepts a URL instance without mutating it', () => {
  const endpoint = new URL('https://api.mpluskassa.nl/');
  const { url } = resolveConnection({ endpoint, auth: { type: 'query', ident: 'i', secret: 's' } });
  assert.equal(url, 'https://api.mpluskassa.nl/?ident=i&secret=s');
  assert.equal(endpoint.toString(), 'https://api.mpluskassa.nl/');
});

test('context sets Mplus-Employee and Mplus-Workplace headers', () => {
  const { headers } = resolveConnection({
    endpoint: 'https://api.mpluskassa.nl/',
    auth: { ident: 'i', secret: 's' },
    context: { employeeNumber: 0, workplace: { branchNumber: 2, workplaceNumber: 7 } },
  });
  assert.equal(headers['Mplus-Employee'], '0');
  assert.equal(headers['Mplus-Workplace'], '2.7');
});

test('rejects non-https, unparsable, credential-bearing endpoints and unknown auth types', () => {
  const auth = { ident: 'i', secret: 's' };
  assert.throws(() => resolveConnection({ endpoint: 'http://api.mpluskassa.nl/', auth }), /must use https:/);
  assert.throws(() => resolveConnection({ endpoint: 'not a url', auth }), TypeError);
  assert.throws(() => resolveConnection({ endpoint: 'https://u:p@api.mpluskassa.nl/', auth }), /must not contain credentials/);
  const unknownType = {
    endpoint: 'https://api.mpluskassa.nl/',
    auth: { type: 'oauth', ident: 'i', secret: 's' },
  } as unknown as TransportOptions;
  assert.throws(() => resolveConnection(unknownType), /Unknown auth type: oauth/);
});

test('deprecated host/port/ident/secret: same URL as before, warns once', () => {
  const original = process.emitWarning;
  const warnings: unknown[][] = [];
  process.emitWarning = ((...args: unknown[]) => {
    warnings.push(args);
  }) as typeof process.emitWarning;
  try {
    const legacy = { host: 'api.mpluskassa.nl', port: 12345, ident: 'a b', secret: 'x&y' };
    const first = resolveConnection(legacy);
    resolveConnection(legacy);
    assert.equal(first.url, 'https://api.mpluskassa.nl:12345/?ident=a+b&secret=x%26y');
    assert.deepEqual(first.headers, {});
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0][1], { type: 'DeprecationWarning', code: 'MPLUSQAPI_DEP0001' });
  } finally {
    process.emitWarning = original;
  }
});

test('SoapTransport sends the resolved URL, auth, and context headers with every request', async () => {
  const requests: HttpRequest[] = [];
  const http: HttpClient = async (req) => {
    requests.push(req);
    return { status: 200, body: '<ok/>' };
  };
  const transport = new SoapTransport(
    {
      endpoint: 'https://api.mpluskassa.nl/mplus/',
      auth: { ident: 'i', secret: 's' },
      context: { employeeNumber: 5, workplace: { branchNumber: 1, workplaceNumber: 3 } },
    },
    http,
  );
  await transport.send('getApiVersion', '<xml/>');
  assert.equal(requests[0].url, 'https://api.mpluskassa.nl/mplus/');
  assert.equal(requests[0].headers['Authorization'], basic('i', 's'));
  assert.equal(requests[0].headers['Mplus-Employee'], '5');
  assert.equal(requests[0].headers['Mplus-Workplace'], '1.3');
  assert.equal(requests[0].headers['SOAPAction'], 'getApiVersion');
});

test('invalid options throw before the process-wide time zone is changed', async () => {
  const { getTimeZone } = await import('../src/datetime');
  const before = getTimeZone();
  assert.throws(
    () =>
      new SoapTransport({
        endpoint: 'http://api.mpluskassa.nl/',
        auth: { ident: 'i', secret: 's' },
        timezone: 'America/New_York',
      }),
  );
  assert.equal(getTimeZone(), before);
});

// Compile-time checks (enforced by `npm run test:types`, never executed).
export function typeChecks(): void {
  // @ts-expect-error new and deprecated shapes cannot be mixed
  resolveConnection({ endpoint: 'https://x/', auth: { ident: 'i', secret: 's' }, host: 'x' });
  // @ts-expect-error endpoint requires auth
  resolveConnection({ endpoint: 'https://x/' });
  // @ts-expect-error auth requires endpoint
  resolveConnection({ host: 'x', port: 1, ident: 'i', secret: 's', auth: { type: 'query', ident: 'i', secret: 's' } });
  // @ts-expect-error unknown auth type
  resolveConnection({ endpoint: 'https://x/', auth: { type: 'oauth', ident: 'i', secret: 's' } });
  // @ts-expect-error no connection options at all
  resolveConnection({ timeout: 5 });
}
