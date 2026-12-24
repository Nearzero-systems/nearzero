import {
  constants,
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import { inflateRawSync } from "node:zlib";
import {
  attributeOf,
  canonicalize,
  onlyChild,
  parseXml,
  textOf,
  type XmlElement,
} from "../../src/company-sign-in/sso/xml.ts";

/**
 * Identity providers for tests: one that speaks OpenID Connect over the harness's fake network
 * and one that signs SAML answers. Keys and certificates are made on the spot, so none is stored.
 */

// ---- A self-signed certificate, written by hand (there is no Node API to make one)

function der(tag: number, ...parts: (Buffer | number[])[]): Buffer {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)));
  const size =
    body.length < 128
      ? [body.length]
      : body.length < 256
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const oid = (...bytes: number[]) => der(0x06, bytes);
const utcTime = (at: Date) =>
  der(0x17, Buffer.from(`${at.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`, "ascii"));

export function certificateFor(
  keys: { publicKey: KeyObject; privateKey: KeyObject },
  options: { from?: Date; until?: Date; name?: string } = {},
): X509Certificate {
  const algorithm = der(0x30, oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b), [5, 0]);
  const name = der(
    0x30,
    der(
      0x31,
      der(0x30, oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(options.name ?? "Test provider"))),
    ),
  );
  const day = 24 * 60 * 60 * 1000;
  const body = der(
    0x30,
    der(0xa0, der(0x02, [2])),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    algorithm,
    name,
    der(
      0x30,
      utcTime(options.from ?? new Date(Date.now() - day)),
      utcTime(options.until ?? new Date(Date.now() + 365 * day)),
    ),
    name,
    keys.publicKey.export({ format: "der", type: "spki" }),
  );
  const signature = sign("sha256", body, keys.privateKey);
  return new X509Certificate(der(0x30, body, algorithm, der(0x03, [0], signature)));
}

export function rsaKeys(bits = 2048) {
  return generateKeyPairSync("rsa", { modulusLength: bits });
}

// ---- OpenID Connect

export interface OidcPerson {
  sub: string;
  email?: string;
  [claim: string]: unknown;
}

export class OidcTestProvider {
  issuer = "https://id.example.com";
  readonly clientId = "nearzero-client";
  readonly clientSecret = "client secret/with+signs";
  keys = rsaKeys();
  kid = "key-1";
  /** Who is signed in there. */
  person: OidcPerson = { sub: "sub-maya", email: "maya@corp.example", name: "Maya Chen" };
  /** What /userinfo says; the person's claims when null. */
  userinfo: Record<string, unknown> | null = null;
  /** Changes to the next tokens. */
  claims: Record<string, unknown> = {};
  header: Record<string, unknown> = {};
  signWith: ((data: Buffer) => Buffer) | null = null;
  metadata: Record<string, unknown> = {};
  down = false;
  readonly calls: string[] = [];
  readonly #id = randomBytes(6).toString("hex");
  readonly #codes = new Map<string, URLSearchParams>();

