/** WSDL loader (file or HTTP/HTTPS) and XML → IR parser. */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { XMLParser } from 'fast-xml-parser';
import {
  type ComplexTypeDef,
  type EnumType,
  type FieldDef,
  type InputElementDef,
  type OperationDef,
  type OutputElementDef,
  sanitizeIdent,
  stripNs,
  wsdlTypeToTs,
} from './ir';

export interface ParsedWsdl {
  enums: EnumType[];
  complexTypes: ComplexTypeDef[];
  inputElements: Map<string, InputElementDef>;
  outputElements: Map<string, OutputElementDef>;
  operations: OperationDef[];
  skippedOperations: string[];
}

export function parseWsdl(xml: string): ParsedWsdl {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@',
    removeNSPrefix: true,
    parseTagValue: false,
    parseAttributeValue: false,
    textNodeName: '#text',
    isArray: (name) => ['simpleType', 'complexType', 'element', 'enumeration', 'message', 'operation', 'part'].includes(name),
  });

  const doc = parser.parse(xml) as Record<string, unknown>;
  const definitions = doc['definitions'] as Record<string, unknown>;
  const types = definitions['types'] as Record<string, unknown>;
  const schema = types['schema'] as Record<string, unknown>;

  // --- Simple types (enums) ---
  const enums: EnumType[] = [];
  const enumNames = new Set<string>();
  for (const st of asArray(schema['simpleType'])) {
    const rawName = attr(st, 'name');
    if (!rawName) continue;
    const name = sanitizeIdent(rawName);
    const restriction = st['restriction'] as Record<string, unknown> | undefined;
    if (!restriction) continue;
    const enumerations = asArray(restriction['enumeration']);
    if (enumerations.length === 0) continue;
    const values = enumerations.map((e) => ({ value: String(attr(e, 'value') ?? ''), doc: extractDoc(e) }));
    enums.push({ name, values, doc: extractDoc(st) });
    enumNames.add(name);
  }

  // --- Complex types ---
  // Two passes: collect raw nodes first so complexContent/extension bases can
  // be resolved regardless of declaration order.
  const rawComplexTypes = new Map<string, Record<string, unknown>>();
  for (const ct of asArray(schema['complexType'])) {
    const rawName = attr(ct, 'name');
    if (!rawName) continue;
    rawComplexTypes.set(rawName, ct);
  }

  const complexTypes: ComplexTypeDef[] = [];
  const complexTypeMap = new Map<string, ComplexTypeDef>();
  for (const [rawName, ct] of rawComplexTypes) {
    const name = sanitizeIdent(rawName);
    const fields = extractFields(ct, enumNames, rawComplexTypes);
    const def: ComplexTypeDef = { name, fields, doc: extractDoc(ct) };
    complexTypes.push(def);
    complexTypeMap.set(name, def);
  }

  // --- Elements (input/output wrappers) ---
  const inputElements = new Map<string, InputElementDef>();
  const outputElements = new Map<string, OutputElementDef>();

  for (const el of asArray(schema['element'])) {
    const rawElName = attr(el, 'name');
    if (!rawElName) continue;
    const name = rawElName;

    const typeRef = attr(el, 'type');
    if (typeRef) {
      const typeName = sanitizeIdent(stripNs(typeRef));
      outputElements.set(name, { name, typeRef: typeName });
    } else {
      const ctRaw = el['complexType'];
      const ct = Array.isArray(ctRaw) ? (ctRaw[0] as Record<string, unknown>) : (ctRaw as Record<string, unknown> | undefined);
      const fields = ct ? extractFields(ct, enumNames, rawComplexTypes) : [];
      inputElements.set(name, { name, fields });
    }
  }

  // --- Messages ---
  const messageToElement = new Map<string, string>();
  for (const msg of asArray(definitions['message'])) {
    const msgName = attr(msg, 'name');
    if (!msgName) continue;
    for (const part of asArray(msg['part'])) {
      const elementRef = attr(part, 'element');
      if (elementRef) {
        messageToElement.set(msgName, stripNs(elementRef));
      }
    }
  }

  // --- PortType operations (first portType only) ---
  const portTypeRaw = definitions['portType'];
  const portType = Array.isArray(portTypeRaw) ? portTypeRaw[0] : portTypeRaw;
  const operations: OperationDef[] = [];
  const skippedOperations: string[] = [];

  for (const op of asArray((portType as Record<string, unknown>)?.['operation'])) {
    const opName = attr(op, 'name');
    if (!opName) continue;

    const inputMsgRef = stripNs(attr((op as Record<string, unknown>)['input'] as Record<string, unknown>, 'message') ?? '');
    const outputMsgRef = stripNs(attr((op as Record<string, unknown>)['output'] as Record<string, unknown>, 'message') ?? '');

    const inputElementName = messageToElement.get(inputMsgRef) ?? opName;
    const outputElementName = messageToElement.get(outputMsgRef);
    if (!outputElementName) {
      skippedOperations.push(opName);
      continue;
    }

    const inputEl = inputElements.get(inputElementName) ?? { name: inputElementName, fields: [] };
    let outputEl = outputElements.get(outputElementName);
    if (!outputEl) {
      // Some response wrappers are declared with an inline complexType instead of a
      // type="tns:..." ref, so they were parsed into inputElements. Synthesize a named
      // complexType from those fields so the output pipeline can resolve them.
      const inlineEl = inputElements.get(outputElementName);
      if (inlineEl) {
        const synthName = sanitizeIdent(outputElementName);
        if (!complexTypeMap.has(synthName)) {
          const def: ComplexTypeDef = { name: synthName, fields: inlineEl.fields };
          complexTypes.push(def);
          complexTypeMap.set(synthName, def);
        }
        outputEl = { name: outputElementName, typeRef: synthName };
      }
    }
    if (!outputEl) {
      skippedOperations.push(opName);
      continue;
    }

    operations.push({
      name: opName,
      inputElement: inputEl,
      outputElement: outputEl,
      outputTsType: outputEl.typeRef,
      doc: extractDoc(op as Record<string, unknown>),
    });
  }

  return { enums, complexTypes, inputElements, outputElements, operations, skippedOperations };
}

