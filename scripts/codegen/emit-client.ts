/** Emits `src/generated/client.ts` from the parsed WSDL IR. */

import {
  type ComplexTypeDef,
  capitalize,
  HEADER,
  type InputElementDef,
  inputTypeRef,
  isPrimitive,
  type ListWrapperMap,
  type OperationDef,
  type PrimitiveWrapperMap,
} from './ir';

export function emitClient(
  operations: OperationDef[],
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
  complexTypes: ComplexTypeDef[],
): string {
  const lines: string[] = [
    HEADER,
    `import { randomUUID } from 'node:crypto';`,
    `import { paginateBySyncMarker } from '../pagination';`,
    `import { faultToError, MplusRequestOptions, SoapTransport, TransportOptions } from '../transport';`,
    `import { buildEnvelope, parseEnvelopeBody } from '../soap';`,
    `import {`,
    `  MplusApiDeserializationError,`,
    `  MplusApiSerializationError,`,
    `} from '../errors';`,
    `import type * as T from './types';`,
    `import * as S from './serializer';`,
    `import * as D from './deserializer';`,
    '',
    `export type { TransportOptions as MplusKassaClientOptions };`,
    '',
    `export class MplusKassaClient {`,
    `  private readonly transport: SoapTransport;`,
    '',
    `  constructor(options: TransportOptions) {`,
    `    this.transport = new SoapTransport(options);`,
    `  }`,
    '',
    `  /** Destroys idle keep-alive sockets owned by this client so short-lived processes can exit cleanly. */`,
    `  close(): void {`,
    `    this.transport.close();`,
    `  }`,
    '',
    `  /** Escape hatch: send a raw SOAP body XML for an operation and return the raw XML response. */`,
    `  async rawCall(`,
    `    operationName: string,`,
    `    bodyXml: string,`,
    `    options?: string | MplusRequestOptions,`,
    `    idempotent = false,`,
    `  ): Promise<string> {`,
    `    const xmlRequest = buildEnvelope(operationName, bodyXml);`,
    `    return this.transport.send(operationName, xmlRequest, options, idempotent);`,
    `  }`,
    '',
    `  private async call<R>(`,
    `    operationName: string,`,
    `    responseElementName: string,`,
    `    responseTypeName: string,`,
    `    serialize: () => string,`,
    `    deserialize: (obj: Record<string, unknown>) => R,`,
    `    idempotent: boolean,`,
    `    options?: string | MplusRequestOptions,`,
    `  ): Promise<R> {`,
    `    let xmlRequest = '';`,
    `    try {`,
    `      xmlRequest = buildEnvelope(operationName, serialize());`,
    `    } catch (err) {`,
    `      throw new MplusApiSerializationError(\`Failed to serialize \${operationName}: \${err}\`, {`,
    `        operationName,`,
    `        cause: err,`,
    `      });`,
    `    }`,
    '',
    `    const { body: xmlResponse, requestId } = await this.transport.sendWithMeta(operationName, xmlRequest, options, idempotent);`,
    '',
    `    let parsed: ReturnType<typeof parseEnvelopeBody>;`,
    `    try {`,
    `      parsed = parseEnvelopeBody(xmlResponse);`,
    `    } catch (err) {`,
    `      throw new MplusApiDeserializationError(`,
    `        \`Failed to parse SOAP envelope for \${operationName}: \${err}\`,`,
    `        xmlRequest,`,
    `        xmlResponse,`,
    `        { operationName, requestId, cause: err },`,
    `      );`,
    `    }`,
    `    if ('fault' in parsed) {`,
    `      throw faultToError(parsed.fault, operationName, xmlRequest, xmlResponse, requestId);`,
    `    }`,
    '',
    `    const responseData = parsed.data[responseElementName] as Record<string, unknown> | undefined;`,
    `    if (responseData === undefined) {`,
    `      throw new MplusApiDeserializationError(`,
    `        \`Missing response element '\${responseElementName}' in \${operationName} response\`,`,
    `        xmlRequest,`,
    `        xmlResponse,`,
    `        { operationName, requestId },`,
    `      );`,
    `    }`,
    '',
    `    try {`,
    `      return deserialize(responseData);`,
    `    } catch (err) {`,
    `      throw new MplusApiDeserializationError(`,
    `        \`Failed to deserialize \${responseTypeName}: \${err}\`,`,
    `        xmlRequest,`,
    `        xmlResponse,`,
    `        { operationName, requestId, cause: err },`,
    `      );`,
    `    }`,
    `  }`,
    '',
  ];

  const complexTypeMap = new Map<string, ComplexTypeDef>(complexTypes.map((ct) => [ct.name, ct]));

  for (const op of operations) {
    lines.push(...emitClientMethod(op, enumNames, listWrapperMap, primitiveWrapperMap, complexTypeMap));
  }

  lines.push(`}`);

  return lines.join('\n');
}

