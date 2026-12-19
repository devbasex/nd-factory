# セッションのコンテナの土台のイメージ（docs/nd-factory/detail/session-images.md の「イメージ」）。版の決まったものだけを入れる。
# Claude Code と NDF は入れない（Dockerfile が重ねる。反映のパイプラインが前もって組み立て、置き場に無ければマシンの上で組み立てる）
FROM docker:29-cli@sha256:7033d6e9290fd5ef08d3844decb87257ec87670a62865d5be57f8fa10bbb3a08 AS docker
FROM ghcr.io/astral-sh/uv:0.13.7@sha256:96f40d3904aad8d0bd010539001d36c8e2188b981e1334471a90c4a1d93bb490 AS uv
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update \
  && apt-get install -y --no-install-recommends acl ca-certificates curl git jq less locales openssh-client procps python3 tmux unzip xz-utils \
  && curl -fsSLo /usr/share/keyrings/githubcli.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  && echo "deb [signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*
# 画面の e2e のための、Chromium の起動に要るライブラリと日本語のフォント。セッションの利用者は管理者の権限を持たず、後から入れられない。
# ブラウザーは、プロジェクトごとに版が違うので入れない。ライブラリは、Playwright の install-deps が Debian 12 の Chromium に入れるものと同じ
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-ipafont-gothic \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 \
    libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
COPY --from=uv /uv /uvx /usr/local/bin/