function extractFields(
  ct: Record<string, unknown>,
  enumNames: Set<string>,
  ctByRawName: Map<string, Record<string, unknown>>,
  seen: Set<string> = new Set(),
): FieldDef[] {
  // complexContent/extension: inherited base fields come first (XSD order),
  // then the extension's own sequence.
  const cc = ct['complexContent'] as Record<string, unknown> | undefined;
  if (cc) {
    const extRaw = cc['extension'];
    const ext = (Array.isArray(extRaw) ? extRaw[0] : extRaw) as Record<string, unknown> | undefined;
    if (!ext) return [];
    const fields: FieldDef[] = [];
    const baseName = stripNs(attr(ext, 'base') ?? '');
    if (baseName && !seen.has(baseName)) {
      seen.add(baseName);
      const baseCt = ctByRawName.get(baseName);
      if (baseCt) fields.push(...extractFields(baseCt, enumNames, ctByRawName, seen));
    }
    fields.push(...extractSequenceFields(ext));
    return fields;
  }

  return extractSequenceFields(ct);
}

function extractSequenceFields(ct: Record<string, unknown>): FieldDef[] {
  const sequence = ct['sequence'] as Record<string, unknown> | undefined;
  if (!sequence) return [];

  const fields: FieldDef[] = [];
  for (const el of asArray(sequence['element'])) {
    const rawName = attr(el, 'name');
    const rawType = attr(el, 'type');
    if (!rawName || !rawType) continue;

    fields.push({
      name: sanitizeIdent(rawName),
      xmlName: rawName,
      tsType: wsdlTypeToTs(rawType),
      wsdlType: sanitizeIdent(stripNs(rawType)),
      optional: attr(el, 'minOccurs') === '0',
      array: attr(el, 'maxOccurs') === 'unbounded',
      doc: extractDoc(el),
    });
  }
  return fields;
}

function extractDoc(node: Record<string, unknown>): string | undefined {
  // Schema nodes wrap docs in <annotation><documentation>; WSDL portType
  // operations carry a bare <documentation> child instead.
  const annotation = node['annotation'] as Record<string, unknown> | undefined;
  const documentation = annotation ? annotation['documentation'] : node['documentation'];
  if (!documentation) return undefined;
  const text =
    typeof documentation === 'string'
      ? documentation
      : (((documentation as Record<string, unknown>)?.['#text'] as string | undefined) ?? '');
  return text.trim().replace(/\s+/g, ' ') || undefined;
}

function attr(node: unknown, name: string): string | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const val = (node as Record<string, unknown>)[`@${name}`];
  return val !== undefined ? String(val) : undefined;
}

function asArray(val: unknown): Record<string, unknown>[] {
  if (!val) return [];
  if (Array.isArray(val)) return val as Record<string, unknown>[];
  return [val as Record<string, unknown>];
}

export function isUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}

export async function loadWsdl(source: string): Promise<string> {
  return isUrl(source) ? fetchText(source) : fs.readFileSync(source, 'utf-8');
}

function fetchText(url: string, redirectCount = 0): Promise<string> {
  if (redirectCount > 5) {
    return Promise.reject(new Error(`Too many redirects while fetching ${url}`));
  }

  const parsedUrl = new URL(url);
  const transport = parsedUrl.protocol === 'http:' ? http : https;

  return new Promise((resolve, reject) => {
    const req = transport.get(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        protocol: parsedUrl.protocol,
        rejectUnauthorized: false,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const location = res.headers.location;

        if (statusCode >= 300 && statusCode < 400 && location) {
          res.resume();
          resolve(fetchText(new URL(location, url).toString(), redirectCount + 1));
          return;
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          reject(new Error(`Failed to fetch WSDL: HTTP ${statusCode}`));
          return;
        }

        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve(body);
        });
      },
    );

    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy(new Error(`Timed out fetching WSDL from ${url}`));
    });
  });
}
