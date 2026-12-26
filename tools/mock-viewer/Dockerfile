# モックの閲覧のコンテナ。ビルドの文脈は npm run mock:up が tools/mock-viewer と docs/nd-factory/mock と、
# モックが読む形の正本のデータ（オンボーディングのシナリオの定義と上限）だけを tar で渡す
FROM node:24-alpine
WORKDIR /app
RUN printf '{"type":"module","private":true}\n' > package.json \
  && npm install --no-audit --no-fund --omit=dev playwright-core@1.66.1 \
  && npm cache clean --force
COPY tools/mock-viewer/src/ ./src/
COPY docs/nd-factory/mock/ /srv/mock/
# オンボーディングのモックは ../../../../packages/contracts/data/ を読む。配る根の下の同じパスに置く
COPY packages/contracts/data/scenarios/ /srv/mock/packages/contracts/data/scenarios/
COPY packages/contracts/data/onboarding-limits.json /srv/mock/packages/contracts/data/
USER node
ENV MOCK_ROOT=/srv/mock
CMD ["node", "src/viewer.ts"]
