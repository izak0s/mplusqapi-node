/** Emits `src/generated/deserializer.ts` from the parsed WSDL IR. */

import { type ComplexTypeDef, DATETIME_TYPES, HEADER, type ListWrapperMap, type PrimitiveWrapperMap } from './ir';

export function emitDeserializer(
  complexTypes: ComplexTypeDef[],
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
  responseTypeNames: Set<string>,
): string {
  const lines: string[] = [
    HEADER,
    `import { toArray } from '../soap';`,
    `import { deserializeDateTime, deserializeDate } from '../datetime';`,
    `import type * as T from './types';`,
    '',
  ];

  for (const ct of complexTypes) {
    if (DATETIME_TYPES.has(ct.name)) continue;
    lines.push(
      ...emitComplexTypeDeserializer(ct, enumNames, listWrapperMap, primitiveWrapperMap, responseTypeNames.has(ct.name)),
    );
  }

  return lines.join('\n');
}

function emitComplexTypeDeserializer(
  ct: ComplexTypeDef,
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
  isResponseType = false,
): string[] {
  const lines: string[] = [];
  lines.push(`export function deserialize${ct.name}(obj: Record<string, unknown>): T.${ct.name} {`);
  lines.push(`  const r: Partial<T.${ct.name}> = {};`);

  for (const f of ct.fields) {
    const val = `obj['${f.xmlName}']`;

    const inner = !f.array ? listWrapperMap.get(f.wsdlType) : undefined;
    if (inner) {
      const primitiveInner = primitiveWrapperMap.get(inner.wsdlType);
      const outerVal = `obj['${f.xmlName}']`;
      const innerXmlName = inner.xmlName;
      lines.push(`  if (${outerVal} !== undefined) {`);
      lines.push(`    const _w = ${outerVal} as Record<string, unknown>;`);
      lines.push(`    const _iv = (_w)['${innerXmlName}'];`);
      lines.push(`    if (_iv !== undefined) {`);
      if (primitiveInner) {
        lines.push(
          `      r.${f.name} = toArray(_iv).map((v) => String((v as Record<string, unknown>)['${primitiveInner.xmlName}'] ?? v));`,
        );
      } else if (inner.tsType === 'Date' && inner.wsdlType === 'SoapMplusDateTime') {
        lines.push(`      r.${f.name} = toArray(_iv).map((v) => deserializeDateTime(v as Record<string, unknown>));`);
      } else if (inner.tsType === 'Date' && inner.wsdlType === 'SoapMplusDate') {
        lines.push(`      r.${f.name} = toArray(_iv).map((v) => deserializeDate(v as Record<string, unknown>));`);
      } else if (inner.tsType === 'Date') {
        lines.push(`      r.${f.name} = toArray(_iv).map((v) => new Date(String(v)));`);
      } else if (inner.tsType === 'number') {
        lines.push(`      r.${f.name} = toArray(_iv).map(Number);`);
      } else if (inner.tsType === 'string' || enumNames.has(inner.wsdlType)) {
        const castType = enumNames.has(inner.wsdlType) ? ` as T.${inner.wsdlType}[]` : '';
        lines.push(`      r.${f.name} = toArray(_iv).map(String)${castType};`);
      } else if (inner.tsType === 'boolean') {
        lines.push(`      r.${f.name} = toArray(_iv).map((v) => v === 'true' || v === true);`);
      } else {
        lines.push(`      r.${f.name} = toArray(_iv).map((v) => deserialize${inner.wsdlType}(v as Record<string, unknown>));`);
      }
      lines.push(`    } else {`);
      lines.push(`      r.${f.name} = [];`);
      lines.push(`    }`);
      lines.push(`  } else {`);
      lines.push(`    r.${f.name} = [];`);
      lines.push(`  }`);
      continue;
    }

    if (f.array) {
      lines.push(`  if (${val} !== undefined) {`);
      if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDateTime') {
        lines.push(`    r.${f.name} = toArray(${val}).map((v) => deserializeDateTime(v as Record<string, unknown>));`);
      } else if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDate') {
        lines.push(`    r.${f.name} = toArray(${val}).map((v) => deserializeDate(v as Record<string, unknown>));`);
      } else if (f.tsType === 'Date') {
        lines.push(`    r.${f.name} = toArray(${val}).map((v) => new Date(String(v)));`);
      } else if (f.tsType === 'number') {
        lines.push(`    r.${f.name} = toArray(${val}).map(Number);`);
      } else if (f.tsType === 'string' || enumNames.has(f.wsdlType)) {
        const castType = enumNames.has(f.wsdlType) ? ` as T.${f.wsdlType}[]` : '';
        lines.push(`    r.${f.name} = toArray(${val}).map(String)${castType};`);
      } else if (f.tsType === 'boolean') {
        lines.push(`    r.${f.name} = toArray(${val}).map((v) => v === 'true' || v === true);`);
      } else {
        lines.push(`    r.${f.name} = toArray(${val}).map((v) => deserialize${f.wsdlType}(v as Record<string, unknown>));`);
      }
      lines.push(`  }`);
    } else if (f.optional) {
      if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDateTime') {
        lines.push(`  if (${val} !== undefined) r.${f.name} = deserializeDateTime(${val} as Record<string, unknown>);`);
      } else if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDate') {
        lines.push(`  if (${val} !== undefined) r.${f.name} = deserializeDate(${val} as Record<string, unknown>);`);
      } else if (f.tsType === 'Date') {
        lines.push(`  if (${val} !== undefined) r.${f.name} = new Date(String(${val}));`);
      } else if (f.tsType === 'number') {
        lines.push(`  if (${val} !== undefined) r.${f.name} = Number(${val});`);
      } else if (f.tsType === 'string' || enumNames.has(f.wsdlType)) {
        const castType = enumNames.has(f.wsdlType) ? `T.${f.wsdlType}` : 'string';
        lines.push(`  if (${val} !== undefined) r.${f.name} = String(${val}) as ${castType};`);
      } else if (f.tsType === 'boolean') {
        lines.push(`  if (${val} !== undefined) r.${f.name} = ${val} === 'true' || ${val} === true;`);
      } else {
        lines.push(`  if (${val} !== undefined) r.${f.name} = deserialize${f.wsdlType}(${val} as Record<string, unknown>);`);
      }
    } else {
      // Required field. In top-level response types a missing value is a
      // protocol violation — fail loudly instead of fabricating ''/NaN/false.
      if (isResponseType && f.tsType !== 'unknown') {
        lines.push(`  if (${val} === undefined) throw new Error("Missing required field '${f.xmlName}' in ${ct.name}");`);
      }
      if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDateTime') {
        lines.push(`  r.${f.name} = deserializeDateTime(${val} as Record<string, unknown> ?? {});`);
      } else if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDate') {
        lines.push(`  r.${f.name} = deserializeDate(${val} as Record<string, unknown> ?? {});`);
      } else if (f.tsType === 'Date') {
        lines.push(`  r.${f.name} = new Date(String(${val} ?? ''));`);
      } else if (f.tsType === 'number') {
        lines.push(`  r.${f.name} = Number(${val});`);
      } else if (f.tsType === 'string' || enumNames.has(f.wsdlType)) {
        const castType = enumNames.has(f.wsdlType) ? `T.${f.wsdlType}` : 'string';
        lines.push(`  r.${f.name} = String(${val} ?? '') as ${castType};`);
      } else if (f.tsType === 'boolean') {
        lines.push(`  r.${f.name} = ${val} === 'true' || ${val} === true;`);
      } else if (f.tsType === 'unknown') {
        lines.push(`  r.${f.name} = ${val};`);
      } else {
        lines.push(`  r.${f.name} = deserialize${f.wsdlType}(${val} as Record<string, unknown> ?? {});`);
      }
    }
  }

  lines.push(`  return r as T.${ct.name};`);
  lines.push(`}`, '');
  return lines;
}
