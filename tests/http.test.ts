import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../server/http.ts";
import { contract, fixture } from "./helpers.ts";

test("HTTP requires same-origin CSRF and explicit live acknowledgement; state never exposes broker credentials", async (t) => {
  const f = await fixture();
  const app = createApp(f.controller, process.cwd());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.on("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Host: "127.0.0.1:4310" };
  const response = await fetch(`${root}/api/state`, { headers });
  assert.equal(response.status, 200);
  const state = (await response.json()) as { csrf: string };
  assert.equal(JSON.stringify(state).includes("test-key"), false);
  assert.equal(JSON.stringify(state).includes("test-token"), false);
  const send = (extra: Record<string, string>, body: object) =>
    fetch(`${root}/api/strategy/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", ...extra },
      body: JSON.stringify(body),
    });
  assert.equal((await send({}, { mode: "paper" })).status, 403);
  assert.equal(
    (
      await send(
        { "X-009-CSRF": state.csrf, Origin: "https://evil.example" },
        { mode: "paper" },
      )
    ).status,
    403,
  );
  const live = await send({ "X-009-CSRF": state.csrf }, { mode: "live" });
  assert.equal(live.status, 400);
  assert.match(
    ((await live.json()) as { error: string }).error,
    /Confirm live orders/,
  );
  assert.equal(
    (await fetch(`${root}/api/market/chart?symbol=OTHER`, { headers })).status,
    400,
  );
  f.broker.credentials = null;
  assert.equal(
    (await fetch(`${root}/api/market/chart?symbol=NIFTY`, { headers })).status,
    409,
  );
});
