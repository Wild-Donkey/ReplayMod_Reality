#!/usr/bin/env bash
project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 1
export REPLAYMOD_REBUILD_NATIVE=1
exec "$project_root/Start-macOS.command" "$@"
