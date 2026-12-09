import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage } from "node:http";
import { hasOversizedContentLength, isAllowedMutationOrigin, readRelayOpsRuntimeConfig } from "./server-safety.js";

function request(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

test("RelayOps binds to loopback by default and rejects accidental cloud exposure", () => {
  assert.deepEqual(readRelayOpsRuntimeConfig({} as NodeJS.ProcessEnv), {
    host: "127.0.0.1", port: 4173, localDemo: false, allowedOrigins: new Set(),
  });
  assert.throws(() => readRelayOpsRuntimeConfig({ K_SERVICE: "relayops" } as NodeJS.ProcessEnv), /must bind to loopback/);
  assert.throws(() => readRelayOpsRuntimeConfig({ HOST: "0.0.0.0", RELAYOPS_LOCAL_DEMO: "true" } as NodeJS.ProcessEnv), /ALLOW.*list/i);
});

test("explicit isolated demo mode requires a valid exposed origin allow-list", () => {
  const config = readRelayOpsRuntimeConfig({
    HOST: "0.0.0.0", PORT: "8080", RELAYOPS_LOCAL_DEMO: "true",
    RELAYOPS_ALLOWED_ORIGINS: "https://relayops.example.test",
  } as NodeJS.ProcessEnv);
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.port, 8080);
  assert.equal(config.localDemo, true);
  assert.throws(() => readRelayOpsRuntimeConfig({ PORT: "65536" } as NodeJS.ProcessEnv), /PORT must/);
  assert.throws(() => readRelayOpsRuntimeConfig({ HOST: "0.0.0.0", RELAYOPS_LOCAL_DEMO: "true", RELAYOPS_ALLOWED_ORIGINS: "https://example.test/app" } as NodeJS.ProcessEnv), /without paths/);
});

test("browser mutations accept same-origin requests and reject cross-origin or null origins", () => {
  const config = readRelayOpsRuntimeConfig({} as NodeJS.ProcessEnv);
  assert.equal(isAllowedMutationOrigin(request({ host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" }), config), true);
  assert.equal(isAllowedMutationOrigin(request({ host: "127.0.0.1:4173", origin: "http://attacker.example" }), config), false);
  assert.equal(isAllowedMutationOrigin(request({ host: "127.0.0.1:4173", origin: "null" }), config), false);
  assert.equal(isAllowedMutationOrigin(request({ host: "127.0.0.1:4173", "sec-fetch-site": "cross-site" }), config), false);
  assert.equal(isAllowedMutationOrigin(request({ host: "127.0.0.1:4173" }), config), true);
});

test("exposed demo mutations require an allow-listed origin matching the request host", () => {
  const config = readRelayOpsRuntimeConfig({
    HOST: "0.0.0.0", RELAYOPS_LOCAL_DEMO: "true", RELAYOPS_ALLOWED_ORIGINS: "https://relayops.example.test",
  } as NodeJS.ProcessEnv);
  assert.equal(isAllowedMutationOrigin(request({ host: "relayops.example.test", origin: "https://relayops.example.test" }), config), true);
  assert.equal(isAllowedMutationOrigin(request({ host: "relayops.example.test", origin: "https://attacker.example" }), config), false);
  assert.equal(isAllowedMutationOrigin(request({ host: "relayops.example.test:444", origin: "https://relayops.example.test" }), config), false);
});

test("request content-length is validated and bounded before body parsing", () => {
  assert.equal(hasOversizedContentLength(request({ "content-length": "8192" }), 8192), false);
  assert.equal(hasOversizedContentLength(request({ "content-length": "8193" }), 8192), true);
  assert.equal(hasOversizedContentLength(request({ "content-length": "-1" }), 8192), true);
});
