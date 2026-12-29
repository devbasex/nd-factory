import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandResult, CommandRunner } from "../../src/command.ts";
import { MACHINE_ID } from "../support.ts";

// PC を切り離すテストの偽の Docker。nd-factory のものに、利用者のコンテナ・イメージ・ボリュームを混ぜてある

export const COLLECTOR = "nd-relay-collector";
export const A = "ses_00000000-0000-7000-8000-00000000000a";
export const B = "ses_00000000-0000-7000-8000-00000000000b";
export const OTHER_MACHINE = "mch_0190a0b0-0000-7000-8000-0000000000ff";
export const RELAY = "nd-relay";
const RUNTIME_STATE = "nd-runtime-state";

export type Container = { machine?: string; session?: string; role?: string; image: string; running: boolean; volumes: string[] };
type Volume = { machine?: string; session?: string };
type Image = { repository: string; tag: string; labeled: boolean };
/** 数える手順が返す 1 行 */
export type Row = [kind: "repo" | "files" | "earlier", path: string, url: string, changes: number, commits: number, stashes: number, unknown: number, digest: string];

export const WEB: Row = ["repo", "web", "https://github.com/acme/web.git", 2, 1, 0, 0, "d1"];
export const FILES: Row = ["files", "", "", 1, 0, 0, 0, "d2"];
export const EARLIER: Row = ["earlier", ".nd/earlier/20261201T000000Z", "", 7, 0, 0, 0, "d3"];

const session = (id: string, running: boolean): [string, Container][] => [
  [`nd-${id}`, { machine: MACHINE_ID, session: id, role: "session", image: "nd-session:1", running, volumes: [`nd-${id}-work`, `nd-auth-${MACHINE_ID}`, RELAY] }],
  [`nd-${id}-docker`, { machine: MACHINE_ID, session: id, role: "docker", image: "docker:dind-rootless", running, volumes: [`nd-${id}-docker`] }],
];

