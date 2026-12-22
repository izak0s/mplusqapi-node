/**
 * Compares two MplusKASSA WSDL files directly via parseWsdl()'s IR.
 *
 * Usage:
 *   ts-node --project scripts/tsconfig.json scripts/diff-wsdl.ts <old.wsdl> <new.wsdl> [--verdict] [--max-chars=N]
 *
 * Modes:
 *   default    Prints a concise Markdown changelog (Breaking / Added / Changed / Removed).
 *   --verdict  Prints one word to stdout: `unchanged`, `additive`, or `breaking`
 *              (breaking reasons are logged to stderr for CI visibility).
 */

import * as fs from 'node:fs';
import { buildListWrapperMap, buildPrimitiveWrapperMap, normalizeResponseOptionality } from './codegen/ir';
import { parseWsdl } from './codegen/parse-wsdl';

export type SurfaceVerdict = 'unchanged' | 'additive' | 'breaking';

export interface AddedOperation {
  name: string;
  params: string[];
  returnType: string;
}

export interface ChangedItem {
  name: string;
  breaking: boolean;
  details: string[];
}

export interface ChangedEnum {
  name: string;
  added: string[];
  removed: string[];
}

export interface WsdlDiff {
  verdict: SurfaceVerdict;
  breakingReasons: string[];
  addedOperations: AddedOperation[];
  removedOperations: string[];
  changedOperations: ChangedItem[];
  addedTypes: string[];
  removedTypes: string[];
  changedTypes: ChangedItem[];
  addedEnums: string[];
  removedEnums: string[];
  changedEnums: ChangedEnum[];
}

type ParsedWsdl = ReturnType<typeof parseWsdl>;
type FieldLike = { name: string; tsType: string; wsdlType: string; array: boolean; optional: boolean };

function makeTypeResolver(parsed: ParsedWsdl) {
  const enumNames = new Set(parsed.enums.map((e) => e.name));
  const listWrappers = buildListWrapperMap(parsed.complexTypes);
  const primitiveWrappers = buildPrimitiveWrapperMap(parsed.complexTypes);
  normalizeResponseOptionality(parsed.complexTypes, parsed.operations, enumNames, listWrappers);

  const resolveFieldType = (f: FieldLike): string => {
    const inner = !f.array ? listWrappers.get(f.wsdlType) : undefined;
    if (inner) {
      const prim = primitiveWrappers.get(inner.wsdlType);
      return `${prim ? prim.tsType : inner.tsType}[]`;
    }
    return f.array ? `${f.tsType}[]` : f.tsType;
  };

  return { listWrappers, resolveFieldType };
}

function diffFields(
  before: FieldLike[],
  after: FieldLike[],
  beforeType: (f: FieldLike) => string,
  afterType: (f: FieldLike) => string,
  label: string,
  kind: 'param' | 'field',
  opts: { allowLoosen: boolean; allOptional: boolean },
): { breaking: boolean; details: string[]; reasons: string[] } {
  const beforeMap = new Map(before.map((f) => [f.name, f]));
  const afterMap = new Map(after.map((f) => [f.name, f]));
  const details: string[] = [];
  const reasons: string[] = [];
  let breaking = false;

  for (const [name, bf] of beforeMap) {
    const af = afterMap.get(name);
    if (!af) {
      breaking = true;
      details.push(`removed \`${name}\``);
      reasons.push(`\`${label}\`: removed ${kind} \`${name}\``);
      continue;
    }
    const bt = beforeType(bf);
    const at = afterType(af);
    const bOpt = opts.allOptional || bf.optional || bf.array;
    const aOpt = opts.allOptional || af.optional || af.array;
    if (bt !== at) {
      breaking = true;
      details.push(`\`${name}\`: \`${bt}\` → \`${at}\``);
      reasons.push(`\`${label}\`: ${kind} \`${name}\` changed type \`${bt}\` → \`${at}\``);
    } else if (bOpt !== aOpt) {
      const became = aOpt ? 'optional' : 'required';
      if (!aOpt || !opts.allowLoosen) {
        breaking = true;
        reasons.push(`\`${label}\`: ${kind} \`${name}\` became ${became}`);
      }
      details.push(`\`${name}\` became ${became}`);
    }
  }

  for (const [name, af] of afterMap) {
    if (beforeMap.has(name)) continue;
    const at = afterType(af);
    const aOpt = opts.allOptional || af.optional || af.array;
    if (aOpt) {
      details.push(`+\`${name}?: ${at}\``);
    } else {
      breaking = true;
      details.push(`+\`${name}: ${at}\` (required)`);
      reasons.push(`\`${label}\`: added required ${kind} \`${name}: ${at}\``);
    }
  }

  return { breaking, details, reasons };
}

