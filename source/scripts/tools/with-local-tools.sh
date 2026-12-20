#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="$project_root/../.tools/node/bin:$project_root/../.tools/ffmpeg-native/bin:$project_root/../.tools/ffmpeg:$project_root/../.tools/gpac-package/tmppkg.pkg/Payload/GPAC.app/Contents/MacOS:$PATH"

if [[ "$OSTYPE" == darwin* ]]; then
  # Finder launches .command files without the interactive shell's Homebrew PATH.
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/Applications/CMake.app/Contents/bin"
  if ! command -v cmake >/dev/null; then
    for bin in "$project_root"/../.tools/cmake-*-macos-*/CMake.app/Contents/bin; do
      if [[ -x "$bin/cmake" ]]; then
        export PATH="$bin:$PATH"
        break
      fi
    done
  fi
fi

exec "$@"
