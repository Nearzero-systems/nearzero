import { SCHEMAS } from "./resource.ts";

/** What this SCIM server can do, for providers that ask (RFC 7643, 5 to 7). */

export function serviceProviderConfig(base: string) {
  return {
    schemas: [SCHEMAS.provider],
    documentationUri: "https://nearzero.dev/docs",
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Bearer token",
        description: "The token made in Settings → Sign-in & security.",
        primary: true,
      },
    ],
    meta: { resourceType: "ServiceProviderConfig", location: `${base}/ServiceProviderConfig` },
  };
}

export function userResourceType(base: string) {
  return {
    schemas: [SCHEMAS.resourceType],
    id: "User",
    name: "User",
    endpoint: "/Users",
    description: "A member of the workspace",
    schema: SCHEMAS.user,
    schemaExtensions: [],
    meta: { resourceType: "ResourceType", location: `${base}/ResourceTypes/User` },
  };
}

const attribute = (name: string, more: Record<string, unknown> = {}) => ({
  name,
  type: "string",
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: "readWrite",
  returned: "default",
  uniqueness: "none",
  ...more,
});

export function userSchema(base: string) {
  return {
    schemas: [SCHEMAS.schema],
    id: SCHEMAS.user,
    name: "User",
    description: "A member of the workspace",
    attributes: [
      attribute("userName", { required: true, uniqueness: "server" }),
      attribute("name", {
        type: "complex",
        subAttributes: [attribute("givenName"), attribute("familyName"), attribute("formatted")],
      }),
      attribute("displayName", { mutability: "readOnly" }),
      attribute("emails", {
        type: "complex",
        multiValued: true,
        subAttributes: [
          attribute("value", { uniqueness: "server" }),
          attribute("type"),
          attribute("primary", { type: "boolean" }),
        ],
      }),
      attribute("active", { type: "boolean" }),
    ],
    meta: { resourceType: "Schema", location: `${base}/Schemas/${SCHEMAS.user}` },
  };
}

export const listOf = (resources: unknown[]) => ({
  schemas: [SCHEMAS.list],
  totalResults: resources.length,
  startIndex: 1,
  itemsPerPage: resources.length,
  Resources: resources,
});