export function diffWsdl(oldXml: string, newXml: string): WsdlDiff {
  const before = parseWsdl(oldXml);
  const after = parseWsdl(newXml);
  const bRes = makeTypeResolver(before);
  const aRes = makeTypeResolver(after);

  const breakingReasons: string[] = [];

  // --- Operations ---
  const beforeOps = new Map(before.operations.map((o) => [o.name, o]));
  const afterOps = new Map(after.operations.map((o) => [o.name, o]));
  const addedOperations: AddedOperation[] = [];
  const removedOperations: string[] = [];
  const changedOperations: ChangedItem[] = [];
  const addedOpTypes = new Set<string>();

  for (const [name, ao] of afterOps) {
    if (!beforeOps.has(name)) {
      addedOperations.push({
        name,
        params: ao.inputElement.fields.map((f) => `${f.name}${f.optional ? '?' : ''}: ${aRes.resolveFieldType(f)}`),
        returnType: ao.outputTsType,
      });
      addedOpTypes.add(ao.outputTsType);
      for (const f of ao.inputElement.fields) addedOpTypes.add(f.tsType);
    }
  }
  for (const [name, bo] of beforeOps) {
    const ao = afterOps.get(name);
    if (!ao) {
      removedOperations.push(name);
      breakingReasons.push(`removed operation \`${name}()\``);
      continue;
    }
    const details: string[] = [];
    let breaking = false;
    if (bo.outputTsType !== ao.outputTsType) {
      breaking = true;
      details.push(`returns \`${bo.outputTsType}\` → \`${ao.outputTsType}\``);
      breakingReasons.push(`\`${name}()\`: return type \`${bo.outputTsType}\` → \`${ao.outputTsType}\``);
    }
    const params = diffFields(
      bo.inputElement.fields,
      ao.inputElement.fields,
      bRes.resolveFieldType,
      aRes.resolveFieldType,
      `${name}()`,
      'param',
      { allowLoosen: true, allOptional: false },
    );
    if (params.breaking) breaking = true;
    details.push(...params.details);
    breakingReasons.push(...params.reasons);
    if (details.length > 0) changedOperations.push({ name, breaking, details });
  }

  // --- Complex types (skip internal *List wrappers flattened to T[] in generated code) ---
  const beforeTypes = new Map(before.complexTypes.filter((t) => !bRes.listWrappers.has(t.name)).map((t) => [t.name, t]));
  const afterTypes = new Map(after.complexTypes.filter((t) => !aRes.listWrappers.has(t.name)).map((t) => [t.name, t]));
  const addedTypes: string[] = [];
  const removedTypes: string[] = [];
  const changedTypes: ChangedItem[] = [];

  for (const name of afterTypes.keys()) {
    // Skip the request/response envelope already shown on the newly added operation.
    if (!beforeTypes.has(name) && !addedOpTypes.has(name)) addedTypes.push(name);
  }
  for (const [name, bt] of beforeTypes) {
    const at = afterTypes.get(name);
    if (!at) {
      removedTypes.push(name);
      breakingReasons.push(`removed type \`${name}\``);
      continue;
    }
    const fields = diffFields(bt.fields, at.fields, bRes.resolveFieldType, aRes.resolveFieldType, name, 'field', {
      allowLoosen: false,
      allOptional: name.endsWith('Request'),
    });
    breakingReasons.push(...fields.reasons);
    if (fields.details.length > 0) changedTypes.push({ name, breaking: fields.breaking, details: fields.details });
  }

  // --- Enums ---
  const beforeEnums = new Map(before.enums.map((e) => [e.name, new Set(e.values.map((v) => v.value))]));
  const afterEnums = new Map(after.enums.map((e) => [e.name, new Set(e.values.map((v) => v.value))]));
  const addedEnums: string[] = [];
  const removedEnums: string[] = [];
  const changedEnums: ChangedEnum[] = [];

  for (const name of afterEnums.keys()) {
    if (!beforeEnums.has(name)) addedEnums.push(name);
  }
  for (const [name, bVals] of beforeEnums) {
    const aVals = afterEnums.get(name);
    if (!aVals) {
      removedEnums.push(name);
      breakingReasons.push(`removed enum \`${name}\``);
      continue;
    }
    const added = [...aVals].filter((v) => !bVals.has(v)).sort();
    const removed = [...bVals].filter((v) => !aVals.has(v)).sort();
    for (const v of removed) breakingReasons.push(`\`${name}\`: removed enum value \`${v}\``);
    if (added.length > 0 || removed.length > 0) changedEnums.push({ name, added, removed });
  }

  addedOperations.sort((a, b) => a.name.localeCompare(b.name));
  removedOperations.sort();
  changedOperations.sort((a, b) => a.name.localeCompare(b.name));
  addedTypes.sort();
  removedTypes.sort();
  changedTypes.sort((a, b) => a.name.localeCompare(b.name));
  addedEnums.sort();
  removedEnums.sort();
  changedEnums.sort((a, b) => a.name.localeCompare(b.name));

  const hasAdditive =
    addedOperations.length > 0 ||
    addedTypes.length > 0 ||
    addedEnums.length > 0 ||
    changedOperations.length > 0 ||
    changedTypes.length > 0 ||
    changedEnums.length > 0;

  const verdict: SurfaceVerdict = breakingReasons.length > 0 ? 'breaking' : hasAdditive ? 'additive' : 'unchanged';

  return {
    verdict,
    breakingReasons,
    addedOperations,
    removedOperations,
    changedOperations,
    addedTypes,
    removedTypes,
    changedTypes,
    addedEnums,
    removedEnums,
    changedEnums,
  };
}

