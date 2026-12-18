#!/usr/bin/env bash
# Pull a Docker official image without depending on Docker Hub alone.
#
# 16.12.2026 Docker Hub answered 429 to GitHub runners and stopped every release.
# The same official images are published by Docker on Amazon ECR Public and are
# cached by Google, so try each registry in turn, then start over after a pause.
#
# Usage: pull-image.sh postgres:16-alpine
set -uo pipefail
image="${1:?image name required, for example postgres:16-alpine}"
rounds="${PULL_ROUNDS:-4}"
pause="${PULL_PAUSE_SECONDS:-20}"
for ((round = 1; round <= rounds; round++)); do
  for registry in public.ecr.aws/docker/library mirror.gcr.io/library docker.io/library; do
    if timeout --kill-after=10s 120s docker pull --quiet "$registry/$image" &&
      docker tag "$registry/$image" "$image"; then
      echo "$image: $registry"
      exit 0
    fi
    echo "::warning::$registry/$image unavailable (round $round of $rounds)"
  done
  if ((round < rounds)); then sleep $((pause * round)); fi
done
echo "::error::$image unavailable in every registry"
exit 1
