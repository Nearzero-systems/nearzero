import { constants, createHash, timingSafeEqual, verify, X509Certificate } from "node:crypto";
import {
  attributeOf,
  canonicalize,
  childrenOf,
  everyElement,
  isElement,
  onlyChild,
  parseXml,
  textOf,
  type XmlElement,
  XmlError,
} from "./xml.ts";

/**
 * XML signatures on SAML messages (spec 49.4), with one rule above the others: what is read
 * afterwards is what was signed. {@link signedElement} checks the signature over an element's
 * canonical bytes and gives back those bytes, read again as a document of their own, so nothing
 * else in the message can stand in for them.
 */

export const DS = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
/** Without comments in the document both forms give the same bytes. */
const EXCLUSIVE = new Set([EXC_C14N, `${EXC_C14N}WithComments`]);
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

const DIGESTS: Record<string, string> = {
  "http://www.w3.org/2001/04/xmlenc#sha256": "sha256",
  "http://www.w3.org/2001/04/xmldsig-more#sha384": "sha384",
  "http://www.w3.org/2001/04/xmlenc#sha512": "sha512",
};

const SIGNATURES: Record<string, { hash: string; key: "rsa" | "ec"; pss?: boolean }> = {
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256": { hash: "sha256", key: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha384": { hash: "sha384", key: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512": { hash: "sha512", key: "rsa" },
  "http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1": {
    hash: "sha256",
    key: "rsa",
    pss: true,
  },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256": { hash: "sha256", key: "ec" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384": { hash: "sha384", key: "ec" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512": { hash: "sha512", key: "ec" },
};

const SHA1_HINT =
  "The message is signed with SHA-1. Set the signature algorithm to RSA-SHA256 at your identity provider.";

function base64(value: string): Buffer {
  const compact = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new XmlError("The signature isn't valid base64.");
  }
  return Buffer.from(compact, "base64");
}

function algorithmOf(parent: XmlElement, local: string): { element: XmlElement; uri: string } {
  const element = onlyChild(parent, DS, local);
  const uri = element ? attributeOf(element, "Algorithm") : null;
  if (!element || !uri) throw new XmlError(`The signature has no ${local}.`);
  return { element, uri };
}

/** InclusiveNamespaces' prefixes on a canonicalization step. */
function prefixesOf(step: XmlElement): string[] {
  const inner = onlyChild(step, EXC_C14N, "InclusiveNamespaces");
  const list = inner ? attributeOf(inner, "PrefixList") : null;
  return list ? list.split(/\s+/).filter(Boolean) : [];
}

function signatureMatches(
  certificate: X509Certificate,
  method: { hash: string; key: "rsa" | "ec"; pss?: boolean },
  data: Buffer,
  signature: Buffer,
): boolean {
  const key = certificate.publicKey;
  if (key.asymmetricKeyType !== method.key) return false;
  if (method.key === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new XmlError("The certificate's key is shorter than 2048 bits.");
  }
  return verify(
    method.hash,
    data,
    method.key === "ec"
      ? { key, dsaEncoding: "ieee-p1363" }
      : method.pss
        ? {
            key,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
          }
        : { key, padding: constants.RSA_PKCS1_PADDING },
    signature,
  );
}

/**
 * Checks the signature that is a direct child of `element` and signs exactly it, with one of the
 * saved certificates (a certificate inside the message is never used). Returns the signed bytes
 * read again.
 */
export function signedElement(
  element: XmlElement,
  certificates: readonly X509Certificate[],
): XmlElement {
  const signature = onlyChild(element, DS, "Signature");
  if (!signature) throw new XmlError("The message isn't signed.");
  const written = onlyChild(signature, DS, "SignedInfo");
  if (!written) throw new XmlError("The signature has no SignedInfo.");
  const canonicalization = algorithmOf(written, "CanonicalizationMethod");
  if (!EXCLUSIVE.has(canonicalization.uri)) {
    throw new XmlError("The signature must use exclusive canonicalization.");
  }
  const signedText = canonicalize(written, {
    inclusivePrefixes: prefixesOf(canonicalization.element),
  });
  // Everything below reads the bytes the signature covers, not the message around them.
  const info = parseXml(signedText);

  const { uri: methodUri } = algorithmOf(info, "SignatureMethod");
  const method = SIGNATURES[methodUri];
  if (!method) {
    throw new XmlError(
      /sha1$/.test(methodUri) ? SHA1_HINT : "The signature algorithm isn't one Nearzero accepts.",
    );
  }
  const references = childrenOf(info, DS, "Reference");
  const [reference] = references;
  if (!reference || references.length !== 1) {
    throw new XmlError("The signature must cover exactly one element.");
  }
  const id = attributeOf(element, "ID");
  if (!id || attributeOf(reference, "URI") !== `#${id}`) {
    throw new XmlError("The signature covers another element than the one it is in.");
  }
  const transforms = onlyChild(reference, DS, "Transforms");
  const steps = transforms ? childrenOf(transforms, DS, "Transform") : [];
  const [first, second] = steps;
  if (
    !first ||
    !second ||
    steps.length !== 2 ||
    attributeOf(first, "Algorithm") !== ENVELOPED ||
    !EXCLUSIVE.has(attributeOf(second, "Algorithm") ?? "")
  ) {
    throw new XmlError(
      "The signature must use the enveloped signature and exclusive canonicalization transforms.",
    );
  }
  const { uri: digestUri } = algorithmOf(reference, "DigestMethod");
  const digest = DIGESTS[digestUri];
  if (!digest) {
    throw new XmlError(
      /sha1$/.test(digestUri) ? SHA1_HINT : "The digest algorithm isn't one Nearzero accepts.",
    );
  }

  const value = onlyChild(signature, DS, "SignatureValue");
  if (!value) throw new XmlError("The signature has no value.");
  const signatureBytes = base64(textOf(value));
  const data = Buffer.from(signedText, "utf8");
  if (!certificates.some((item) => signatureMatches(item, method, data, signatureBytes))) {
    throw new XmlError(
      "The signature doesn't match the saved certificate. Paste your identity provider's current metadata.",
    );
  }

  const content = canonicalize(element, {
    without: signature,
    inclusivePrefixes: prefixesOf(second),
  });
  const digestValue = onlyChild(reference, DS, "DigestValue");
  const expected = digestValue ? base64(textOf(digestValue)) : Buffer.alloc(0);
  const actual = createHash(digest).update(content, "utf8").digest();
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new XmlError("The message was changed after it was signed.");
  }
  return parseXml(content);
}

/** Refuses a document that signs anything but `allowed`, or that gives one ID to two elements. */
export function checkDocument(root: XmlElement, allowed: readonly XmlElement[]): void {
  const ids = new Set<string>();
  for (const element of everyElement(root)) {
    if (isElement(element, DS, "Signature") && !allowed.includes(element.parent as XmlElement)) {
      throw new XmlError("The message holds a signature in an unexpected place.");
    }
    for (const item of element.attributes) {
      if (!/^id$/i.test(item.local)) continue;
      if (ids.has(item.value)) throw new XmlError("The message uses one ID twice.");
      ids.add(item.value);
    }
  }
}

/** A certificate typed or pasted as PEM, or as the base64 text inside it. */
export function readCertificate(text: string): X509Certificate {
  const body = text.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    throw new XmlError("This isn't a certificate. Paste it with its BEGIN and END lines.");
  }
  try {
    return new X509Certificate(Buffer.from(body, "base64"));
  } catch {
    throw new XmlError("This isn't a certificate. Paste it with its BEGIN and END lines.");
  }
}