  readonly http = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    this.calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (this.down) throw new TypeError("fetch failed");
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        // An address of its own, since keys are kept for an hour by address.
        jwks_uri: `${this.issuer}/keys?of=${this.#id}`,
        userinfo_endpoint: `${this.issuer}/userinfo`,
        ...this.metadata,
      });
    }
    if (url.pathname === "/keys") {
      const jwk = this.keys.publicKey.export({ format: "jwk" });
      return Response.json({ keys: [{ ...jwk, kid: this.kid, use: "sig", alg: "RS256" }] });
    }
    if (url.pathname === "/token") return this.#token(init);
    if (url.pathname === "/userinfo") return Response.json(this.userinfo ?? this.person);
    return new Response("Not found", { status: 404 });
  };

  /** What the browser does at the provider: signs in and is sent back with a code. */
  approve(authorizationUrl: string): string {
    const asked = new URL(authorizationUrl).searchParams;
    const code = randomBytes(12).toString("hex");
    this.#codes.set(code, new URLSearchParams(asked.toString()));
    const back = new URL(asked.get("redirect_uri") as string);
    back.searchParams.set("code", code);
    back.searchParams.set("state", asked.get("state") as string);
    return `${back.pathname.replace("/api/v1", "")}${back.search}`;
  }

  async #token(init?: RequestInit): Promise<Response> {
    const form = new URLSearchParams(String(init?.body));
    const asked = this.#codes.get(form.get("code") ?? "");
    this.#codes.delete(form.get("code") ?? "");
    const basic = new Headers(init?.headers).get("authorization")?.replace(/^Basic /, "") ?? "";
    const [id, secret] = Buffer.from(basic, "base64")
      .toString()
      .split(":")
      .map((item) => decodeURIComponent(item.replaceAll("+", " ")));
    const challenge = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      (id ?? form.get("client_id")) !== this.clientId ||
      (secret ?? form.get("client_secret")) !== this.clientSecret
    ) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }
    if (
      !asked ||
      asked.get("code_challenge") !== challenge ||
      asked.get("redirect_uri") !== form.get("redirect_uri")
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return Response.json({
      token_type: "Bearer",
      access_token: "access-token",
      id_token: this.idToken(asked.get("nonce") ?? ""),
    });
  }

  idToken(nonce: string): string {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const data = `${encode({ alg: "RS256", kid: this.kid, ...this.header })}.${encode({
      iss: this.issuer,
      aud: this.clientId,
      iat: now,
      exp: now + 300,
      nonce,
      ...this.person,
      ...this.claims,
    })}`;
    const bytes = Buffer.from(data, "ascii");
    const signature = this.signWith?.(bytes) ?? sign("sha256", bytes, this.keys.privateKey);
    return `${data}.${signature.toString("base64url")}`;
  }
}

// ---- SAML

const DS = "http://www.w3.org/2000/09/xmldsig#";
const SAMLP = "urn:oasis:names:tc:SAML:2.0:protocol";
const EXC = "http://www.w3.org/2001/10/xml-exc-c14n#";

export interface SamlOptions {
  subject?: string;
  format?: string;
  attributes?: Record<string, string>;
  sign?: "assertion" | "response" | "none";
  issuer?: string;
  audience?: string;
  recipient?: string;
  destination?: string;
  inResponseTo?: string | null;
  confirmedRequest?: string;
  notBefore?: number;
  notOnOrAfter?: number;
  status?: string;
  signatureMethod?: string;
  digestMethod?: string;
  /** Changes the document after it was signed. */
  after?: (xml: string) => string;
  /** Changes it before. */
  before?: (xml: string) => string;
}

export class SamlTestProvider {
  readonly entityId = "https://saml.example.com/entity";
  readonly signInUrl = "https://saml.example.com/sso";
  keys = rsaKeys();
  certificate = certificateFor(this.keys);

  metadata(): string {
    return `<?xml version="1.0"?>
<!-- made by the test provider -->
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${this.entityId}">
  <IDPSSODescriptor protocolSupportEnumeration="${SAMLP}">
    <KeyDescriptor use="signing"><KeyInfo xmlns="${DS}"><X509Data><X509Certificate>
      ${this.certificate.raw.toString("base64")}
    </X509Certificate></X509Data></KeyInfo></KeyDescriptor>
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${this.signInUrl}/post"/>
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${this.signInUrl}"/>
  </IDPSSODescriptor>
</EntityDescriptor>`;
  }

  /** The request in the address the browser was sent to. */
  request(address: string): { id: string; acsUrl: string; issuer: string } {
    const url = new URL(address);
    const raw = Buffer.from(url.searchParams.get("SAMLRequest") as string, "base64");
    const xml = parseXml(inflateRawSync(raw));
    const issuer = onlyChild(xml, "urn:oasis:names:tc:SAML:2.0:assertion", "Issuer") as XmlElement;
    return {
      id: attributeOf(xml, "ID") as string,
      acsUrl: attributeOf(xml, "AssertionConsumerServiceURL") as string,
      issuer: textOf(issuer),
    };
  }

