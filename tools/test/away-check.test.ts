import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSampleApp } from "../away-check/server.ts";

// 実機の確かめに使う見本のアプリ（docs/nd-factory/test-procedure/local-environment-away.md）。ここが壊れていると、道の不具合と見分けられない

const server = createSampleApp();
let at: string;
beforeAll(async () => {
  await once(server.listen(0, "127.0.0.1"), "listening");
  at = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

it("ログインの Cookie を返し、送られた Cookie で本人を答える", async () => {
  const cookie = (await fetch(`http://${at}/login`, { method: "POST" })).headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  expect(await (await fetch(`http://${at}/me`, { headers: { cookie: cookie.split(";")[0]! } })).text()).toBe("taro");
  expect(await (await fetch(`http://${at}/me`)).text()).toBe("");
});

it("WebSocket は、送った文をそのまま返す", async () => {
  const socket = new WebSocket(`ws://${at}/echo`);
  await once(socket, "open");
  socket.send("hello");
  const [message] = (await once(socket, "message")) as [MessageEvent];
  expect(message.data).toBe("hello");
  socket.close();
});
