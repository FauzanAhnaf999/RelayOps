import type { IncomingMessage } from "node:http";

export type RelayOpsRuntimeConfig = {
  host: string;
  port: number;
  localDemo: boolean;
  allowedOrigins: ReadonlySet<string>;
};

export function isLoopbackHost(input: string): boolean {
  const host = input.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return Boolean(ipv4 && Number(ipv4[1]) === 127 && ipv4.slice(1).every((part) => Number(part) <= 255));
}

function parseAllowedOrigins(value: string | undefined): Set<string> {
  const result = new Set<string>();
  for (const raw of (value ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
    let parsed: URL;
    try { parsed = new URL(raw); }
    catch { throw new Error("RELAYOPS_ALLOWED_ORIGINS must contain valid HTTP(S) origins."); }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:")
      || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new Error("RELAYOPS_ALLOWED_ORIGINS entries must be origins without paths or credentials.");
    }
    result.add(parsed.origin);
  }
  return result;
}

export function readRelayOpsRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RelayOpsRuntimeConfig {
  const host = env.HOST ?? (env.K_SERVICE ? "0.0.0.0" : "127.0.0.1");
  const portText = env.PORT ?? "4173";
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");

  const mode = env.RELAYOPS_LOCAL_DEMO;
  if (mode !== undefined && mode !== "true" && mode !== "false") {
    throw new Error("RELAYOPS_LOCAL_DEMO must be set to 'true' or 'false'.");
  }
  const localDemo = mode === "true";
  const loopback = isLoopbackHost(host);
  if (!loopback && !localDemo) {
    throw new Error("RelayOps uses a fixed demo actor and must bind to loopback. Set RELAYOPS_LOCAL_DEMO=true only for an isolated demo environment.");
  }
  const allowedOrigins = parseAllowedOrigins(env.RELAYOPS_ALLOWED_ORIGINS);
  if (!loopback && allowedOrigins.size === 0) {
    throw new Error("An exposed local demo also requires an explicit RELAYOPS_ALLOWED_ORIGINS allow-list.");
  }
  return { host, port, localDemo, allowedOrigins };
}

function requestAuthority(request: IncomingMessage): string | null {
  const authority = request.headers.host;
  if (!authority || authority.length > 255) return null;
  try {
    const parsed = new URL(`http://${authority}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return parsed.host.toLowerCase();
  } catch { return null; }
}

/**
 * Same-origin guard for browser mutations. Non-browser API clients may omit
 * Origin, but an explicit cross-site browser request is always rejected.
 */
export function isAllowedMutationOrigin(request: IncomingMessage, config: RelayOpsRuntimeConfig): boolean {
  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite === "cross-site") return false;
  const rawOrigin = request.headers.origin;
  if (rawOrigin === undefined) return true;
  if (rawOrigin.length > 512 || rawOrigin === "null") return false;

  let origin: URL;
  try { origin = new URL(rawOrigin); }
  catch { return false; }
  if ((origin.protocol !== "http:" && origin.protocol !== "https:") || origin.username || origin.password
    || origin.pathname !== "/" || origin.search || origin.hash) return false;

  const authority = requestAuthority(request);
  if (!authority || origin.host.toLowerCase() !== authority) return false;
  if (config.allowedOrigins.size > 0) return config.allowedOrigins.has(origin.origin);
  return isLoopbackHost(origin.hostname) && origin.protocol === "http:";
}

export function hasOversizedContentLength(request: IncomingMessage, maxBytes: number): boolean {
  const value = request.headers["content-length"];
  if (value === undefined) return false;
  if (!/^\d{1,12}$/.test(value)) return true;
  return Number(value) > maxBytes;
}
