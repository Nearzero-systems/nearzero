import type { X509Certificate } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { readEmail, readNames, type SignInIdentity } from "./facts.ts";
import {
  attributeOf,
  childrenOf,
  everyElement,
  isElement,
  onlyChild,
  parseXml,
  textOf,
  type XmlElement,
  XmlError,
} from "./xml.ts";
import { checkDocument, DS, readCertificate, signedElement } from "./xml-signature.ts";

/**
 * SAML 2.0 as a service provider (spec 49.4): requests sent with a redirect, answers posted back.
 * Encrypted assertions, SHA-1 and sign-ins the provider starts on its own aren't accepted, and
 * each refusal says what to change there.
 */

const SAMLP = "urn:oasis:names:tc:SAML:2.0:protocol";
const SAML = "urn:oasis:names:tc:SAML:2.0:assertion";
const METADATA = "urn:oasis:names:tc:SAML:2.0:metadata";
const REDIRECT_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
const POST_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";
const SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success";
const BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
const TRANSIENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient";
const EMAIL_FORMAT = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
/** How far the two servers' clocks may be apart. */
export const CLOCK_SKEW_MS = 3 * 60 * 1000;

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

// ---- What we send

export interface ServiceProvider {
  /** Our name at the provider, which is also where our metadata is. */
  entityId: string;
  acsUrl: string;
}

/** The provider's sign-in address with a request for it. */
export function requestUrl(input: {
  requestId: string;
  signInUrl: string;
  provider: ServiceProvider;
  now: number;
}): string {
  const { requestId, signInUrl, provider, now } = input;
  const xml =
    `<samlp:AuthnRequest xmlns:samlp="${SAMLP}" xmlns:saml="${SAML}" ID="${requestId}" Version="2.0"` +
    ` IssueInstant="${new Date(now).toISOString()}" Destination="${escapeXml(signInUrl)}"` +
    ` AssertionConsumerServiceURL="${escapeXml(provider.acsUrl)}" ProtocolBinding="${POST_BINDING}">` +
    `<saml:Issuer>${escapeXml(provider.entityId)}</saml:Issuer></samlp:AuthnRequest>`;
  const url = new URL(signInUrl);
  url.searchParams.set("SAMLRequest", deflateRawSync(Buffer.from(xml, "utf8")).toString("base64"));
  return url.toString();
}

