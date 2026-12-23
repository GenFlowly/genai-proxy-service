#!/bin/sh
# Copies the proxy's instruction render fixtures into the iOS test bundle.
# InstructionRendererTests fails while the copy differs from the proxy's file.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
source="$here/../../genai-proxy-server/src/test/resources/render-fixtures/cases.json"
target="$here/../AI WrapperTests/RenderFixtures/render_cases.json"
cp "$source" "$target"
echo "Copied $(basename "$source") to $target"