  /** The base64 answer the browser posts. */
  answer(
    request: { id: string; acsUrl: string; issuer: string },
    options: SamlOptions = {},
  ): string {
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const inResponseTo = options.inResponseTo === undefined ? request.id : options.inResponseTo;
    const id = `_${randomBytes(10).toString("hex")}`;
    const attributes = Object.entries(
      options.attributes ?? { email: "maya@corp.example", firstName: "Maya", lastName: "Chen" },
    )
      .map(
        ([name, value]) =>
          `<saml:Attribute Name="${name}"><saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">${value}</saml:AttributeValue></saml:Attribute>`,
      )
      .join("");
    const until = at(options.notOnOrAfter ?? 300_000);
    let xml =
      `<samlp:Response xmlns:samlp="${SAMLP}" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${id}" Version="2.0" IssueInstant="${at(0)}"` +
      ` Destination="${options.destination ?? request.acsUrl}"${inResponseTo === null ? "" : ` InResponseTo="${inResponseTo}"`}>\n` +
      `  <saml:Issuer>${this.entityId}</saml:Issuer>\n` +
      `  <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:${options.status ?? "Success"}"/></samlp:Status>\n` +
      `  <saml:Assertion ID="${id}" Version="2.0" IssueInstant="${at(0)}">\n` +
      `    <saml:Issuer>${options.issuer ?? this.entityId}</saml:Issuer>\n` +
      `    <saml:Subject><saml:NameID Format="${options.format ?? "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"}">${options.subject ?? "maya-id"}</saml:NameID>` +
      `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${until}" Recipient="${options.recipient ?? request.acsUrl}" InResponseTo="${options.confirmedRequest ?? request.id}"/></saml:SubjectConfirmation></saml:Subject>\n` +
      `    <saml:Conditions NotBefore="${at(options.notBefore ?? -60_000)}" NotOnOrAfter="${until}"><saml:AudienceRestriction><saml:Audience>${options.audience ?? request.issuer}</saml:Audience></saml:AudienceRestriction></saml:Conditions>\n` +
      `    <saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>\n` +
      `    <saml:AttributeStatement>${attributes}</saml:AttributeStatement>\n` +
      `  </saml:Assertion>\n</samlp:Response>`;
    xml = options.before?.(xml) ?? xml;
    if (options.sign !== "none") {
      xml = this.signed(xml, options.sign === "response" ? "Response" : "Assertion", options);
    }
    xml = options.after?.(xml) ?? xml;
    return Buffer.from(xml, "utf8").toString("base64");
  }

  /** Signs the element with this name and puts the signature after its issuer. */
  signed(xml: string, local: string, options: SamlOptions = {}): string {
    const root = parseXml(xml);
    const find = (element: XmlElement): XmlElement | null => {
      if (element.local === local) return element;
      for (const child of element.children) {
        const found = typeof child === "string" ? null : find(child);
        if (found) return found;
      }
      return null;
    };
    const target = find(root) as XmlElement;
    const id = attributeOf(target, "ID") as string;
    const digest = createHash("sha256").update(canonicalize(target)).digest("base64");
    const info =
      `<ds:SignedInfo xmlns:ds="${DS}"><ds:CanonicalizationMethod Algorithm="${EXC}"/>` +
      `<ds:SignatureMethod Algorithm="${options.signatureMethod ?? "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"}"/>` +
      `<ds:Reference URI="#${id}"><ds:Transforms><ds:Transform Algorithm="${DS}enveloped-signature"/><ds:Transform Algorithm="${EXC}"/></ds:Transforms>` +
      `<ds:DigestMethod Algorithm="${options.digestMethod ?? "http://www.w3.org/2001/04/xmlenc#sha256"}"/><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const value = sign("sha256", Buffer.from(canonicalize(parseXml(info))), {
      key: this.keys.privateKey,
      padding: constants.RSA_PKCS1_PADDING,
    }).toString("base64");
    const signature = `<ds:Signature xmlns:ds="${DS}">${info.replace(` xmlns:ds="${DS}"`, "")}<ds:SignatureValue>${value}</ds:SignatureValue></ds:Signature>`;
    const at = xml.indexOf("</saml:Issuer>", xml.indexOf(`ID="${id}"`)) + "</saml:Issuer>".length;
    return xml.slice(0, at) + signature + xml.slice(at);
  }
}
