#!/usr/bin/env bash
# macOS: double-click in Finder.
project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 1
bash "$project_root/source/scripts/tools/with-local-tools.sh" node "$project_root/source/scripts/start/launch.cjs" "$@"
result=$?
if [ "$result" -ne 0 ] && [ "$result" -lt 128 ] && [ -t 0 ]; then
  printf '\n启动失败。请查看上方的具体错误。需要协助时，请附上启动日志（如果已生成）。\n按回车关闭…'
  read -r _
fi
exit "$result"
