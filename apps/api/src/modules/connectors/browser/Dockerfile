# ブラウザーの関数のイメージ（docs/nd-factory/connector-connections.md の「ブラウザーの関数」）。ビルドの文脈は infra/lib/connector-browser.ts が作り、
# この Dockerfile・束ねた関数（index.js）・playwright-core の版だけの package.json を入れる
FROM public.ecr.aws/lambda/nodejs:24
# Chromium が使うライブラリ
RUN dnf install -y alsa-lib at-spi2-atk atk cups-libs dbus-libs libX11 libXcomposite libXdamage libXext libXfixes libXrandr libdrm libxcb libxkbcommon mesa-libgbm nspr nss pango \
  && dnf clean all
# 表示を持たない Chromium（headless shell）だけを入れる。/root の下は、関数を動かす利用者から読めない
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
  && npx playwright-core install --only-shell chromium \
  && rm -rf /root/.npm
COPY index.js ./
# Lambda で書けるのは /tmp だけ
ENV HOME=/tmp
CMD ["index.handler"]
