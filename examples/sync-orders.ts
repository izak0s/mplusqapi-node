/**
 * Sync-marker pagination & observability hooks example — run with:
 *   npx ts-node --project scripts/tsconfig.json examples/sync-orders.ts
 */

import { MplusKassaClient } from '../src';

const client = new MplusKassaClient({
  endpoint: process.env.MPLUS_ENDPOINT ?? '',
  auth: {
    ident: process.env.MPLUS_IDENT ?? '',
    secret: process.env.MPLUS_SECRET ?? '',
  },
  onResponse: ({ operationName, durationMs, httpStatus, attempt, error }) => {
    const status = error ? `ERR (${httpStatus ?? 'network'})` : String(httpStatus);
    console.log(`[mplus] ${operationName} attempt=${attempt} status=${status} (${durationMs}ms)`);
  },
  onRetry: ({ operationName, attempt, delayMs, error }) => {
    console.warn(`[mplus] retrying ${operationName} after attempt=${attempt} in ${delayMs}ms: ${error.message}`);
  },
});

async function main() {
  let count = 0;
  let lastSyncMarker = 0;

  for await (const order of client.iterateOrders({ syncMarker: 0, syncMarkerLimit: 1000 })) {
    count++;
    if (order.syncMarker !== undefined && order.syncMarker > lastSyncMarker) {
      lastSyncMarker = order.syncMarker;
    }
  }

  console.log(`Synced ${count} orders (last syncMarker: ${lastSyncMarker})`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => client.close());
