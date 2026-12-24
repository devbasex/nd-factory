import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import missionScenarioFiles from "@nd-factory/contracts/generated/mission-scenario-files.json" with { type: "json" };
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// ミッションシナリオの手順書を、コンテナの中の利用者（会話の AI）が書き換えられないこと（docs/nd-factory/mission-scenarios.md の「守り」。#2199）。
// 本物のコンテナ（--cap-drop ALL・no-new-privileges）に、手元の session.sh の mission-scenarios の手順を root で打って置く。
// 親のフォルダは、セッションのイメージと同じ 755 の root のものにする（docker exec の umask に任せない）
// イメージは ND_SESSION_IMAGE（無ければ bash・python3・node の利用者の入った node:bookworm）。打つには Docker が要る

const SESSION_SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const IMAGE = process.env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
const CONTAINER = `nd-mission-scenarios-it-${randomBytes(4).toString("hex")}`;
const PLACE = "/opt/nd-session/mission-scenarios";
const SKILL = `${PLACE}/skills/setup/SKILL.md`;

const docker = (args: readonly string[], input = "") => spawnSync("docker", [...args], { encoding: "utf8", input, timeout: 120_000 });
function must(args: readonly string[], input?: string): string {
  const result = docker(args, input);
  if (result.status !== 0) throw new Error(`docker ${args[0] ?? ""} が失敗した: ${result.stderr}`);
  return result.stdout;
}
const place = (files: Readonly<Record<string, string>>): string => must(["exec", "--interactive", "--user", "0", CONTAINER, "bash", "/opt/nd-session/session.sh", "mission-scenarios"], JSON.stringify(files));
const asUser = (command: string) => docker(["exec", CONTAINER, "bash", "-c", command]);

describe("ミッションシナリオの手順書", () => {
  beforeAll(() => {
    must(["run", "-d", "--name", CONTAINER, "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "node", "--entrypoint", "sleep", IMAGE, "infinity"]);
    must(["exec", "--interactive", "--user", "0", CONTAINER, "sh", "-c", "install -d -m 755 /opt/nd-session && cat > /opt/nd-session/session.sh"], readFileSync(SESSION_SCRIPT, "utf8"));
    place(missionScenarioFiles);
  });
  afterAll(() => {
    docker(["rm", "-f", CONTAINER]);
  });

  it("中の利用者は読めるが、書き換え・追加・削除・置き換えのどれもできない", () => {
    expect(asUser(`cat ${SKILL}`).stdout).toBe(missionScenarioFiles["skills/setup/SKILL.md"]);
    for (const command of [`echo x >> ${SKILL}`, `chmod u+w ${SKILL}`, `rm -f ${SKILL}`, `mkdir ${PLACE}/skills/other`, `mv ${PLACE} ${PLACE}.old`]) expect(asUser(command).status, command).not.toBe(0);
    expect(asUser(`cat ${SKILL}`).stdout).toBe(missionScenarioFiles["skills/setup/SKILL.md"]);
  });

  it("権限を絞った root でも、置き直しと取り除きができる", () => {
    place({ "skills/next/SKILL.md": "次の版" });
    expect(asUser(`cd ${PLACE} && find . -type f`).stdout).toBe("./skills/next/SKILL.md\n");
    place({});
    expect(asUser(`test -e ${PLACE}`).status).not.toBe(0);
  });
});
