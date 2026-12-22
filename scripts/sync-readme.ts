/**
 * Rewrites the generated-code counts quoted in README.md and regenerates
 * API.md (the full method index) so they never drift from src/generated/.
 * Everything is derived directly from the generated sources (the source of
 * truth), so this is safe to run after every regeneration.
 *
 *   npm run sync:readme
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const projectRoot = path.resolve(__dirname, '..');
const generatedDir = path.join(projectRoot, 'src', 'generated');
const readmePath = path.join(projectRoot, 'README.md');

function countMatches(file: string, re: RegExp): number {
  const text = fs.readFileSync(path.join(generatedDir, file), 'utf8');
  return (text.match(re) ?? []).length;
}

const methods = countMatches('client.ts', /^ {2}async (?!rawCall\b)/gm);
const enums = countMatches('types.ts', /^export type \w+ =/gm);
const interfaces = countMatches('types.ts', /^export interface /gm);

let readme = fs.readFileSync(readmePath, 'utf8');
const before = readme;

readme = readme
  .replace(/\d+ typed async methods/g, `${methods} typed async methods`)
  .replace(/\d[\d,]* enum types and [\d,]+\+? interfaces/g, `${enums} enum types and ${interfaces} interfaces`)
  .replace(/all \d+ methods/g, `all ${methods} methods`);

if (readme === before) {
  console.log(`README counts already current (${methods} methods, ${enums} enums, ${interfaces} interfaces).`);
} else {
  fs.writeFileSync(readmePath, readme);
  console.log(`README counts updated: ${methods} methods, ${enums} enums, ${interfaces} interfaces.`);
}

// --- API.md: full method index ---

const clientSource = fs.readFileSync(path.join(generatedDir, 'client.ts'), 'utf8');
const signatures = [...clientSource.matchAll(/^ {2}async ((?!rawCall\b)\w+)\((.*)\): (Promise<.*>) \{$/gm)]
  .map(([, name, params, ret]) => ({ name, params: params.replace(/\bT\./g, ''), ret: ret.replace(/\bT\./g, '') }))
  .sort((a, b) => a.name.localeCompare(b.name));
const iterators = [...clientSource.matchAll(/^ {2}(iterate\w+)\((.*)\): (AsyncGenerator<.*>) \{$/gm)]
  .map(([, name, params, ret]) => ({ name, params: params.replace(/\bT\./g, ''), ret: ret.replace(/\bT\./g, '') }))
  .sort((a, b) => a.name.localeCompare(b.name));

const formatRow = (name: string, params: string, ret: string) => {
  const cell = (s: string) => `\`${s}\``.replace(/\|/g, '\\|');
  const paramList = params
    .replace(/, options\?: string \| MplusRequestOptions$/, '')
    .replace(/^options\?: string \| MplusRequestOptions$/, '');
  return `| ${cell(`${name}(${paramList})`)} | ${cell(ret)} |`;
};

const apiMd = `# MplusKASSA API — method index

All ${signatures.length} SOAP operations of the MplusKASSA API (\`urn:mplusqapi\`), as exposed by
[\`@izak0s/mplusqapi-node\`](https://www.npmjs.com/package/@izak0s/mplusqapi-node) as typed async
methods on \`MplusKassaClient\`. See the [README](README.md) for installation and usage.

Every method also accepts an optional trailing \`options?: string | MplusRequestOptions\` (a \`requestId\` string, or \`{ requestId, signal, timeout, context, idempotent }\`).
\`Input<T>\` relaxes a response type for use as request input (e.g. \`Date\` fields, plain arrays).

> Auto-generated from \`src/generated/client.ts\` by \`npm run sync:readme\` — do not edit manually.

| Method | Returns |
| --- | --- |
${signatures.map(({ name, params, ret }) => formatRow(name, params, ret.replace(/^Promise<(.*)>$/, '$1'))).join('\n')}

## Sync-marker iterators (${iterators.length})

Async generators that auto-paginate \`syncMarker\` / \`syncMarkerLimit\` endpoints via \`for await\`:

| Method | Returns |
| --- | --- |
${iterators.map(({ name, params, ret }) => formatRow(name, params, ret)).join('\n')}
`;

const apiMdPath = path.join(projectRoot, 'API.md');
const apiBefore = fs.existsSync(apiMdPath) ? fs.readFileSync(apiMdPath, 'utf8') : '';
if (apiMd === apiBefore) {
  console.log(`API.md already current (${signatures.length} methods).`);
} else {
  fs.writeFileSync(apiMdPath, apiMd);
  console.log(`API.md regenerated (${signatures.length} methods).`);
}
