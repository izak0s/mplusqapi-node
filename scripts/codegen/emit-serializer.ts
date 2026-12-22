/** Emits `src/generated/serializer.ts` from the parsed WSDL IR. */

import {
  type ComplexTypeDef,
  capitalize,
  DATETIME_TYPES,
  type FieldDef,
  HEADER,
  type InputElementDef,
  ISO_DATE_WSDL_TYPES,
  inputTypeRef,
  isPrimitive,
  type ListWrapperMap,
  type OperationDef,
  type PrimitiveWrapperMap,
} from './ir';

export function emitSerializer(
  complexTypes: ComplexTypeDef[],
  operations: OperationDef[],
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
): string {
  const lines: string[] = [
    HEADER,
    `import {`,
    `  serializeString,`,
    `  serializeNumber,`,
    `  serializeBoolean,`,
    `  NS_PREFIX,`,
    `} from '../soap';`,
    `import { serializeDateTime, serializeDate } from '../datetime';`,
    `import type * as T from './types';`,
    '',
  ];

  // Emit a serialize function for each complex type
  for (const ct of complexTypes) {
    if (DATETIME_TYPES.has(ct.name)) continue;
    lines.push(...emitComplexTypeSerializer(ct, enumNames, listWrapperMap, primitiveWrapperMap));
  }

  // Emit operation-level request body serializers
  const seen = new Set<string>();
  for (const op of operations) {
    const el = op.inputElement;
    if (seen.has(el.name)) continue;
    seen.add(el.name);
    lines.push(...emitOperationBodySerializer(el, enumNames, listWrapperMap, primitiveWrapperMap));
  }

  return lines.join('\n');
}

function emitComplexTypeSerializer(
  ct: ComplexTypeDef,
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
): string[] {
  const lines: string[] = [];
  lines.push(`export function serialize${ct.name}(obj: T.Input<T.${ct.name}>, elemName: string): string {`);
  lines.push(`  let xml = \`<\${NS_PREFIX}:\${elemName}>\`;`);
  for (const f of ct.fields) {
    lines.push(...emitFieldSerializer(f, enumNames, 'obj', 2, listWrapperMap, primitiveWrapperMap));
  }
  lines.push(`  xml += \`</\${NS_PREFIX}:\${elemName}>\`;`);
  lines.push(`  return xml;`);
  lines.push(`}`, '');
  return lines;
}

function emitFieldSerializer(
  f: FieldDef,
  enumNames: Set<string>,
  objRef: string,
  indent: number,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
): string[] {
  const pad = ' '.repeat(indent);
  const lines: string[] = [];
  const accessor = `${objRef}.${f.name}`;

  const inner = !f.array ? listWrapperMap.get(f.wsdlType) : undefined;
  if (inner) {
    const primitiveInner = primitiveWrapperMap.get(inner.wsdlType);
    lines.push(`${pad}if (${accessor} !== undefined && ${accessor} !== null) {`);
    lines.push(`${pad}  xml += \`<\${NS_PREFIX}:${f.xmlName}>\`;`);
    lines.push(`${pad}  for (const item of ${accessor}) {`);
    if (primitiveInner) {
      lines.push(
        `${pad}    xml += \`<\${NS_PREFIX}:${inner.xmlName}>\${serializeString('${primitiveInner.xmlName}', String(item))}</\${NS_PREFIX}:${inner.xmlName}>\`;`,
      );
    } else {
      const innerF: FieldDef = { ...inner, xmlName: inner.xmlName, array: false };
      lines.push(...emitSingleValueSerializer(innerF, enumNames, 'item', indent + 4));
    }
    lines.push(`${pad}  }`);
    lines.push(`${pad}  xml += \`</\${NS_PREFIX}:${f.xmlName}>\`;`);
    lines.push(`${pad}}`);
    return lines;
  }

  const guard = !f.array ? `${pad}if (${accessor} !== undefined && ${accessor} !== null) {\n` : '';
  const closeGuard = guard ? `${pad}}\n` : '';

  if (f.array) {
    lines.push(`${pad}if (${accessor} !== undefined && ${accessor} !== null) {`);
    lines.push(`${pad}  for (const item of ${accessor}) {`);
    lines.push(...emitSingleValueSerializer(f, enumNames, 'item', indent + 4));
    lines.push(`${pad}  }`);
    lines.push(`${pad}}`);
  } else {
    if (guard) lines.push(guard.trimEnd());
    lines.push(...emitSingleValueSerializer(f, enumNames, accessor, indent + (guard ? 2 : 0)));
    if (closeGuard) lines.push(closeGuard.trimEnd());
  }

  return lines;
}

function emitSingleValueSerializer(f: FieldDef, enumNames: Set<string>, valueRef: string, indent: number): string[] {
  const pad = ' '.repeat(indent);
  const xmlName = f.xmlName;
  if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDateTime') {
    return [`${pad}xml += serializeDateTime('${xmlName}', ${valueRef});`];
  }
  if (f.tsType === 'Date' && f.wsdlType === 'SoapMplusDate') {
    return [`${pad}xml += serializeDate('${xmlName}', ${valueRef});`];
  }
  if (f.tsType === 'Date' && ISO_DATE_WSDL_TYPES.has(f.wsdlType)) {
    const fmt = f.wsdlType === 'date' ? `${valueRef}.toISOString().substring(0, 10)` : `${valueRef}.toISOString()`;
    return [`${pad}xml += serializeString('${xmlName}', ${fmt});`];
  }
  if (f.tsType === 'string' || enumNames.has(f.wsdlType)) {
    return [`${pad}xml += serializeString('${xmlName}', String(${valueRef}));`];
  }
  if (f.tsType === 'number') {
    return [`${pad}xml += serializeNumber('${xmlName}', ${valueRef});`];
  }
  if (f.tsType === 'boolean') {
    return [`${pad}xml += serializeBoolean('${xmlName}', ${valueRef});`];
  }
  return [`${pad}xml += serialize${f.wsdlType}(${valueRef}, '${xmlName}');`];
}

