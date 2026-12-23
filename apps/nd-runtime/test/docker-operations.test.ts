import { expect, it } from "vitest";
import { runDockerOperation } from "../src/docker-operations.ts";
import { fakePartDocker } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// Docker の決めた操作（#1765）。一覧に無い名前・ほかのコンテナ・形の違う引数を断り、管理者で打たない

const setup = () => {
  const docker = fakePartDocker("/nonexistent");
  const add = (name: string, machine: string, role: string): void => void docker.containers.set(name, { running: true, labels: { "dev.nd-factory.machine": machine, "dev.nd-factory.role": role }, image: "x" });
  add("own", MACHINE_ID, "session");
  add("other-machine", "mch_other", "session");
  add("nd-runtime", MACHINE_ID, "runtime");
  add("dev", "", "");
  return { docker, run: async (params: unknown) => await runDockerOperation({ docker: docker.run, machineId: MACHINE_ID }, params) };
};

it("コンテナの ID と、動いているかを返す", async () => {
  expect(await setup().run({ name: "container_states" })).toContainEqual({ id: "id-own", running: true });
});

it("自分のマシンのセッションのコンテナの中で、セッションの利用者としてコマンドを打つ", async () => {
  const { docker, run } = setup();
  await run({ name: "session_exec", container: "own", command: ["cat", "--privileged"] });
  // コマンドは確かめたコンテナの ID の後ろにだけ置くので、docker のオプションにならない
  expect(docker.calls.at(-1)).toEqual(["exec", "--user", "node", "id-own", "cat", "--privileged"]);
});

it.each([
  ["一覧に無い名前", { name: "run", image: "alpine" }],
  ["ほかのマシンのコンテナ", { name: "session_exec", container: "other-machine", command: ["id"] }],
  ["セッションでない自分のコンテナ", { name: "session_exec", container: "nd-runtime", command: ["id"] }],
  ["開発コンテナ", { name: "session_exec", container: "dev", command: ["id"] }],
  ["無いコンテナ", { name: "session_exec", container: "missing", command: ["id"] }],
  ["オプションの形の名前", { name: "session_exec", container: "--privileged", command: ["id"] }],
  ["利用者の指定", { name: "session_exec", container: "own", command: ["id"], user: "0" }],
  ["引数の無い頼み", null],
])("%sを断り、docker exec を打たない", async (_, params) => {
  const { docker, run } = setup();
  await expect(run(params)).rejects.toMatchObject({ name: "Error", code: -32602 });
  expect(docker.calls.filter(([command]) => command === "exec")).toEqual([]);
});