function emitClientMethod(
  op: OperationDef,
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
  complexTypeMap: Map<string, ComplexTypeDef>,
): string[] {
  const lines: string[] = [];
  const { name, inputElement, outputElement, outputTsType } = op;
  const responseEl = outputElement.name;

  const { paramStr, bodyCallStr } = buildMethodParams(inputElement, enumNames, listWrapperMap, primitiveWrapperMap);
  const allParams = paramStr ? `${paramStr}, options?: string | MplusRequestOptions` : `options?: string | MplusRequestOptions`;

  // Requests extending IdempotentReq carry an idempotencyKey (auto-generated when
  // omitted), and read-only get* operations are naturally idempotent — both are
  // safe to retry on transient network and 502/503/504 gateway errors.
  const requestField =
    inputElement.fields.length === 1 && inputElement.fields[0].name === 'request' && !isPrimitive(inputElement.fields[0].tsType)
      ? inputElement.fields[0]
      : undefined;
  const requestCt = requestField ? complexTypeMap.get(requestField.tsType) : undefined;
  const hasIdempotencyKey = requestCt?.fields.some((f) => f.name === 'idempotencyKey') ?? false;
  const idempotent = hasIdempotencyKey || /^get[A-Z]/.test(name);

  let returnType = `T.${outputTsType}`;
  let singleFieldName: string | undefined;
  let unwrappedArrayItemType: string | undefined;

  const outputCt = complexTypeMap.get(outputTsType);
  if (outputCt && outputCt.fields.length === 1) {
    const rf = outputCt.fields[0];
    singleFieldName = rf.name;
    const innerW = !rf.array ? listWrapperMap.get(rf.wsdlType) : undefined;
    if (innerW) {
      const primitiveInnerW = primitiveWrapperMap.get(innerW.wsdlType);
      const resolvedTsType = primitiveInnerW ? primitiveInnerW.tsType : innerW.tsType;
      const innerBase = resolvedTsType === 'Date' ? 'Date' : isPrimitive(resolvedTsType) ? resolvedTsType : `T.${resolvedTsType}`;
      returnType = `${innerBase}[]`;
      if (!primitiveInnerW && !isPrimitive(resolvedTsType) && resolvedTsType !== 'Date') {
        unwrappedArrayItemType = resolvedTsType;
      }
    } else if (rf.array) {
      const base = rf.tsType === 'Date' ? 'Date' : isPrimitive(rf.tsType) ? rf.tsType : `T.${rf.tsType}`;
      returnType = rf.optional ? `${base}[] | undefined` : `${base}[]`;
      if (!rf.optional && !isPrimitive(rf.tsType) && rf.tsType !== 'Date') {
        unwrappedArrayItemType = rf.tsType;
      }
    } else {
      const base = rf.tsType === 'Date' ? 'Date' : isPrimitive(rf.tsType) ? rf.tsType : `T.${rf.tsType}`;
      returnType = rf.optional ? `${base} | undefined` : base;
    }
  }

  if (op.doc) lines.push(`  /** ${op.doc} */`);
  lines.push(`  async ${name}(${allParams}): Promise<${returnType}> {`);
  if (hasIdempotencyKey) {
    lines.push(`    request = { idempotencyKey: randomUUID(), ...request };`);
  }
  if (singleFieldName) {
    lines.push(`    return (await this.call(`);
    lines.push(`      '${name}',`);
    lines.push(`      '${responseEl}',`);
    lines.push(`      '${outputTsType}',`);
    lines.push(`      () => ${bodyCallStr},`);
    lines.push(`      D.deserialize${outputTsType},`);
    lines.push(`      ${idempotent},`);
    lines.push(`      options,`);
    lines.push(`    )).${singleFieldName};`);
  } else {
    lines.push(`    return this.call(`);
    lines.push(`      '${name}',`);
    lines.push(`      '${responseEl}',`);
    lines.push(`      '${outputTsType}',`);
    lines.push(`      () => ${bodyCallStr},`);
    lines.push(`      D.deserialize${outputTsType},`);
    lines.push(`      ${idempotent},`);
    lines.push(`      options,`);
    lines.push(`    );`);
  }
  lines.push(`  }`, '');

  // Auto-pagination helper for get* operations using syncMarker + syncMarkerLimit
  // whose items carry a syncMarker field.
  const canIterate =
    name.startsWith('get') &&
    requestCt?.fields.some((f) => f.name === 'syncMarker') &&
    requestCt.fields.some((f) => f.name === 'syncMarkerLimit') &&
    unwrappedArrayItemType !== undefined &&
    (complexTypeMap.get(unwrappedArrayItemType)?.fields.some((f) => f.name === 'syncMarker') ?? false);

  if (canIterate && requestCt && unwrappedArrayItemType) {
    const iterateName = name.replace(/^get/, 'iterate');
    lines.push(`  /** Auto-paginates {@link ${name}} using \`syncMarker\` / \`syncMarkerLimit\`. */`);
    lines.push(
      `  ${iterateName}(request: T.Input<T.${requestCt.name}> = {}, options?: string | MplusRequestOptions): AsyncGenerator<T.${unwrappedArrayItemType}, void, undefined> {`,
    );
    lines.push(`    return paginateBySyncMarker(`);
    lines.push(`      (syncMarker, syncMarkerLimit) => this.${name}({ ...request, syncMarker, syncMarkerLimit }, options),`);
    lines.push(`      request.syncMarker ?? 0,`);
    lines.push(`      request.syncMarkerLimit ?? 1000,`);
    lines.push(`    );`);
    lines.push(`  }`, '');
  }

  return lines;
}

