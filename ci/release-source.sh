#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid commit SHA' >&2; exit 1; }
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]] || { echo 'Checkout does not match event' >&2; exit 1; }
if [[ ${GITHUB_REF:-} == refs/tags/* ]]; then
  tag=${GITHUB_REF#refs/tags/}
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.+-][0-9A-Za-z.-]+)?$ ]] || { echo 'Invalid release tag' >&2; exit 1; }
  [[ $(git rev-parse --verify "${GITHUB_REF}^{commit}") == "$GITHUB_SHA" ]] || { echo 'Tag does not match event' >&2; exit 1; }
  version=${tag#v}
elif [[ ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_REF:-} == refs/heads/* ]]; then
  version="snapshot-${GITHUB_SHA}"
else
  echo 'Expected a version tag or manual branch run' >&2
  exit 1
fi
[[ ! -e dist ]] || { echo 'Output directory already exists' >&2; exit 1; }
mkdir dist
archive="dist/letsseal-source-${version}.tar.gz"
git archive --format=tar --prefix="letsseal-${version}/" "$GITHUB_SHA" | gzip -n -9 > "$archive"
printf 'version=%s\narchive=%s\n' "$version" "$archive" >> "${GITHUB_OUTPUT:?}"
