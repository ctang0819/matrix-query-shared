#!/bin/sh
# Matrix Query installer — macOS/Linux.
#
#   sh install.sh              full install (runtime + Codex plugin + wizard)
#   sh install.sh --runtime-only   only install/update the shared runtime
#   sh install.sh --no-open    do not open the browser at the end
#
# The zip layout:
#   runtime/   shared Node runtime (engine + node_modules, no credentials)
#   plugin/matrix-query           Codex/Qoder plugin shell (manifests, skills)
#   codex-marketplace/            local marketplace layout for `codex plugin add`
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET="${HOME}/.codex/matrix-query-shared"
NO_OPEN=0
RUNTIME_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --runtime-only) RUNTIME_ONLY=1 ;;
    --no-open) NO_OPEN=1 ;;
    *) echo "未知参数: $arg"; exit 1 ;;
  esac
done

echo "==> 安装共享运行时到 ${TARGET}"
if [ -d "${TARGET}/config" ]; then
  echo "    检测到已有配置，保留 config/（凭据不动）"
  cp -R "${TARGET}/config" "${HERE}/.config-backup.$$"
fi
mkdir -p "${TARGET}"
# 清掉旧脚本再拷贝，避免历史残留文件（如 .bak）继续被加载
rm -rf "${TARGET}/scripts" "${TARGET}/ui"
cp -R "${HERE}/runtime/scripts" "${TARGET}/scripts"
cp -R "${HERE}/runtime/ui" "${TARGET}/ui" 2>/dev/null || true
for f in package.json package-lock.json ARCHITECTURE.md; do
  [ -f "${HERE}/runtime/$f" ] && cp "${HERE}/runtime/$f" "${TARGET}/$f"
done
rm -rf "${TARGET}/node_modules"
cp -R "${HERE}/runtime/node_modules" "${TARGET}/node_modules"
if [ -d "${HERE}/.config-backup.$$" ]; then
  rm -rf "${TARGET}/config"
  cp -R "${HERE}/.config-backup.$$" "${TARGET}/config"
  rm -rf "${HERE}/.config-backup.$$"
else
  mkdir -p "${TARGET}/config" && chmod 700 "${TARGET}/config"
fi
chmod -R go-rwx "${TARGET}/config" 2>/dev/null || true

if [ "$RUNTIME_ONLY" = "1" ]; then
  echo "==> 运行时安装完成（跳过插件注册）"
  exit 0
fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] && [ -x "/Applications/Qoder.app/Contents/MacOS/Qoder" ]; then
  NODE_BIN="/Applications/Qoder.app/Contents/MacOS/Qoder"
  export ELECTRON_RUN_AS_NODE=1
fi
if [ -z "$NODE_BIN" ]; then
  echo "!! 未找到 node，请安装 Node.js 18+ 后重试插件注册。"
else
  if command -v codex >/dev/null 2>&1; then
    echo "==> 注册 Codex 本地插件市场并安装插件"
    codex plugin marketplace remove matrix-query-local >/dev/null 2>&1 || true
    codex plugin marketplace add "${HERE}/codex-marketplace" >/dev/null 2>&1 || echo "    (marketplace add 失败，可稍后手动执行)"
    codex plugin add "matrix-query@matrix-query-local" >/dev/null 2>&1 || codex plugin add matrix-query --marketplace matrix-query-local >/dev/null 2>&1 || echo "    (plugin add 失败，可运行: codex plugin list 查看)"
    codex plugin list 2>/dev/null | grep -i matrix || true
  else
    echo "==> 未检测到 codex CLI，跳过 Codex 插件注册"
  fi
  cat <<'QODER'

==> Qoder 安装：打开 Qoder → 设置 → 插件 → 本地安装，
    选择本目录下的 plugin/matrix-query（或整个 zip）。
    （若设置页支持 zip 直接安装，选择原始 zip 即可。）

QODER
fi

echo "==> 启动配置向导（安装/更新医院连接）"
"${NODE_BIN:-node}" "${TARGET}/scripts/config-ui-server.mjs" &
CONFIG_PID=$!
sleep 1
URL="http://127.0.0.1:4178/wizard"
if [ "$NO_OPEN" = "0" ]; then
  ( open "${URL}" 2>/dev/null || xdg-open "${URL}" 2>/dev/null || echo "    请在浏览器打开 ${URL}" ) || true
else
  echo "    向导地址: ${URL}"
fi
echo "==> 完成。配置保存后重启 Qoder/Codex 即可使用。向导进程 PID: ${CONFIG_PID}"