/** Our metadata, which most providers can read instead of typed fields. */
export function serviceProviderMetadata(provider: ServiceProvider): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<md:EntityDescriptor xmlns:md="${METADATA}" entityID="${escapeXml(provider.entityId)}">\n` +
    `  <md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="${SAMLP}">\n` +
    `    <md:NameIDFormat>${EMAIL_FORMAT}</md:NameIDFormat>\n` +
    `    <md:AssertionConsumerService Binding="${POST_BINDING}" Location="${escapeXml(provider.acsUrl)}" index="0" isDefault="true"/>\n` +
    `  </md:SPSSODescriptor>\n` +
    `</md:EntityDescriptor>\n`
  );
}

// ---- What the provider answers

export interface SamlAnswer {
  requestId: string;
  identity: SignInIdentity;
}

const EMAIL_NAMES = [
  "email",
  "mail",
  "emailaddress",
  "email_address",
  "user.email",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
  "urn:oid:1.2.840.113549.1.9.1",
];
const FIRST_NAMES = [
  "firstname",
  "first_name",
  "givenname",
  "user.firstname",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  "urn:oid:2.5.4.42",
];
const LAST_NAMES = [
  "lastname",
  "last_name",
  "surname",
  "sn",
  "user.lastname",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
  "urn:oid:2.5.4.4",
];
const FULL_NAMES = [
  "displayname",
  "name",
  "fullname",
  "cn",
  "http://schemas.microsoft.com/identity/claims/displayname",
  "urn:oid:2.16.840.1.113730.3.1.241",
];

function time(value: string | null, what: string): number | null {
  if (value === null) return null;
  const at = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
  if (Number.isNaN(at)) throw new XmlError(`The assertion's ${what} isn't a time.`);
  return at;
}

function checkWindow(element: XmlElement, now: number, needsEnd: boolean): void {
  const from = time(attributeOf(element, "NotBefore"), "NotBefore");
  const until = time(attributeOf(element, "NotOnOrAfter"), "NotOnOrAfter");
  if (from !== null && now + CLOCK_SKEW_MS < from) {
    throw new XmlError(
      "The assertion isn't valid yet. Check the clocks of this server and the identity provider.",
    );
  }
  if (until === null && needsEnd) throw new XmlError("The assertion doesn't say when it ends.");
  if (until !== null && now - CLOCK_SKEW_MS >= until) {
    throw new XmlError(
      "The assertion has expired. Check the clocks of this server and the identity provider.",
    );
  }
}

/** Every attribute's first value, by its name and friendly name, in lowercase. */
function attributesIn(assertion: XmlElement): Map<string, string> {
  const found = new Map<string, string>();
  for (const statement of childrenOf(assertion, SAML, "AttributeStatement")) {
    for (const attribute of childrenOf(statement, SAML, "Attribute")) {
      const value = childrenOf(attribute, SAML, "AttributeValue")[0];
      if (!value || value.children.some((child) => typeof child !== "string")) continue;
      for (const key of ["Name", "FriendlyName"]) {
        const name = attributeOf(attribute, key)?.trim().toLowerCase();
        if (name && !found.has(name)) found.set(name, textOf(value));
      }
    }
  }
  return found;
}

/** The request an answer says it is for, before anything is checked: only to find the sign-in. */
export function claimedRequestId(root: XmlElement): string | null {
  return attributeOf(root, "InResponseTo") || null;
}

export function readSamlMessage(encoded: string): XmlElement {
  const compact = encoded.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new XmlError("The answer isn't valid base64.");
  }
  return parseXml(Buffer.from(compact, "base64"));
}

/** Checks an answer in full. Throws XmlError with the reason, in the administrator's words. */
export function checkSamlResponse(
  root: XmlElement,
  input: {
    idpEntityId: string;
    certificates: readonly X509Certificate[];
    provider: ServiceProvider;
    /** The request it must answer; each is answered once. */
    requestId: string;
    now: number;
  },
): SamlAnswer {
  const { idpEntityId, certificates, provider, requestId, now } = input;
  if (!isElement(root, SAMLP, "Response")) throw new XmlError("This isn't a SAML response.");

  // What the message says about itself. Unsigned when only the assertion is signed, so these
  // checks can refuse a sign-in but never allow one.
  if (attributeOf(root, "Version") !== "2.0") throw new XmlError("The response isn't SAML 2.0.");
  const status = onlyChild(root, SAMLP, "Status");
  const code = status ? onlyChild(status, SAMLP, "StatusCode") : null;
  const statusUri = code ? attributeOf(code, "Value") : null;
  if (statusUri !== SUCCESS) {
    const message = status ? onlyChild(status, SAMLP, "StatusMessage") : null;
    const inner = code ? onlyChild(code, SAMLP, "StatusCode") : null;
    const word = (inner ? attributeOf(inner, "Value") : statusUri)?.split(":").at(-1);
    throw new XmlError(
      `The identity provider refused the sign-in: ${(message ? textOf(message) : "") || word || "no reason given"}`.slice(
        0,
        300,
      ),
    );
  }
  const destination = attributeOf(root, "Destination");
  if (destination && destination !== provider.acsUrl) {
    throw new XmlError(`The response is addressed to ${destination}, not ${provider.acsUrl}.`);
  }

  const assertions = [...everyElement(root)].filter(
    (element) => element.ns === SAML && element.local === "Assertion",
  );
  const encrypted = [...everyElement(root)].some(
    (element) => element.ns === SAML && element.local === "EncryptedAssertion",
  );
  if (encrypted) {
    throw new XmlError(
      "The assertion is encrypted. Turn assertion encryption off at your identity provider; the connection itself is already encrypted.",
    );
  }
  const [assertion] = assertions;
  if (!assertion || assertions.length !== 1 || assertion.parent !== root) {
    throw new XmlError("The response must hold exactly one assertion.");
  }
  checkDocument(root, [root, assertion]);

  // The response's own signature covers its assertion; without one the assertion's is needed.
  const responseSigned = onlyChild(root, DS, "Signature") !== null;
  const signed = signedElement(responseSigned ? root : assertion, certificates);
  const facts = responseSigned ? onlyChild(signed, SAML, "Assertion") : signed;
  if (!facts || !isElement(facts, SAML, "Assertion")) {
    throw new XmlError("The signed part holds no assertion.");
  }

  // From here on everything is read from the signed bytes.
  if (attributeOf(facts, "Version") !== "2.0") throw new XmlError("The assertion isn't SAML 2.0.");
  const issuer = onlyChild(facts, SAML, "Issuer");
  if (!issuer || textOf(issuer) !== idpEntityId) {
    throw new XmlError(
      `The assertion comes from ${issuer ? textOf(issuer) : "an unnamed issuer"}, not ${idpEntityId}.`,
    );
  }
  const conditions = onlyChild(facts, SAML, "Conditions");
  if (!conditions) throw new XmlError("The assertion has no conditions.");
  checkWindow(conditions, now, false);
  const audiences = childrenOf(conditions, SAML, "AudienceRestriction");
  if (audiences.length === 0) throw new XmlError("The assertion doesn't name its audience.");
  for (const restriction of audiences) {
    const names = childrenOf(restriction, SAML, "Audience").map(textOf);
    if (!names.includes(provider.entityId)) {
      throw new XmlError(
        `The assertion is for ${names.join(", ") || "nobody"}, not ${provider.entityId}. Set the audience (entity ID) at your identity provider.`,
      );
    }
  }

  const subject = onlyChild(facts, SAML, "Subject");
  const nameId = subject ? onlyChild(subject, SAML, "NameID") : null;
  if (!subject || !nameId || !textOf(nameId)) {
    throw new XmlError("The assertion doesn't name the person (no NameID).");
  }
  const confirmed = childrenOf(subject, SAML, "SubjectConfirmation").some((item) => {
    if (attributeOf(item, "Method") !== BEARER) return false;
    const data = onlyChild(item, SAML, "SubjectConfirmationData");
    if (!data) return false;
    if (attributeOf(data, "Recipient") !== provider.acsUrl) return false;
    if (attributeOf(data, "InResponseTo") !== requestId) return false;
    checkWindow(data, now, true);
    return true;
  });
  if (!confirmed) {
    throw new XmlError(
      `The assertion isn't an answer to this sign-in at ${provider.acsUrl}. Check the ACS URL at your identity provider.`,
    );
  }
  if (childrenOf(facts, SAML, "AuthnStatement").length === 0) {
    throw new XmlError("The assertion doesn't say that the person signed in.");
  }

  const format = attributeOf(nameId, "Format");
  if (format === TRANSIENT) {
    throw new XmlError(
      "The name ID is transient, so it changes every time. Set the name ID format to persistent or email address.",
    );
  }
  const attributes = attributesIn(facts);
  const pick = (names: readonly string[]): string | undefined =>
    names.map((name) => attributes.get(name)).find(Boolean);
  const name = textOf(nameId);
  const email = readEmail(pick(EMAIL_NAMES)) ?? readEmail(name);
  if (!email) {
    throw new XmlError(
      "The assertion holds no email address. Send it as the name ID, or as an attribute named email.",
    );
  }
  return {
    requestId,
    identity: {
      // Addresses are the same person in any case; other name IDs are compared exactly.
      subject: readEmail(name) ?? name,
      email,
      ...readNames({
        first: pick(FIRST_NAMES),
        last: pick(LAST_NAMES),
        full: pick(FULL_NAMES),
      }),
    },
  };
}

