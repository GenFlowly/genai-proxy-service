#!/usr/bin/env bash
# Builds an app's image on Fly's builder, pushes it to the app's registry and prints its reference
# for `flyctl deploy --image`. Run it in the folder the image is built from.
#
#   build_fly_image.sh <app> <config> [build options of flyctl deploy]
#
# A build releases nothing, so it is tried again when the builder drops it. A release never is: a
# second try could hide a health check that failed.
set -euo pipefail

app=${1:?usage: build_fly_image.sh <app> <config> [build options]}
config=${2:?usage: build_fly_image.sh <app> <config> [build options]}
shift 2
label="$GITHUB_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"

for pause in 15 45 0; do
  if timeout 20m flyctl deploy --build-only --push --app "$app" --config "$config" --image-label "$label" "$@" >&2; then
    echo "registry.fly.io/$app:$label"
    exit 0
  fi
  echo "::warning::the build of $app's image failed" >&2
  sleep "$pause"
done
echo "::error::the image of $app could not be built" >&2
exit 1
