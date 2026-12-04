import { SQL } from "bun";
import type { ApiSession, Stack } from "./stack.ts";

/**
 * Servers and services for the console's browser checks since spec 32.21, which puts new
 * services on servers and never on the Nearzero host:
 * - addServer: an SSH key and a server, added through the API as the console adds them. It isn't
 *   set up; fake-runner-link.ts joins one with the pretend runner to make it ready.
 * - serviceOnHost: a service from before 32.21, already on the Nearzero host, for checks that
 *   count on the host. The API refuses to put a new service there, so it is made on a stand-in
 *   server and moved to the host directly in the database, as the Docker end-to-end runs do. The
 *   stand-in server and its key are written and removed directly too, so nothing else is left.
 */

export interface AddServerOptions {
  /** The server's name, and its SSH key's (default web-1). */
  name?: string;
  /** Its address (default 203.0.113.21 and on, one per server). */
  address?: string;
  description?: string;
}

export interface AddedServer {
  id: string;
  name: string;
  keyId: string;
}

let addresses = 20;

export async function addServer(
  api: ApiSession,
  options: AddServerOptions = {},
): Promise<AddedServer> {
  const name = options.name ?? "web-1";
  const generated = await api.call<{ publicKey: string; privateKey: string }>(
    "POST",
    "/ssh-keys/generate",
    { type: "ed25519", name },
  );
  const key = await api.call<{ key: { id: string } }>("POST", "/ssh-keys", {
    name,
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
  });
  addresses += 1;
  const server = await api.call<{ server: { id: string } }>("POST", "/servers", {
    name,
    ...(options.description ? { description: options.description } : {}),
    sshKeyId: key.key.id,
    address: options.address ?? `203.0.113.${addresses}`,
    port: 22,
    sshUser: "root",
  });
  return { id: server.server.id, name, keyId: key.key.id };
}

function randomLabel(): string {
  return `standin-${Array.from(crypto.getRandomValues(new Uint8Array(5)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
}

/**
 * Creates a service as `api`'s person, through the API, then moves it (and the copies the create
 * made in the project's other environments) onto the Nearzero host. Answers what the create
 * answered.
 */
export async function serviceOnHost<T = { service: { id: string } }>(
  stack: Stack,
  api: ApiSession,
  environmentId: string,
  body: Record<string, unknown>,
): Promise<T> {
  const db = new SQL(stack.env.DATABASE_URL as string);
  try {
    const [environment] = (await db`
      select workspace_id from environment where id = ${environmentId}`) as {
      workspace_id: string;
    }[];
    if (!environment) throw new Error(`No environment ${environmentId}.`);
    const label = randomLabel();
    const [key] = (await db`
      insert into ssh_key (workspace_id, name, key_type, public_key, fingerprint, private_key_sealed)
      values (${environment.workspace_id}, ${label}, 'ed25519', 'ssh-ed25519 AAAA',
        ${`SHA256:${label}`}, 'nzs1.x')
      returning id`) as { id: string }[];
    const [server] = (await db`
      insert into server (workspace_id, name, address, ssh_user, ssh_key_id, label)
      values (${environment.workspace_id}, ${label}, ${`${label}.invalid`}, 'root', ${key?.id},
        ${label})
      returning id`) as { id: string }[];
    try {
      const created = await api.call<T>("POST", `/environments/${environmentId}/services`, {
        ...body,
        serverId: server?.id,
      });
      await db`update service set server_id = null where server_id = ${server?.id}`;
      return created;
    } finally {
      await db`delete from server where id = ${server?.id}`;
      await db`delete from ssh_key where id = ${key?.id}`;
    }
  } finally {
    await db.close();
  }
}
