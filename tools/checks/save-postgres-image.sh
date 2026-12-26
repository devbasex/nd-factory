#!/usr/bin/env bash
# CI のテストが使う PostgreSQL のイメージを配布元から取り、docker load で読めるファイルにする。
# 打つのは GitHub Actions のキャッシュに写しが無い回だけ（ci.yml の check-test と postgres-image.yml）。
# キャッシュの鍵はこのファイルの要約値なので、イメージを変えると写しも作り直す。
#   使い方: tools/checks/save-postgres-image.sh <書き出すファイル>
set -euo pipefail

# 要約値は Renovate が上げる。メジャー版は本番の Aurora と同じにする（infra/lib/progress-db.ts。tools/test/version-pins.test.ts が確かめる）
IMAGE=public.ecr.aws/docker/library/postgres:16@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084
# 要約値だけで取ったイメージは、読み戻すと名前を失う。check-test はこの名前で起こす
LOCAL_NAME=nd-ci-postgres

pull() {
  for wait_s in 0 5 15; do
    sleep "$wait_s"
    docker pull --quiet "$IMAGE" && return 0
  done
  echo "PostgreSQL のイメージを取れない: $IMAGE" >&2
  return 1
}

pull
docker tag "$IMAGE" "$LOCAL_NAME"
docker save --output "$1" "$LOCAL_NAME"
