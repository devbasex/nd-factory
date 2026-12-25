import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancelMessage, listMessages, putMessage, takeMessage } from "../src/messages.ts";

// 置いた文の取り消しと、hook の受け取りの取り合い（docs/nd-factory/detail/machine-messages.md の「文を二重に渡さない」）

const SESSION = "w-org";
const MESSAGE = { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", text: "間違えた文" } as const;
const OTHER = "inp_0190a0b0-0000-7000-8000-000000000002";

let relayDir: string;
beforeEach(async () => {
  relayDir = await mkdtemp(join(tmpdir(), "nd-cancel-"));
  await mkdir(join(relayDir, "messages"));
  await writeFile(join(relayDir, "messages", `${SESSION}.busy`), "1");
});
afterEach(() => rm(relayDir, { recursive: true, force: true }));

describe("置いた文を取り消す（#2375）", () => {
  it("hook が受け取る前なら外れ、後から来た hook には渡らない", async () => {
    await putMessage(relayDir, SESSION, MESSAGE);
    expect(await cancelMessage(relayDir, SESSION, MESSAGE.input_id)).toMatchObject({ message: null, handed: null });
    expect(await takeMessage(relayDir, SESSION)).toBeNull();
  });

  it("hook が受け取った後なら渡したと返し、別の文は外さない", async () => {
    await putMessage(relayDir, SESSION, MESSAGE);
    expect(await cancelMessage(relayDir, SESSION, OTHER)).toMatchObject({ message: MESSAGE.input_id });
    expect(await takeMessage(relayDir, SESSION)).toBe(MESSAGE.text);
    expect(await cancelMessage(relayDir, SESSION, MESSAGE.input_id)).toMatchObject({ message: null, handed: MESSAGE.input_id });
  });

  it("hook の受け取りと同時に起きても、渡ったか取り消したかの一方だけになり、返す状態と食い違わない", async () => {
    for (let n = 0; n < 100; n += 1) {
      await putMessage(relayDir, SESSION, MESSAGE);
      const cancel = () => cancelMessage(relayDir, SESSION, MESSAGE.input_id);
      const take = () => takeMessage(relayDir, SESSION);
      const [state, text] = n % 2 === 0 ? await Promise.all([cancel(), take()]) : await Promise.all([take(), cancel()]).then(([a, b]) => [b, a] as const);
      expect(state.handed === MESSAGE.input_id).toBe(text !== null);
      expect(await listMessages(relayDir)).toMatchObject([{ message: null, handed: text === null ? null : MESSAGE.input_id }]);
      await putMessage(relayDir, SESSION, null);
    }
  });
});
