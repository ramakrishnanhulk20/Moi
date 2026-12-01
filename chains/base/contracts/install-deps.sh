#!/bin/sh
# Installs the pinned Solidity libraries into lib/. lib/ is not committed and the
# libraries are not git submodules, so a fresh clone runs this once before forge build.
set -eu

OZ_TAG="v5.7.0"
FORGE_STD_TAG="v1.17.0"
# base-std has no release tags. This commit (26 Oct 2026) is the one read when the vault was designed.
BASE_STD_COMMIT="b97145b22f7152505c2bdc448fff69d710528d9a"

cd "$(dirname "$0")"

FORGE=""
for candidate in forge "$HOME/.foundry/bin/forge" "$HOME/.foundry/bin/forge.exe"; do
    if command -v "$candidate" >/dev/null 2>&1; then
        FORGE="$candidate"
        break
    fi
done
if [ -z "$FORGE" ]; then
    echo "install-deps: forge not found. Install Foundry from https://getfoundry.sh and run foundryup." >&2
    exit 1
fi

# install_tagged <dir> <repo> <tag>
# The release's own package.json carries its version, so an existing copy is checked against it.
install_tagged() {
    dir="lib/$1"
    want="${3#v}"
    if [ -d "$dir" ]; then
        if grep -q "\"version\": \"$want\"" "$dir/package.json" 2>/dev/null; then
            echo "install-deps: $1 already at $3"
            return 0
        fi
        echo "install-deps: $dir exists but is not $3. Delete it and run this script again." >&2
        exit 1
    fi
    "$FORGE" install --no-git "$2@$3"
    if ! grep -q "\"version\": \"$want\"" "$dir/package.json"; then
        echo "install-deps: $dir did not install at $3." >&2
        exit 1
    fi
}

# install_commit <dir> <repo> <commit>
# base-std ships no version file and --no-git leaves no .git behind, so this script records the
# commit it installed. A copy without that record, or with a different one, is refused.
install_commit() {
    dir="lib/$1"
    marker="$dir/.pinned-commit"
    if [ -d "$dir" ]; then
        if [ "$(cat "$marker" 2>/dev/null)" = "$3" ]; then
            echo "install-deps: $1 already at $3"
            return 0
        fi
        echo "install-deps: $dir exists but was not installed at $3 by this script. Delete it and run this script again." >&2
        exit 1
    fi
    "$FORGE" install --no-git "$2@$3"
    if [ ! -f "$dir/src/StdPrecompiles.sol" ]; then
        echo "install-deps: $dir did not install at $3." >&2
        exit 1
    fi
    printf '%s\n' "$3" > "$marker"
}

install_tagged openzeppelin-contracts OpenZeppelin/openzeppelin-contracts "$OZ_TAG"
install_tagged forge-std foundry-rs/forge-std "$FORGE_STD_TAG"
install_commit base-std base/base-std "$BASE_STD_COMMIT"
echo "install-deps: done"
