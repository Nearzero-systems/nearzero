import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  objectAddress,
  putObjectRequest,
  s3Encode,
  signedHeaders,
} from "../src/audit/copies/s3.ts";

/**
 * The signed upload of an audit log copy (spec 52.2). The first two tests are Amazon's own
 * examples from "Signature Calculations for the Authorization Header: Transferring Payload in a
 * Single Chunk (AWS Signature Version 4)", with the example keys that page publishes and the
 * signatures it gives.
 */

const EXAMPLE = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  region: "us-east-1",
  now: new Date("2013-05-24T00:00:00Z"),
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("AWS Signature Version 4", () => {
  test("Amazon's example: PUT Object", () => {
    const body = "Welcome to Amazon S3.";
    expect(sha256(body)).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    const headers = signedHeaders({
      ...EXAMPLE,
      method: "PUT",
      host: "examplebucket.s3.amazonaws.com",
      path: `/${s3Encode("test$file.text")}`,
      headers: {
        date: "Fri, 24 May 2013 00:00:00 GMT",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
      payloadHash: sha256(body),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
  });

  test("Amazon's example: GET Object", () => {
    const headers = signedHeaders({
      ...EXAMPLE,
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      headers: { range: "bytes=0-9" },
      payloadHash: sha256(""),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  test("encodes a key the way S3 does", () => {
    expect(s3Encode("a b+c/d")).toBe("a%20b%2Bc%2Fd");
    expect(s3Encode("it's (1)*!~._-")).toBe("it%27s%20%281%29%2A%21~._-");
  });
});

describe("where an object is", () => {
  test("Amazon S3 buckets are addressed by host name", () => {
    const { url, path } = objectAddress(
      { provider: "aws", endpoint: "https://s3.eu-west-1.amazonaws.com", bucket: "acme-audit" },
      "audit-log/2026/12/26/000000000001-000000000009.jsonl.gz",
    );
    expect(url.toString()).toBe(
      "https://acme-audit.s3.eu-west-1.amazonaws.com/audit-log/2026/12/26/000000000001-000000000009.jsonl.gz",
    );
    expect(path).toBe("/audit-log/2026/12/26/000000000001-000000000009.jsonl.gz");
  });

  test("a bucket name with dots, and every other store, is addressed by path", () => {
    expect(
      objectAddress(
        { provider: "aws", endpoint: "https://s3.us-east-1.amazonaws.com", bucket: "logs.acme" },
        "a.gz",
      ).url.toString(),
    ).toBe("https://s3.us-east-1.amazonaws.com/logs.acme/a.gz");
    expect(
      objectAddress(
        {
          provider: "cloudflare-r2",
          endpoint: "https://0123456789abcdef.r2.cloudflarestorage.com/",
          bucket: "audit",
        },
        "audit-log/a.gz",
      ).url.toString(),
    ).toBe("https://0123456789abcdef.r2.cloudflarestorage.com/audit/audit-log/a.gz");
    const minio = objectAddress(
      { provider: "minio", endpoint: "http://minio.internal:9000", bucket: "audit" },
      "a.gz",
    );
    expect(minio.url.host).toBe("minio.internal:9000");
    expect(minio.path).toBe("/audit/a.gz");
  });

  test("a request signs its host, its body and its content type", () => {
    const request = putObjectRequest(
      {
        provider: "minio",
        endpoint: "http://minio.internal:9000",
        bucket: "audit",
        region: "",
        accessKeyId: "nz-access",
        secretAccessKey: "nz-secret-0123456789",
      },
      "audit-log/a.gz",
      new TextEncoder().encode("x"),
      "application/gzip",
      new Date("2026-12-26T10:00:00Z"),
    );
    expect(request.headers.host).toBe("minio.internal:9000");
    expect(request.headers["x-amz-content-sha256"]).toBe(sha256("x"));
    // Amazon S3 asks for the upload's MD5 on a bucket with Object Lock; it is signed too.
    expect(request.headers["content-md5"]).toBe(createHash("md5").update("x").digest("base64"));
    // No region saved is "auto", as the runner's rclone is told.
    expect(request.headers.authorization).toStartWith(
      "AWS4-HMAC-SHA256 Credential=nz-access/20261226/auto/s3/aws4_request, SignedHeaders=content-md5;content-type;host;x-amz-content-sha256;x-amz-date, Signature=",
    );
    expect(request.headers.authorization).not.toContain("nz-secret");
  });
});
