/**
 * WSDL → TypeScript generator.
 * Reads a WSDL URL or local WSDL file and writes src/generated/{types,serializer,deserializer,client}.ts
 *
 * Run:
 *   npm run generate                 # default: committed spec/mplusqapi.wsdl
 *   npm run generate:remote          # latest public WSDL from MplusKASSA's GitHub release
 *   npm run generate -- <path|url>   # explicit local file or URL
 *   MPLUS_WSDL_URL=<url> npm run generate
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { emitClient } from './codegen/emit-client';
import { emitDeserializer } from './codegen/emit-deserializer';
import { emitSerializer } from './codegen/emit-serializer';
import { emitTypes } from './codegen/emit-types';
import { buildListWrapperMap, buildPrimitiveWrapperMap, normalizeResponseOptionality } from './codegen/ir';
import { isUrl, loadWsdl, parseWsdl } from './codegen/parse-wsdl';

export { buildListWrapperMap, buildPrimitiveWrapperMap, parseWsdl };

/** Canonical, always-latest WSDL URL. */
export const PUBLIC_WSDL_URL = 'https://github.com/MplusKASSA/mplusqapi-php/releases/latest/download/mplusqapi.wsdl';
const DEFAULT_WSDL_PATH = 'spec/mplusqapi.wsdl';

export interface GenerateResult {
  types: string;
  serializer: string;
  deserializer: string;
  client: string;
  skippedOperations: string[];
  counts: { enums: number; complexTypes: number; operations: number };
}

/** Full pipeline: WSDL XML string → the four generated source files. */
export function generateAll(xml: string): GenerateResult {
  const { enums, complexTypes, operations, skippedOperations } = parseWsdl(xml);

  const enumNames = new Set(enums.map((e) => e.name));
  const listWrapperMap = buildListWrapperMap(complexTypes);
  const primitiveWrapperMap = buildPrimitiveWrapperMap(complexTypes);

  // Top-level response types: complex fields become optional so absent data
  // (e.g. `relation` on NOT-FOUND) deserializes to undefined instead of a
  // fabricated empty object. Remaining required scalars/enums/dates throw on omission.
  const responseTypeNames = normalizeResponseOptionality(complexTypes, operations, enumNames, listWrapperMap);

  return {
    types: emitTypes(enums, complexTypes, listWrapperMap, primitiveWrapperMap),
    serializer: emitSerializer(complexTypes, operations, enumNames, listWrapperMap, primitiveWrapperMap),
    deserializer: emitDeserializer(complexTypes, enumNames, listWrapperMap, primitiveWrapperMap, responseTypeNames),
    client: emitClient(operations, enumNames, listWrapperMap, primitiveWrapperMap, complexTypes),
    skippedOperations,
    counts: { enums: enums.length, complexTypes: complexTypes.length, operations: operations.length },
  };
}

async function main(): Promise<void> {
  const projectRoot = path.resolve(__dirname, '..');
  const rawArg = process.argv[2];
  const wsdlSourceArg =
    rawArg === '--remote'
      ? PUBLIC_WSDL_URL
      : (rawArg ??
        process.env.MPLUS_WSDL_URL ??
        (fs.existsSync(path.join(projectRoot, DEFAULT_WSDL_PATH)) ? DEFAULT_WSDL_PATH : PUBLIC_WSDL_URL));
  const wsdlSource = isUrl(wsdlSourceArg) ? wsdlSourceArg : path.resolve(projectRoot, wsdlSourceArg);
  const outDir = path.join(projectRoot, 'src', 'generated');

  console.log(`Loading WSDL from ${wsdlSource}...`);
  const xml = await loadWsdl(wsdlSource);

  console.log('Parsing and generating...');
  const result = generateAll(xml);

  console.log(`  ${result.counts.enums} enum types`);
  console.log(`  ${result.counts.complexTypes} complex types`);
  console.log(`  ${result.counts.operations} operations`);
  if (result.skippedOperations.length > 0) {
    console.warn(`  WARNING: skipped ${result.skippedOperations.length} operation(s) with unresolvable output elements:`);
    for (const name of result.skippedOperations) console.warn(`    - ${name}`);
  }

  fs.writeFileSync(path.join(outDir, 'types.ts'), result.types);
  fs.writeFileSync(path.join(outDir, 'serializer.ts'), result.serializer);
  fs.writeFileSync(path.join(outDir, 'deserializer.ts'), result.deserializer);
  fs.writeFileSync(path.join(outDir, 'client.ts'), result.client);

  // Machine-readable run summary for the WSDL-sync workflow (counts + any
  // operations the generator could not resolve), so the PR can flag them.
  const summaryPath = process.env.WSDL_SYNC_SUMMARY;
  if (summaryPath) {
    fs.writeFileSync(
      summaryPath,
      JSON.stringify({ counts: result.counts, skippedOperations: result.skippedOperations }, null, 2),
    );
  }

  console.log('Done.');
}

if (require.main === module)
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
