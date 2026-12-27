import { expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { type DockerOperationDeps, runDockerOperation } from "../src/docker-operations.ts";
import { sessionNames } from "../src/session-containers.ts";
import { fakePartDocker } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// Docker の決めた操作（#1765）。一覧に無い名前・ほかのコンテナ・形の違う引数を断り、管理者で打たない

const OWN = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TAKEN = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const NOT_SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000a3";
const MISSING = "ses_01890a5d-ac96-774b-bcce-0000000000a4";
const nameOf = (id: string): string => sessionNames(id, MACHINE_ID).container;
const exec = (over: object = {}) => ({ name: "session_exec", session_id: OWN, command: "cat", args: [], timeout_ms: 1_000, ...over });

const setup = (over: Partial<DockerOperationDeps> = {}) => {
  const docker = fakePartDocker("/nonexistent");
  const add = (name: string, machine: string, role: string): void => void docker.containers.set(name, { running: true, labels: { "dev.nd-factory.machine": machine, "dev.nd-factory.role": role }, image: "x" });
  add(nameOf(OWN), MACHINE_ID, "session");
  // 名前が同じでも、ラベルが違えば相手にしない
  add(nameOf(TAKEN), "mch_other", "session");
  add(nameOf(NOT_SESSION), MACHINE_ID, "runtime");
  return { docker, run: async (params: unknown) => await runDockerOperation({ docker: docker.run, machineId: MACHINE_ID, maskOf: async () => null, ...over }, params) };
};

it("コンテナの ID と、動いているかを返す", async () => {
  expect(await setup().run({ name: "container_states" })).toContainEqual({ id: `id-${nameOf(OWN)}`, running: true });
});

it("自分のマシンのセッションのコンテナの中で、セッションの利用者としてコマンドを打つ", async () => {
  const { docker, run } = setup();
  await run(exec({ args: ["--privileged"], cwd: "/work/web" }));
  // コマンドは確かめたコンテナの ID の後ろにだけ置くので、docker のオプションにならない
  expect(docker.calls.at(-1)).toEqual(["exec", "--workdir", "/work/web", "--user", "node", `id-${nameOf(OWN)}`, "cat", "--privileged"]);
});

it("時間切れは種類だけを返し、`ndf` の失敗の出力からは、渡したシークレットの値を伏せてからコンテナの部分へ返す", async () => {
  const { docker } = setup();
  const failing = (result: () => ReturnType<CommandRunner>): CommandRunner => async (args) => (args[0] === "exec" ? await result() : await docker.run(args));
  const timedOut = setup({ docker: failing(() => Promise.reject(Object.assign(new Error("docker exec …"), { code: "ETIMEDOUT" }))) });
  expect(await timedOut.run(exec())).toEqual({ error: "ETIMEDOUT" });

  const leaky = failing(async () => ({ code: 1, stdout: "", stderr: "token=値そのもの" }));
  const known = setup({ docker: leaky, maskOf: async () => (text) => text.replaceAll("値そのもの", "***") });
  expect(await known.run(exec({ command: "ndf" }))).toMatchObject({ code: 1, stderr: "token=***" });
  // 渡した値が分からなければ、出力を渡さない
  expect(await setup({ docker: leaky }).run(exec({ command: "ndf" }))).toMatchObject({ code: 1, stderr: "" });
});

it.each([
  ["一覧に無い名前", { name: "run", image: "alpine" }],
  ["ほかのマシンのコンテナ", exec({ session_id: TAKEN })],
  ["セッションでない自分のコンテナ", exec({ session_id: NOT_SESSION })],
  ["無いコンテナ", exec({ session_id: MISSING })],
  ["セッションの ID でないコンテナの名前", exec({ session_id: "nd-runtime" })],
  ["オプションの形の名前", exec({ session_id: "--privileged" })],
  ["オプションの形のコマンド", exec({ command: "--privileged" })],
  ["利用者の指定", exec({ user: "0" })],
  ["引数の無い頼み", null],
])("%sを断り、docker exec を打たない", async (_, params) => {
  const { docker, run } = setup();
  await expect(run(params)).rejects.toMatchObject({ name: "Error", code: -32602 });
  expect(docker.calls.filter(([command]) => command === "exec")).toEqual([]);
});
