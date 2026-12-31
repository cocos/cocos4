#!/usr/bin/env bash
set -euo pipefail

# Resolve in the engine checkout, even when this helper comes from the PR's scripts.
# Keep the assignment separate so a failed resolver stops the step before checkout.
version=$(node .github/workflows/get-native-external-version.js)
if [[ -z "$version" || "$version" == undefined || "$version" == null || "$version" =~ [[:space:][:cntrl:]] ]]; then
    echo '::error::Expected a non-empty, single-line checkout ref in native/external-config.json.'
    exit 1
fi
printf 'EXT_VERSION=%s\n' "$version" >> "$GITHUB_ENV"