function buildMethodParams(
  el: InputElementDef,
  enumNames: Set<string>,
  listWrapperMap: ListWrapperMap,
  primitiveWrapperMap: PrimitiveWrapperMap,
): { paramStr: string; bodyCallStr: string } {
  const fnName = `S.serialize${capitalize(el.name)}Body`;

  if (el.fields.length === 0) {
    return { paramStr: '', bodyCallStr: `${fnName}()` };
  }

  if (el.fields.length === 1 && el.fields[0].name === 'request' && !isPrimitive(el.fields[0].tsType)) {
    const f = el.fields[0];
    const typePart = inputTypeRef(f.tsType, f.wsdlType, enumNames);
    const paramName = 'request';
    const param = f.optional ? `${paramName}?: ${typePart}` : `${paramName}: ${typePart}`;
    return {
      paramStr: param,
      bodyCallStr: `${fnName}(${paramName})`,
    };
  }

  if (el.fields.length === 1) {
    const f = el.fields[0];
    const base = inputTypeRef(f.tsType, f.wsdlType, enumNames);
    const arrSuffix = f.array ? '[]' : '';
    const opt = f.optional ? '?' : '';
    const param = `${f.name}${opt}: ${base}${arrSuffix}`;
    return {
      paramStr: param,
      bodyCallStr: `${fnName}(${f.name})`,
    };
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
  return {
    paramStr: `params: { ${paramFields} }`,
    bodyCallStr: `${fnName}(params)`,
  };
}
