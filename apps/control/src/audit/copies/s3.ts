import { createHash, createHmac } from "node:crypto";
import type { RunnerDestination } from "@nearzero/shared";

/**
 * One signed upload to an S3 compatible bucket (spec 52.2), for copies of the audit log. The
 * control plane has no S3 library and needs one request only, PUT Object, so it is signed here
 * with AWS Signature Version 4 as Amazon's reference describes it ("Signature Calculations for
 * the Authorization Header: Transferring Payload in a Single Chunk"). test/audit-copies-s3.test.ts
 * holds Amazon's own example and its expected signature.
 */

const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Uint8Array, value: string): Buffer =>
  createHmac("sha256", key).update(value, "utf8").digest();

/** S3's URI encoding: everything but A-Z a-z 0-9 - _ . ~ as %XX in capitals. */
export function s3Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

const amzDate = (now: Date): string => now.toISOString().replace(/[-:]|\.\d{3}/g, "");

export interface SignInput {
  method: string;
  /** The host header's value, with the port when it isn't the default. */
  host: string;
  /** The path as it is sent: each part already encoded, with a leading slash. */
  path: string;
  /** Headers to send and sign, besides host and the two x-amz ones made here. */
  headers: Record<string, string>;
  /** The SHA-256 of the body, in hex. */
  payloadHash: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
  service?: string;
}

/** Every header of the request, the Authorization one included. */
export function signedHeaders(input: SignInput): Record<string, string> {
  const service = input.service ?? "s3";
  const stamp = amzDate(input.now);
  const day = stamp.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    headers[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  }
  headers.host = input.host;
  headers["x-amz-content-sha256"] = input.payloadHash;
  headers["x-amz-date"] = stamp;
  const names = Object.keys(headers).sort();
  const canonical = [
    input.method,
    input.path,
    "",
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    names.join(";"),
    input.payloadHash,
  ].join("\n");
  const scope = `${day}/${input.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const key = hmac(
    hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), service),
    "aws4_request",
  );
  const signature = hmac(key, toSign).toString("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

/** Bucket names that can be a host name's first label, as Amazon S3 addresses them. */
const HOST_BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/**
 * Where an object is: Amazon S3 buckets by host name (bucket.s3.region.amazonaws.com), as S3
 * recommends, and every other store by path (endpoint/bucket/key), as rclone does for them.
 */
export function objectAddress(
  destination: Pick<RunnerDestination, "provider" | "endpoint" | "bucket">,
  key: string,
): { url: URL; path: string } {
  const endpoint = new URL(destination.endpoint);
  const prefix = endpoint.pathname.replace(/\/+$/, "");
  const keyPath = key.split("/").map(s3Encode).join("/");
  const url = new URL(endpoint.origin);
  let path: string;
  if (destination.provider === "aws" && HOST_BUCKET.test(destination.bucket)) {
    url.hostname = `${destination.bucket}.${endpoint.hostname}`;
    path = `${prefix}/${keyPath}`;
  } else {
    path = `${prefix}/${s3Encode(destination.bucket)}/${keyPath}`;
  }
  url.pathname = path;
  return { url, path };
}

export interface ObjectRequest {
  url: URL;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** A PUT of one object, signed and ready to send. */
export function putObjectRequest(
  destination: RunnerDestination,
  key: string,
  body: Uint8Array,
  contentType: string,
  now: Date,
): ObjectRequest {
  const { url, path } = objectAddress(destination, key);
  // As the runner's rclone is told (runner/src/backups/rclone.ts): "auto" when none was given.
  const region = destination.region && destination.region !== "" ? destination.region : "auto";
  const headers = signedHeaders({
    method: "PUT",
    host: url.host,
    path,
    headers: {
      "content-type": contentType,
      // Amazon S3 asks for it on a bucket that keeps objects with Object Lock, which is where
      // audit logs are often put; every store checks the upload against it.
      "content-md5": createHash("md5").update(body).digest("base64"),
    },
    payloadHash: sha256(body),
    region,
    accessKeyId: destination.accessKeyId,
    secretAccessKey: destination.secretAccessKey,
    now,
  });
  return { url, headers, body };
}