export function fakeDocker(rows: Record<string, Row[]> = {}) {
  const containers = new Map<string, Container>([
    ...session(A, true),
    ...session(B, false),
    [COLLECTOR, { image: "node:alpine", running: true, volumes: [RELAY] }],
    ["nd-runtime", { machine: MACHINE_ID, role: "runtime", image: "node:24", running: true, volumes: [RELAY, RUNTIME_STATE] }],
    ["my-postgres", { image: "postgres", running: true, volumes: ["pgdata"] }],
    ["my-dev", { image: "my-dev", running: true, volumes: [] }],
  ]);
  const volumes = new Map<string, Volume>([
    ...[A, B].flatMap((id): [string, Volume][] => ["work", "docker", "exchange"].map((kind) => [`nd-${id}-${kind}`, { machine: MACHINE_ID, session: id }])),
    [`nd-auth-${MACHINE_ID}`, { machine: MACHINE_ID, session: "shared" }],
    [RELAY, {}],
    [RUNTIME_STATE, { machine: MACHINE_ID }],
    ["pgdata", {}],
    ["nd-notes", {}],
  ]);
  const images = new Map<string, Image>([
    ["i1", { repository: "nd-session-base", tag: "1", labeled: true }],
    ["i2", { repository: "nd-session", tag: "1", labeled: true }],
    ["i3", { repository: "nd-project", tag: "1", labeled: true }],
    ["i4", { repository: "<none>", tag: "<none>", labeled: true }],
    ["i5", { repository: "postgres", tag: "17", labeled: false }],
    ["i6", { repository: "my-dev", tag: "latest", labeled: true }],
  ]);
  const calls: string[][] = [];
  const scripts: string[][] = [];
  const hooks: string[] = [];
  let failSave = false;
  /** コンテナの中で `pgrep -x git` が「ある」を返す残りの回数 */
  let gitBusy = 0;
  const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
  const no = (stderr: string): CommandResult => ({ code: 1, stdout: "", stderr });
  const idOf = (name: string): string => `id-${name}`;
  const byRef = (ref: string): [string, Container] | undefined => [...containers.entries()].find(([name]) => name === ref || idOf(name) === ref);
  const valueOf = (args: readonly string[], flag: string): string[] => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));

  const runner: CommandRunner = async (args) => {
    calls.push([...args]);
    const [first = "", second = ""] = args;
    const format = valueOf(args, "--format")[0] ?? "";
    const filters = valueOf(args, "--filter");
    if (first === "ps") {
      const found = [...containers.entries()].filter(
        ([, c]) =>
          (args.includes("--all") || c.running) &&
          filters.every((f) => (f === `label=dev.nd-factory.machine=${MACHINE_ID}` ? c.machine === MACHINE_ID : f === "label=dev.nd-factory.role=session" ? c.role === "session" : f.startsWith("volume=") ? c.volumes.includes(f.slice("volume=".length)) : true)),
      );
      return ok(
        found
          .map(([name, c]) =>
            format
              .replace("{{.ID}}", idOf(name))
              .replace("{{.Names}}", name)
              .replace("{{.Image}}", c.image)
              .replace('{{.Label "dev.nd-factory.machine"}}', c.machine ?? "")
              .replace('{{.Label "dev.nd-factory.session"}}', c.session ?? "")
              .replace('{{.Label "dev.nd-factory.repository"}}', c.role === "session" ? "acme/web" : ""),
          )
          .join("\n"),
      );
    }
    if (first === "volume" && second === "ls") {
      return ok(
        [...volumes.entries()]
          .filter(([, v]) => filters.length === 0 || v.machine === MACHINE_ID)
          .map(([name, v]) => format.replace("{{.Name}}", name).replace('{{.Label "dev.nd-factory.machine"}}', v.machine ?? "").replace('{{.Label "dev.nd-factory.session"}}', v.session ?? ""))
          .join("\n"),
      );
    }
    if (first === "image" && second === "ls") return ok([...images.entries()].filter(([, i]) => i.labeled).map(([id, i]) => `${id}\t${i.repository}\t${i.tag}`).join("\n"));
    if (first === "container" && second === "inspect") {
      const found = byRef(args.at(-1) ?? "");
      return found === undefined ? no("No such container") : ok(format.includes("Image") ? found[1].image : String(found[1].running));
    }
    if (first === "exec" && args.includes("pgrep")) {
      gitBusy -= 1;
      return gitBusy >= 0 ? ok("12 git push") : no("");
    }
    if (first === "exec" && args.some((a) => a.includes("managed-settings.d"))) hooks.push(args[3] ?? "");
    if (first === "stop") {
      const found = byRef(second);
      if (found !== undefined) found[1].running = false;
    }
    if (first === "run") {
      const work = /src=nd-(ses_[^,]+)-work/.exec(args.join(" "))?.[1] ?? "";
      const own = args.slice(args.indexOf("bash", args.indexOf("-c")) + 1);
      if (own.length === 1) return ok([...(rows[work] ?? []).flat().map(String), "end", ""].join("\0"));
      scripts.push(own);
      if (failSave) return { code: 1, stdout: "", stderr: "remote: push を断りました" };
      return own[0] === "push" ? ok(`${own[3]}-1\n`) : ok(`${createHash("sha256").update("saved").digest("hex")}  repository.bundle\n`);
    }
    if (first === "cp") await writeFile(join(args[2] ?? "", "repository.bundle"), "saved");
    if (first === "rm" && args.includes("--volumes")) {
      for (const ref of args.slice(2)) {
        const found = byRef(ref);
        if (found !== undefined && !found[1].running) containers.delete(found[0]);
      }
    }
    if (first === "volume" && second === "rm") for (const name of args.slice(2)) if (![...containers.values()].some((c) => c.volumes.includes(name))) volumes.delete(name);
    if (first === "image" && second === "rm") for (const ref of args.slice(2)) for (const [id, i] of images) if (id === ref || `${i.repository}:${i.tag}` === ref) images.delete(id);
    return ok();
  };
  return { runner, calls, scripts, hooks, containers, volumes, images, rows, failSaves: (fail: boolean) => void (failSave = fail), busyGit: (times: number) => void (gitBusy = times) };
}
export type FakeDocker = ReturnType<typeof fakeDocker>;

export const removals = (docker: FakeDocker): string[][] => docker.calls.filter(([first = "", second = "", ...rest]) => (first === "rm" && !rest.concat(second).some((a) => a.startsWith("nd-detach-"))) || first === "rmi" || second === "rm" || second === "prune");
export const kept = (docker: FakeDocker) => ({ containers: [...docker.containers.keys()], volumes: [...docker.volumes.keys()], images: [...docker.images.keys()] });
export const USERS_OWN = { containers: ["my-postgres", "my-dev"], volumes: ["pgdata", "nd-notes"], images: ["i5", "i6"] };