function codeList(items: string[]): string {
  return items.map((i) => `\`${i}\``).join(', ');
}

export function formatDiffMarkdown(diff: WsdlDiff, maxChars = 60_000): string {
  if (diff.verdict === 'unchanged') {
    return '_No public API changes (WSDL metadata/comments only)._';
  }

  const lines: string[] = [];

  if (diff.breakingReasons.length > 0) {
    lines.push('### ⚠️ Breaking changes');
    for (const r of diff.breakingReasons) lines.push(`- 🔴 ${r}`);
    lines.push('');
  }

  const opLines: string[] = [
    ...diff.removedOperations.map((name) => `- 🔴 \`${name}()\` removed`),
    ...diff.addedOperations.map((op) => `- 🟢 \`${op.name}(${op.params.join(', ')})\` → \`${op.returnType}\``),
    ...diff.changedOperations.map((op) => `- 🟡 \`${op.name}()\`: ${op.details.join(', ')}`),
  ];
  if (opLines.length > 0) lines.push('### Operations', ...opLines, '');

  const typeLines: string[] = [
    ...(diff.removedTypes.length > 0 ? [`- 🔴 removed (${diff.removedTypes.length}): ${codeList(diff.removedTypes)}`] : []),
    ...(diff.addedTypes.length > 0 ? [`- 🟢 added (${diff.addedTypes.length}): ${codeList(diff.addedTypes)}`] : []),
    ...diff.changedTypes.map((t) => `- 🟡 \`${t.name}\`: ${t.details.join(', ')}`),
  ];
  if (typeLines.length > 0) lines.push('### Types', ...typeLines, '');

  const enumLines: string[] = [
    ...(diff.removedEnums.length > 0 ? [`- 🔴 removed (${diff.removedEnums.length}): ${codeList(diff.removedEnums)}`] : []),
    ...(diff.addedEnums.length > 0 ? [`- 🟢 added (${diff.addedEnums.length}): ${codeList(diff.addedEnums)}`] : []),
    ...diff.changedEnums.map((e) => {
      const parts: string[] = [];
      if (e.added.length > 0) parts.push(`+${codeList(e.added)}`);
      if (e.removed.length > 0) parts.push(`-${codeList(e.removed)}`);
      return `- 🟡 \`${e.name}\`: ${parts.join(', ')}`;
    }),
  ];
  if (enumLines.length > 0) lines.push('### Enums', ...enumLines, '');

  const full = lines.join('\n').trim();
  if (full.length <= maxChars) return full;
  const cut = full.slice(0, Math.max(0, maxChars - 32));
  const lastNl = cut.lastIndexOf('\n');
  return `${lastNl > 0 ? cut.slice(0, lastNl) : cut}\n\n_…truncated to fit limit._`;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const verdictOnly = args.includes('--verdict');
  const maxCharsArg = args.find((a) => a.startsWith('--max-chars='));
  const maxChars = maxCharsArg ? Number(maxCharsArg.split('=')[1]) : 60_000;
  const files = args.filter((a) => !a.startsWith('--'));

  if (files.length !== 2) {
    console.error('Usage: diff-wsdl.ts <old.wsdl> <new.wsdl> [--verdict] [--max-chars=N]');
    process.exit(1);
  }

  const diff = diffWsdl(fs.readFileSync(files[0], 'utf8'), fs.readFileSync(files[1], 'utf8'));
  if (verdictOnly) {
    for (const reason of diff.breakingReasons) console.error(reason);
    console.log(diff.verdict);
  } else {
    console.log(formatDiffMarkdown(diff, maxChars));
  }
}
