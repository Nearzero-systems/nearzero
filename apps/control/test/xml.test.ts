import { describe, expect, test } from "bun:test";
import { canonicalize, parseXml, XmlError } from "../src/company-sign-in/sso/xml.ts";

/** The XML reader and canonicalization behind SAML (spec 49.4). */

const refused = (xml: string | Uint8Array) => {
  try {
    parseXml(xml);
  } catch (error) {
    if (error instanceof XmlError) return error.message;
    throw error;
  }
  return null;
};

describe("reading", () => {
  test("names, namespaces, references and line ends", () => {
    const root = parseXml(
      `<?xml version="1.0" encoding="UTF-8"?>\r\n<a:r xmlns:a="urn:a" xmlns="urn:d" a:x="1&#10;2\t3" y='&lt;"'>one\r\ntwo&amp;&#x41;<e/></a:r>\n`,
    );
    expect([root.prefix, root.local, root.ns]).toEqual(["a", "r", "urn:a"]);
    expect(root.attributes.map(({ ns, local, value }) => [ns, local, value])).toEqual([
      ["urn:a", "x", "1\n2 3"],
      ["", "y", '<"'],
    ]);
    expect(root.children[0]).toBe("one\ntwo&A");
    expect(root.children[1]).toMatchObject({ local: "e", ns: "urn:d" });
  });

  test("everything SAML attacks are made of is refused", () => {
    for (const xml of [
      `<!DOCTYPE r [<!ENTITY a "b">]><r>&a;</r>`,
      "<r>&a;</r>",
      "<r>admin@corp.example<!-- -->.evil.example</r>",
      "<!-- before --><r/>",
      "<r><?php echo 1 ?></r>",
      "<r><![CDATA[x]]></r>",
    ]) {
      expect([xml, refused(xml)]).toEqual([xml, expect.stringMatching(/accepted/)]);
    }
  });

  test("what isn't well formed is refused", () => {
    for (const xml of [
      "",
      "text",
      "<r>",
      "<r></s>",
      "<r/><r/>",
      "<r/>more",
      "<r a='1' a='2'/>",
      `<r xmlns:a="u" xmlns:b="u" a:x="1" b:x="2"/>`,
      "<a:r/>",
      "<r a:x='1'/>",
      "<r a=1/>",
      "<r a='1'b='2'/>",
      "<r a='<'/>",
      "<r>& </r>",
      "<r>&#0;</r>",
      "<r>]]></r>",
      `<r xmlns:xml="urn:x"/>`,
      `<r xmlns:a=""/>`,
      `<?xml version="1.1"?><r/>`,
      `<?xml version="1.0" encoding="ISO-8859-1"?><r/>`,
      "<r>\u0001</r>",
      `${"<r>".repeat(101)}${"</r>".repeat(101)}`,
    ]) {
      expect([xml, refused(xml)]).toEqual([xml, expect.any(String)]);
    }
    expect(refused(new Uint8Array([0x3c, 0x72, 0x3e, 0xff, 0x3c, 0x2f, 0x72, 0x3e]))).toMatch(
      /UTF-8/,
    );
    expect(refused(`<r>${"x".repeat(512 * 1024)}</r>`)).toMatch(/512 KB/);
  });
});

describe("exclusive canonicalization", () => {
  test("the examples in the specification (xml-exc-c14n, 2.2)", () => {
    const first = parseXml(
      `<n0:local xmlns:n0="http://foobar.org" xmlns:n3="ftp://example.org"><n1:elem2 xmlns:n1="http://example.net" xml:lang="en"><n3:stuff xmlns:n3="ftp://example.org"/></n1:elem2></n0:local>`,
    );
    const second = parseXml(
      `<n2:pdu xmlns:n1="http://example.com" xmlns:n2="http://foo.example" xml:lang="fr" xml:space="retain"><n1:elem2 xmlns:n1="http://example.net" xml:lang="en"><n3:stuff xmlns:n3="ftp://example.org"/></n1:elem2></n2:pdu>`,
    );
    const expected = `<n1:elem2 xmlns:n1="http://example.net" xml:lang="en"><n3:stuff xmlns:n3="ftp://example.org"></n3:stuff></n1:elem2>`;
    for (const root of [first, second]) {
      const child = root.children[0];
      if (typeof child !== "object") throw new Error("no child");
      expect(canonicalize(child)).toBe(expected);
    }
  });

  test("namespaces are written where they are used, once, and in order", () => {
    const root = parseXml(
      `<r xmlns="urn:d" xmlns:b="urn:b" xmlns:a="urn:a" xmlns:unused="urn:u"><b:x a:z="1" b:y="2" c="3"><b:y/></b:x><p xmlns=""><q/></p></r>`,
    );
    expect(canonicalize(root)).toBe(
      `<r xmlns="urn:d"><b:x xmlns:a="urn:a" xmlns:b="urn:b" c="3" a:z="1" b:y="2"><b:y></b:y></b:x><p xmlns=""><q></q></p></r>`,
    );
    expect(canonicalize(root, { inclusivePrefixes: ["unused"] })).toStartWith(
      `<r xmlns="urn:d" xmlns:unused="urn:u">`,
    );
  });

  test("text and attributes are escaped as the specification says", () => {
    const root = parseXml(`<r a="&#9;&#10;&#13;&quot;&lt;&gt;&amp;">&#13;&lt;&gt;&amp;"\t</r>`);
    expect(canonicalize(root)).toBe(
      `<r a="&#x9;&#xA;&#xD;&quot;&lt;>&amp;">&#xD;&lt;&gt;&amp;"\t</r>`,
    );
  });
});
