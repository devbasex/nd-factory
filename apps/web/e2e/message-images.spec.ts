import { expect, test } from "@playwright/test";
import { serveLocalApi } from "./support/local-api.ts";
import { humanLine, machineRow, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の文に画像を添える（#1045）。手元の会話の操作は本物の API の処理が返し、画像の一時置き場は偽の置き場が受ける

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SESSION = { machine_id: MACHINE, container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e745", session_id: "session-1", name: "acme-session" } as const;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const GIF = "R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

test("ファイルから選んだ画像と、貼り付けた画像を、文と一緒に送り、渡した後は一時置き場に残らない", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, newWorld({ machine: machineRow({ machine_id: MACHINE }) }));
  const api = await serveLocalApi(page);
  api.addMachine(MACHINE, "acme-pc");
  api.addSession(SESSION, [humanLine(1)]);
  await signIn(page, `/m/${MACHINE}/c/${SESSION.container_id}/sessions/${SESSION.session_id}`);
  await expect(page.getByRole("main")).toContainText("発言 1");
  const composer = page.locator(".nd-composer");

  const chooser = page.waitForEvent("filechooser");
  await composer.getByRole("button", { name: "画像を添える" }).click();
  await (await chooser).setFiles([
    { name: "picked.gif", mimeType: "image/gif", buffer: Buffer.from(GIF, "base64") },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("text") },
  ]);
  await expect(composer.getByRole("alert")).toContainText("notes.txt: 送れるのは PNG・JPEG・GIF・WebP の画像です");
  await composer.getByRole("textbox").evaluate((box, png) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], "image.png", { type: "image/png" }));
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(composer.getByRole("list", { name: "添えた画像" }).getByRole("listitem")).toHaveCount(2);

  await composer.getByRole("textbox").fill("この 2 枚を見て");
  await composer.getByRole("textbox").press("Enter");
  await expect(page.locator("article", { hasText: "この 2 枚を見て" })).toContainText("画像 2");
  await expect.poll(() => [...api.images.values()].map(({ type, body }) => [type, body.toString("base64")])).toEqual(expect.arrayContaining([["image/gif", GIF], ["image/png", PNG]]));

  const given: unknown[] = [];
  await expect.poll(async () => given.push(...(await api.deliver(MACHINE)))).toBe(1);
  expect(given).toEqual([
    expect.objectContaining({
      session_id: SESSION.session_id,
      question_id: null,
      answers: ["この 2 枚を見て"],
      images: [expect.objectContaining({ type: "image/gif", bytes: Buffer.from(GIF, "base64").length }), expect.objectContaining({ type: "image/png", bytes: Buffer.from(PNG, "base64").length })],
    }),
  ]);
  expect(api.images.size).toBe(0);
});
