# セッションのコンテナの土台のイメージ（docs/nd-factory/detail/session-images.md の「イメージ」）。版を固定せず、組み立てた時点の最新を使う。
# Claude Code と NDF は入れない（Dockerfile が重ねる。反映のパイプラインが前もって組み立て、置き場に無ければマシンの上で組み立てる）。
# Debian の版（bookworm）だけは指定する。下の Chromium のライブラリの名前が Debian の版ごとに違うため（session-images.md の「メジャー版の扱い」）
FROM docker:cli AS docker
FROM ghcr.io/astral-sh/uv:latest AS uv
FROM node:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends acl ca-certificates curl git jq less locales openssh-client procps python3 tmux unzip xz-utils \
  && curl -fsSLo /usr/share/keyrings/githubcli.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  && echo "deb [signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*
# ブラウザーの e2e のための、Chromium の起動に要るライブラリと日本語のフォント。セッションの利用者は管理者の権限を持たず、後から入れられない。
# ブラウザーは、プロジェクトごとに版が違うので入れない。ライブラリは、Playwright の install-deps が Debian 12 の Chromium に入れるものと同じ
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-ipafont-gothic \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 \
    libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
COPY --from=uv /uv /uvx /usr/local/bin/
