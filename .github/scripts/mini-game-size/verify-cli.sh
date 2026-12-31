#!/usr/bin/env bash
set -euo pipefail

if ! [[ "$CLI_SHA256" =~ ^[a-fA-F0-9]{64}$ ]]; then
    echo "::error::MINIGAME_SIZE_CLI_SHA256 must contain exactly 64 hexadecimal digits."
    exit 1
fi

verify_zip() {
    printf '%s  cli.zip\n' "$CLI_SHA256" | sha256sum --check -
}

if [[ "$CACHE_HIT" == true && -f cli.zip && ! -L cli.zip ]]; then
    if verify_zip; then
        echo 'Verified Windows CLI cache hit'
        exit 0
    fi
    echo '::warning::Cached CLI digest mismatch. Downloading the pinned archive.'
fi

# Discard partial restores, links and non-exact key matches.
rm -f -- cli.zip
opts=(--proto '=https')
if [[ "$CLI_SOURCE" == manual ]]; then opts+=(--location --proto-redir '=https'); fi
echo 'Downloading Windows CLI ZIP'
curl --fail --silent --show-error --globoff --retry 2 --retry-all-errors "${opts[@]}" --output cli.zip -- "$CLI_URL"
verify_zip
