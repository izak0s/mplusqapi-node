import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { diffWsdl, formatDiffMarkdown } from '../scripts/diff-wsdl';

function makeWsdl(opts: { types?: string; messages?: string; operations?: string } = {}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://schemas.xmlsoap.org/wsdl/"
             xmlns:xsd="http://www.w3.org/2001/XMLSchema"
             xmlns:tns="urn:mplusqapi"
             targetNamespace="urn:mplusqapi">
  <types>
    <xsd:schema targetNamespace="urn:mplusqapi">
      <xsd:simpleType name="OrderStatus">
        <xsd:restriction base="xsd:string">
          <xsd:enumeration value="OPEN"/>
          <xsd:enumeration value="CLOSED"/>
        </xsd:restriction>
      </xsd:simpleType>
      <xsd:complexType name="Order">
        <xsd:sequence>
          <xsd:element name="orderId" type="xsd:string" minOccurs="1"/>
          <xsd:element name="note" type="xsd:string" minOccurs="0"/>
        </xsd:sequence>
      </xsd:complexType>
      <xsd:element name="getOrder">
        <xsd:complexType>
          <xsd:sequence>
            <xsd:element name="orderId" type="xsd:string" minOccurs="1"/>
          </xsd:sequence>
        </xsd:complexType>
      </xsd:element>
      <xsd:complexType name="GetOrderResponse">
        <xsd:sequence>
          <xsd:element name="order" type="tns:Order" minOccurs="0"/>
        </xsd:sequence>
      </xsd:complexType>
      <xsd:element name="getOrderResponse" type="tns:GetOrderResponse"/>
      ${opts.types ?? ''}
    </xsd:schema>
  </types>
  <message name="getOrderRequest"><part name="parameters" element="tns:getOrder"/></message>
  <message name="getOrderResponse"><part name="parameters" element="tns:getOrderResponse"/></message>
  ${opts.messages ?? ''}
  <portType name="MplusPort">
    <operation name="getOrder">
      <input message="tns:getOrderRequest"/>
      <output message="tns:getOrderResponse"/>
    </operation>
    ${opts.operations ?? ''}
  </portType>
</definitions>`;
}

test('identical WSDL classifies as unchanged', () => {
  const wsdl = makeWsdl();
  const diff = diffWsdl(wsdl, wsdl);
  assert.equal(diff.verdict, 'unchanged');
  assert.match(formatDiffMarkdown(diff), /No public API changes/);
});

test('adding an operation, optional field, and enum value classifies as additive', () => {
  const before = makeWsdl();
  const after = makeWsdl({
    types: `
      <xsd:element name="ping"><xsd:complexType><xsd:sequence/></xsd:complexType></xsd:element>
      <xsd:complexType name="PingResponse"><xsd:sequence><xsd:element name="ok" type="xsd:boolean"/></xsd:sequence></xsd:complexType>
      <xsd:element name="pingResponse" type="tns:PingResponse"/>`,
    messages: `
      <message name="pingRequest"><part name="parameters" element="tns:ping"/></message>
      <message name="pingResponse"><part name="parameters" element="tns:pingResponse"/></message>`,
    operations: `
      <operation name="ping">
        <input message="tns:pingRequest"/>
        <output message="tns:pingResponse"/>
      </operation>`,
  })
    .replace('<xsd:enumeration value="CLOSED"/>', '<xsd:enumeration value="CLOSED"/><xsd:enumeration value="CANCELLED"/>')
    .replace(
      '<xsd:element name="note" type="xsd:string" minOccurs="0"/>',
      '<xsd:element name="note" type="xsd:string" minOccurs="0"/><xsd:element name="tag" type="xsd:string" minOccurs="0"/>',
    );

  const diff = diffWsdl(before, after);
  assert.equal(diff.verdict, 'additive');
  assert.deepEqual(
    diff.addedOperations.map((o) => o.name),
    ['ping'],
  );
  assert.deepEqual(diff.changedEnums, [{ name: 'OrderStatus', added: ['CANCELLED'], removed: [] }]);
  assert.equal(diff.changedTypes[0].name, 'Order');
  assert.equal(diff.changedTypes[0].breaking, false);

  const md = formatDiffMarkdown(diff);
  assert.match(md, /### Operations/);
  assert.match(md, /🟢 `ping\(\)` → `PingResponse`/);
  assert.match(md, /🟡 `OrderStatus`: \+`CANCELLED`/);
  assert.doesNotMatch(md, /Breaking changes/);
});

test('removing an operation, enum value, or changing field type classifies as breaking', () => {
  const before = makeWsdl();
  const after = before
    .replace('<xsd:enumeration value="CLOSED"/>', '')
    .replace(
      '<xsd:element name="orderId" type="xsd:string" minOccurs="1"/>',
      '<xsd:element name="orderId" type="xsd:long" minOccurs="1"/>',
    );

  const diff = diffWsdl(before, after);
  assert.equal(diff.verdict, 'breaking');
  assert.ok(diff.breakingReasons.some((r) => r.includes('OrderStatus') && r.includes('CLOSED')));
  assert.ok(diff.breakingReasons.some((r) => r.includes('Order') && r.includes('orderId')));

  const md = formatDiffMarkdown(diff);
  assert.match(md, /### ⚠️ Breaking changes/);
});

test('adding a required input param classifies as breaking; optional param is additive', () => {
  const before = makeWsdl();
  const withOptional = before
    .replace(
      '<xsd:element name="orderId" type="xsd:string" minOccurs="1"/>',
      '<xsd:element name="orderId" type="xsd:string" minOccurs="1"/>',
    )
    .replace(
      `<xsd:element name="getOrder">
        <xsd:complexType>
          <xsd:sequence>
            <xsd:element name="orderId" type="xsd:string" minOccurs="1"/>`,
      `<xsd:element name="getOrder">
        <xsd:complexType>
          <xsd:sequence>
            <xsd:element name="orderId" type="xsd:string" minOccurs="1"/>
            <xsd:element name="includeLines" type="xsd:boolean" minOccurs="0"/>`,
    );
  assert.equal(diffWsdl(before, withOptional).verdict, 'additive');

  const withRequired = withOptional.replace('minOccurs="0"/>', 'minOccurs="1"/>');
  assert.equal(diffWsdl(before, withRequired).verdict, 'breaking');
});

test('formatDiffMarkdown respects maxChars truncation', () => {
  const before = makeWsdl();
  const after = before.replace('<xsd:enumeration value="CLOSED"/>', '');
  const md = formatDiffMarkdown(diffWsdl(before, after), 60);
  assert.ok(md.length <= 80);
  assert.match(md, /truncated/);
});

test('complex field optionality on top-level response types matches emitted TS surface', () => {
  const before = makeWsdl();
  // GetOrderResponse.order is already emitted optional in TS regardless of minOccurs
  const after = before.replace(
    '<xsd:element name="order" type="tns:Order" minOccurs="0"/>',
    '<xsd:element name="order" type="tns:Order" minOccurs="1"/>',
  );
  assert.equal(diffWsdl(before, after).verdict, 'unchanged');
});
