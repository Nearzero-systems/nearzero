import type { PortMapping } from "@nearzero/shared";

/**
 * Which container port an app's traffic goes to (spec 6.1, 6.5, 6.9, 30b R2-01, 32.27b). A port
 * the person typed always wins. Otherwise, in order: the service's PORT variable (its own or the
 * environment's shared one, after references are replaced), when it is a whole number from 1 to
 * 65535, since that is where the app listens; the first TCP container port of the app's own port
 * mappings; on a Reload, which reads no image, the port found at the last deploy; the TCP ports
 * the image declares (EXPOSE), preferring the usual web ports; 80 for the Static builder's server;
 * else 3000. The deploy log says which one and why, and warns when a typed port differs from the
 * PORT variable the app gets. Nearzero sets PORT itself only when the service has none.
 *
 * After the new version starts, the deploy checks where it really listens (listen-check.ts) and
 * may still move an untyped port there.
 */

/** The ports picked first when an image declares several, in this order. */
export const PREFERRED_PORTS = [80, 3000, 8080, 8000, 5000, 4173] as const;

export const DEFAULT_SERVICE_PORT = 3000;

/**
 * Where the service port came from, saved beside it (settings.servicePortSource) so the Overview
 * can say: typed in Settings, the PORT variable, the first published port, the image's EXPOSE,
 * the Static builder's server, the default, or where the app was found listening (32.27b).
 * "previous" (a Reload keeping the port found last time) is never saved: the earlier one stays.
 */
export const SERVICE_PORT_SOURCES = [
  "typed",
  "variable",
  "mapping",
  "previous",
  "image",
  "static",
  "default",
  "listening",
] as const;
export type ServicePortSource = (typeof SERVICE_PORT_SOURCES)[number];

export interface ServicePortChoice {
  port: number;
  why: string;
  source: ServicePortSource;
  /** A line for the log beside the choice, when something deserves a word. */
  warning?: string;
}

/** "8080/tcp" (or "8080") to 8080; UDP and anything else to null. */
function tcpPort(declared: string): number | null {
  const [number, protocol = "tcp"] = declared.split("/");
  if (protocol !== "tcp") return null;
  const port = Number(number);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** A PORT variable's value as a port: a whole number from 1 to 65535, written as digits only. */
export function portVariable(value: string | undefined): number | null {
  if (value === undefined || !/^[0-9]{1,5}$/.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

/** Said when the PORT variable can't be a port; its value isn't repeated (it may be anything). */
export const PORT_VARIABLE_NOT_A_PORT =
  "Your PORT variable isn't a whole number from 1 to 65535, so the service port doesn't come from it.";

export function chooseServicePort(input: {
  /** The port the person typed, or null when they didn't. */
  typed: number | null;
  /** The service's resolved PORT variable (own or shared, after references), if it has one. */
  variable?: string | undefined;
  mappings: readonly PortMapping[];
  /** What the image declares; null when it wasn't read (a Reload: the image is the same). */
  exposed: readonly string[] | null;
  builder: string;
  /** The port found at the last deploy, used when the image wasn't read. */
  previous: number;
}): ServicePortChoice {
  const variable = portVariable(input.variable);
  if (input.typed !== null) {
    return {
      port: input.typed,
      why: "the service port set in Settings",
      source: "typed",
      ...(variable !== null && variable !== input.typed
        ? {
            warning: `Settings say port ${input.typed}, but your PORT variable is ${variable}, and the app gets PORT=${variable}. Traffic goes to ${input.typed}.`,
          }
        : {}),
    };
  }
  if (variable !== null) return { port: variable, why: "your PORT variable", source: "variable" };
  const rest = chooseWithoutVariable(input);
  return input.variable === undefined ? rest : { ...rest, warning: PORT_VARIABLE_NOT_A_PORT };
}

function chooseWithoutVariable(input: {
  mappings: readonly PortMapping[];
  exposed: readonly string[] | null;
  builder: string;
  previous: number;
}): ServicePortChoice {
  const mapped = input.mappings.find((mapping) => mapping.protocol === "tcp");
  if (mapped) {
    return {
      port: mapped.containerPort,
      why: "the app's first published port",
      source: "mapping",
    };
  }
  if (input.exposed === null) {
    return { port: input.previous, why: "the port found at the last deploy", source: "previous" };
  }
  const declared = [
    ...new Set(input.exposed.map(tcpPort).filter((port): port is number => port !== null)),
  ];
  if (declared.length > 0) {
    const preferred = PREFERRED_PORTS.find((port) => declared.includes(port));
    const port = preferred ?? Math.min(...declared);
    const list = declared
      .sort((a, b) => a - b)
      .map((item) => `${item}/tcp`)
      .join(", ");
    return {
      port,
      source: "image",
      why:
        declared.length === 1
          ? `the image declares ${list}`
          : preferred
            ? `the image declares ${list}, and ${port} is the usual web port among them`
            : `the image declares ${list}, so the lowest`,
    };
  }
  if (input.builder === "static") {
    return { port: 80, why: "the Static builder's server", source: "static" };
  }
  return {
    port: DEFAULT_SERVICE_PORT,
    source: "default",
    why: "the image declares no port, so the default; set one in Settings if the app listens elsewhere",
  };
}
