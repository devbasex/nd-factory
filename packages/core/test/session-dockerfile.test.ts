import { describe, expect, it } from "vitest";
import { SESSION_DOCKERFILE_MAX_BYTES, sessionDockerfileViolations } from "../src/session-dockerfile.ts";

// プロジェクトの Dockerfile の守りの検査（docs/nd-factory/detail/project-images.md の「守り」）。値はどれも作り物

const HEAD = "ARG ND_SESSION_IMAGE\n";

describe("sessionDockerfileViolations", () => {
  it.each([
    ["${} の FROM", `${HEAD}FROM \${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get update && apt-get install -y postgresql-client\n`],
    ["$ の FROM", `${HEAD}FROM $ND_SESSION_IMAGE\n`],
    ["前の段の名前の FROM・COPY --from・RUN --mount の from", `${HEAD}FROM \${ND_SESSION_IMAGE} AS Tools\nRUN echo a > /a\nFROM tools\nCOPY --from=tools /a /b\nRUN --mount=type=bind,from=tools,source=/a,target=/c cat /c\n`],
  ])("%s は通す", (_, text) => {
    expect(sessionDockerfileViolations(text)).toEqual([]);
  });

  it("共通のイメージでない FROM と、後の段の名前を先に使う FROM を断る", () => {
    expect(sessionDockerfileViolations(`${HEAD}FROM debian:bookworm\nFROM later\nFROM \${ND_SESSION_IMAGE} AS later\n`)).toEqual([
      { rule: "from", line: 2 },
      { rule: "from", line: 3 },
    ]);
  });

  it("前の段でない COPY --from と RUN --mount の from を断る", () => {
    expect(sessionDockerfileViolations(`${HEAD}FROM \${ND_SESSION_IMAGE}\nCOPY --from=alpine /etc/os-release /a\nRUN --mount=type=bind,from=busybox,target=/b ls /b\n`)).toEqual([
      { rule: "copy_from", line: 3 },
      { rule: "mount_from", line: 4 },
    ]);
  });

  it("# syntax= の指示と ONBUILD を断る", () => {
    expect(sessionDockerfileViolations(`# syntax=docker/dockerfile:1\n${HEAD}FROM \${ND_SESSION_IMAGE}\nONBUILD RUN echo a\n`)).toEqual([
      { rule: "syntax", line: 1 },
      { rule: "onbuild", line: 4 },
    ]);
  });

  it("秘密の形に当たる中身を、その行で断る", () => {
    expect(sessionDockerfileViolations(`${HEAD}FROM \${ND_SESSION_IMAGE}\nENV TOKEN=${"ghp_"}${"x".repeat(36)}\n`)).toEqual([{ rule: "secret", line: 3 }]);
  });

  it("大きさの上限を超えたら、中身を読まずに断る", () => {
    expect(sessionDockerfileViolations(`${HEAD}FROM \${ND_SESSION_IMAGE}\n#${"a".repeat(SESSION_DOCKERFILE_MAX_BYTES)}\n`)).toEqual([{ rule: "too_large", line: 1 }]);
  });
});