// ---- The provider's metadata

export interface IdpMetadata {
  entityId: string;
  signInUrl: string;
  /** Base64 DER, one line each. */
  certificates: string[];
}

export function readIdpMetadata(text: string): IdpMetadata {
  const trimmed = text.trim();
  if (/^https?:\/\/\S+$/.test(trimmed)) {
    throw new XmlError("This is the metadata's address. Open it and paste the XML it shows.");
  }
  const root = parseXml(trimmed, { skipComments: true });
  const entities = (
    isElement(root, METADATA, "EntityDescriptor")
      ? [root]
      : isElement(root, METADATA, "EntitiesDescriptor")
        ? childrenOf(root, METADATA, "EntityDescriptor")
        : []
  ).filter((entity) => childrenOf(entity, METADATA, "IDPSSODescriptor").length > 0);
  const [entity] = entities;
  if (!entity) {
    throw new XmlError("This isn't an identity provider's SAML metadata.");
  }
  if (entities.length > 1) {
    throw new XmlError("This metadata names several identity providers. Paste the one you use.");
  }
  const descriptor = childrenOf(entity, METADATA, "IDPSSODescriptor")[0] as XmlElement;
  const entityId = attributeOf(entity, "entityID");
  const signInUrl = childrenOf(descriptor, METADATA, "SingleSignOnService")
    .filter((service) => attributeOf(service, "Binding") === REDIRECT_BINDING)
    .map((service) => attributeOf(service, "Location"))
    .find(Boolean);
  if (!entityId) throw new XmlError("The metadata has no entity ID.");
  if (!signInUrl) {
    throw new XmlError("The metadata has no sign-in address for the HTTP-Redirect binding.");
  }
  const certificates = childrenOf(descriptor, METADATA, "KeyDescriptor")
    .filter((key) => attributeOf(key, "use") !== "encryption")
    .flatMap((key) =>
      [...everyElement(key)]
        .filter((element) => isElement(element, DS, "X509Certificate"))
        .map((element) => readCertificate(textOf(element)).raw.toString("base64")),
    );
  if (certificates.length === 0) throw new XmlError("The metadata has no signing certificate.");
  return { entityId, signInUrl, certificates: [...new Set(certificates)] };
}
