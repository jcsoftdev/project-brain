#!/bin/sh
# project-brain installer — no Node, no Bun, no package manager.
#
# Downloads the prebuilt binary for this platform from the GitHub release and
# drops it on your PATH. The published binary is a `bun build --compile`
# artifact with the runtime, WASM grammars and templates embedded. The LanceDB
# library is separate: it goes to ~/.project-brain/native once and is downloaded
# again only when a release needs another version of it.
#
#   curl -fsSL https://raw.githubusercontent.com/jcsoftdev/project-brain/main/scripts/install.sh | sh
#
# Environment:
#   BRAIN_VERSION      tag to install (default: latest release)
#   BRAIN_INSTALL_DIR  where to put the binary (default: ~/.local/bin)
#
# Updating: re-run this script. `project-brain update` cannot drive this channel
# and will say so rather than guessing a package-manager command.

set -eu

REPO="jcsoftdev/project-brain"
INSTALL_DIR="${BRAIN_INSTALL_DIR:-$HOME/.local/bin}"
NATIVE_DIR="$HOME/.project-brain/native"
STAGING=""

die() {
  echo "error: $*" >&2
  exit 1
}

# --- platform → release asset -------------------------------------------------
# Keep in step with the build matrix in .github/workflows/release.yml. A target
# in one and not the other is asserted against by tests/distribution/install-script.test.ts.
detect_asset() {
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Darwin)
      case "$arch" in
        arm64|aarch64) echo "project-brain-darwin-arm64" ;;
        x86_64)
          die "Intel macOS is not built. Only Apple Silicon (arm64) has a published binary.
  Install with a JavaScript package manager instead: npm install -g project-brain"
          ;;
        *) die "unsupported macOS architecture: $arch" ;;
      esac
      ;;
    Linux)
      case "$arch" in
        x86_64|amd64) echo "project-brain-linux-x64" ;;
        arm64|aarch64) echo "project-brain-linux-arm64" ;;
        *) die "unsupported Linux architecture: $arch" ;;
      esac
      ;;
    MINGW*|MSYS*|CYGWIN*)
      die "Windows is not supported by this script.
  Use Scoop:  scoop install project-brain
  or npm:     npm install -g project-brain"
      ;;
    *) die "unsupported operating system: $os" ;;
  esac
}

# --- resolve version ----------------------------------------------------------
resolve_version() {
  if [ -n "${BRAIN_VERSION:-}" ]; then
    echo "$BRAIN_VERSION"
    return
  fi
  # Read the tag off the latest-release redirect: no jq, no API token.
  url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")"
  tag="${url##*/}"
  [ -n "$tag" ] && [ "$tag" != "latest" ] || die "could not determine the latest release tag"
  echo "$tag"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

is_published() {
  status="$(curl -sSLI -o /dev/null -w '%{http_code}' "$1")" || die "could not reach $1"
  case "$status" in
    200) return 0 ;;
    404) return 1 ;;
    *) die "unexpected HTTP status $status for $1" ;;
  esac
}

holds_lancedb() {
  set -- "$1/package.json" "$1"/lancedb.*.node
  [ -f "$1" ] && [ -f "$2" ]
}

install_lancedb() {
  read -r lancedb_version lancedb_url lancedb_sha256 < "$TMP/lancedb.txt" \
    || die "the release archive does not say which LanceDB library it needs"
  lancedb_dir="$NATIVE_DIR/$(basename "$lancedb_url" .tgz)"
  if holds_lancedb "$lancedb_dir"; then
    echo "  LanceDB $lancedb_version is already installed"
    return
  fi

  echo "  downloading LanceDB $lancedb_version (only when its version changes)…"
  curl -fSL --progress-bar "$lancedb_url" -o "$TMP/lancedb.tgz" || die "download failed: $lancedb_url"
  [ "$(sha256_of "$TMP/lancedb.tgz")" = "$lancedb_sha256" ] \
    || die "the LanceDB download does not match its checksum: $lancedb_url"

  mkdir -p "$NATIVE_DIR"
  STAGING="$(mktemp -d "$NATIVE_DIR/.staging.XXXXXX")"
  tar -xzf "$TMP/lancedb.tgz" -C "$STAGING" || die "could not extract the LanceDB library"
  rm -rf "$lancedb_dir"
  mv "$STAGING/package" "$lancedb_dir"
}

remove_other_lancedb_versions() {
  for installed in "${lancedb_dir%"$lancedb_version"}"*; do
    if [ -d "$installed" ] && [ "$installed" != "$lancedb_dir" ]; then rm -rf "$installed"; fi
  done
}

command -v curl >/dev/null 2>&1 || die "curl is required"

ASSET="$(detect_asset)"
VERSION="$(resolve_version)"
URL="https://github.com/$REPO/releases/download/$VERSION/$ASSET"

echo "project-brain $VERSION ($ASSET)"

TMP="$(mktemp -d)"
# Clean up on every exit path, including failure — a half-downloaded binary must
# never be left where a later run might treat it as complete.
trap 'rm -rf "$TMP" ${STAGING:+"$STAGING"}' EXIT INT TERM

echo "  downloading…"
if is_published "$URL.tar.gz"; then
  curl -fSL --progress-bar "$URL.tar.gz" -o "$TMP/release.tar.gz" || die "download failed: $URL.tar.gz"
  tar -xzf "$TMP/release.tar.gz" -C "$TMP" || die "could not extract $URL.tar.gz"
  mv "$TMP/$ASSET" "$TMP/project-brain"
else
  curl -fSL --progress-bar "$URL" -o "$TMP/project-brain" \
    || die "download failed: $URL
  That asset may not exist for this release. Check https://github.com/$REPO/releases/tag/$VERSION"
fi

chmod +x "$TMP/project-brain"

# Prove the binary runs on this machine BEFORE putting it on PATH. A wrong-arch
# or truncated download fails here instead of at first real use.
"$TMP/project-brain" --version >/dev/null 2>&1 \
  || die "the downloaded binary does not run on this machine (wrong architecture, or a truncated download)"

if [ -f "$TMP/lancedb.txt" ]; then install_lancedb; fi

mkdir -p "$INSTALL_DIR"
mv "$TMP/project-brain" "$INSTALL_DIR/project-brain"

if [ -f "$TMP/lancedb.txt" ]; then remove_other_lancedb_versions; fi

echo "  installed to $INSTALL_DIR/project-brain"

case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *)
    echo ""
    echo "  $INSTALL_DIR is not on your PATH. Add it:"
    echo "    export PATH=\"$INSTALL_DIR:\$PATH\""
    ;;
esac

echo ""
echo "  Next:  project-brain setup      # register MCP + install host skills"
echo "         project-brain init       # in a project"