function emitOperationBodySerializer(
  el: InputElementDef,
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
): string[] {
  const lines: string[] = [];
  const fnName = `serialize${capitalize(el.name)}Body`;

  if (el.fields.length === 0) {
    lines.push(`export function ${fnName}(): string {`);
    lines.push(`  return '';`);
    lines.push(`}`, '');
    return lines;
  }

  if (el.fields.length === 1 && el.fields[0].name === 'request' && !isPrimitive(el.fields[0].tsType)) {
    const f = el.fields[0];
    const typeRef = inputTypeRef(f.tsType, f.wsdlType, enumNames);
    const paramType = f.optional ? `${typeRef} | undefined` : typeRef;
    lines.push(`export function ${fnName}(request: ${paramType}): string {`);
    if (f.optional) {
      lines.push(`  if (request === undefined) return '';`);
    }
    lines.push(`  let xml = '';`);
    lines.push(`  xml += serialize${f.tsType}(request!, 'request');`);
    lines.push(`  return xml;`);
    lines.push(`}`, '');
    return lines;
  }

  if (el.fields.length === 1) {
    const f = el.fields[0];
    const paramType = buildParamType(f, enumNames);
    lines.push(`export function ${fnName}(${f.name}: ${paramType}): string {`);
    lines.push(`  let xml = '';`);
    if (f.array) {
      lines.push(`  if (${f.name} !== undefined && ${f.name} !== null) {`);
      lines.push(`    for (const item of ${f.name}) {`);
      for (const l of emitSingleValueSerializer(f, enumNames, 'item', 6)) {
        lines.push(l);
      }
      lines.push(`    }`);
      lines.push(`  }`);
    } else {
      lines.push(`  if (${f.name} !== undefined && ${f.name} !== null) {`);
      for (const l of emitSingleValueSerializer(f, enumNames, f.name, 4)) {
        lines.push(l);
      }
      lines.push(`  }`);
    }
    lines.push(`  return xml;`);
    lines.push(`}`, '');
    return lines;
  }

  const paramFields = el.fields
    .map((f) => {
      const innerW = !f.array ? listWrapperMap.get(f.wsdlType) : undefined;
      if (innerW) {
        const primitiveInnerW = primitiveWrapperMap.get(innerW.wsdlType);
        const resolvedTsType = primitiveInnerW ? primitiveInnerW.tsType : innerW.tsType;
        const innerBase = inputTypeRef(resolvedTsType, innerW.wsdlType, enumNames);
        return `${f.name}?: ${innerBase}[]`;
      }
      const base = inputTypeRef(f.tsType, f.wsdlType, enumNames);
      return `${f.name}?: ${base}${f.array ? '[]' : ''}`;
    })
    .join('; ');
  lines.push(`export function ${fnName}(params: { ${paramFields} }): string {`);
  lines.push(`  let xml = '';`);
  for (const f of el.fields) {
    const accessor = `params.${f.name}`;
    if (f.array) {
      lines.push(`  if (${accessor} !== undefined && ${accessor} !== null) {`);
      lines.push(`    for (const item of ${accessor}) {`);
      for (const l of emitSingleValueSerializer(f, enumNames, 'item', 6)) {
        lines.push(l);
      }
      lines.push(`    }`);
      lines.push(`  }`);
    } else {
      const inner = listWrapperMap.get(f.wsdlType);
      if (inner) {
        const primitiveInner = primitiveWrapperMap.get(inner.wsdlType);
        lines.push(`  if (${accessor} !== undefined && ${accessor} !== null) {`);
        lines.push(`    xml += \`<\${NS_PREFIX}:${f.xmlName}>\`;`);
        lines.push(`    for (const item of ${accessor}) {`);
        if (primitiveInner) {
          lines.push(
            `      xml += \`<\${NS_PREFIX}:${inner.xmlName}>\${serializeString('${primitiveInner.xmlName}', String(item))}</\${NS_PREFIX}:${inner.xmlName}>\`;`,
          );
        } else {
          const innerF: FieldDef = { ...inner, xmlName: inner.xmlName, array: false };
          lines.push(...emitSingleValueSerializer(innerF, enumNames, 'item', 6));
        }
        lines.push(`    }`);
        lines.push(`    xml += \`</\${NS_PREFIX}:${f.xmlName}>\`;`);
        lines.push(`  }`);
      } else {
        lines.push(`  if (${accessor} !== undefined && ${accessor} !== null) {`);
        for (const l of emitSingleValueSerializer(f, enumNames, accessor, 4)) {
          lines.push(l);
        }
        lines.push(`  }`);
      }
    }
  }
  lines.push(`  return xml;`);
  lines.push(`}`, '');
  return lines;
}

function buildParamType(f: FieldDef, enumNames: Set<string>): string {
  const base = inputTypeRef(f.tsType, f.wsdlType, enumNames);
  const arrSuffix = f.array ? '[]' : '';
  const optSuffix = f.optional ? ' | undefined' : '';
  return `${base}${arrSuffix}${optSuffix}`;
}
