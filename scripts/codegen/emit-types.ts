/** Emits `src/generated/types.ts` from the parsed WSDL IR. */

import { type ComplexTypeDef, DATETIME_TYPES, type EnumType, HEADER, type ListWrapperMap, type PrimitiveWrapperMap } from './ir';

export function emitTypes(
  enums: EnumType[],
  complexTypes: ComplexTypeDef[],
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
): string {
  const lines: string[] = [HEADER, ''];

  for (const e of enums) {
    const valueDocs = e.values.filter((v) => v.doc);
    if (e.doc || valueDocs.length > 0) {
      const docLines: string[] = [];
      if (e.doc) docLines.push(` * ${e.doc}`);
      if (e.doc && valueDocs.length > 0) docLines.push(' *');
      for (const v of valueDocs) docLines.push(` * - \`${v.value}\`: ${v.doc}`);
      lines.push('/**', ...docLines, ' */');
    }
    const values = e.values.map((v) => `'${v.value}'`).join(' | ');
    lines.push(`export type ${e.name} = ${values};`, '');
  }

  for (const ct of complexTypes) {
    if (DATETIME_TYPES.has(ct.name)) continue;
    if (ct.doc) lines.push(`/** ${ct.doc} */`);
    lines.push(`export interface ${ct.name} {`);
    for (const f of ct.fields) {
      if (f.doc) lines.push(`  /** ${f.doc} */`);
      const inner = !f.array ? listWrapperMap.get(f.wsdlType) : undefined;
      if (inner) {
        const primitiveInner = primitiveWrapperMap.get(inner.wsdlType);
        const innerTsType = primitiveInner ? primitiveInner.tsType : inner.tsType;
        const lwOpt = ct.name.endsWith('Request') ? '?' : '';
        lines.push(`  ${f.name}${lwOpt}: ${innerTsType}[];`);
      } else {
        const opt = ct.name.endsWith('Request') || f.optional || f.array ? '?' : '';
        const arrSuffix = f.array ? '[]' : '';
        lines.push(`  ${f.name}${opt}: ${f.tsType}${arrSuffix};`);
      }
    }
    lines.push('}', '');
  }

  lines.push(
    `/**`,
    ` * Input variant of a generated type: all fields become deeply optional.`,
    ` * Field requiredness in the WSDL describes what responses are guaranteed to`,
    ` * contain (e.g. an order's orderId, list fields), not what requests must`,
    ` * provide — the server assigns/validates those. Omitted fields are simply`,
    ` * not serialized.`,
    ` */`,
    `export type Input<T> =`,
    `  T extends Date ? T :`,
    `  T extends readonly (infer U)[] ? Input<U>[] :`,
    `  T extends object ? { [K in keyof T]?: Input<T[K]> } :`,
    `  T;`,
    '',
  );

  return lines.join('\n');
}
