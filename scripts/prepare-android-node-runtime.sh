#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

RELEASE_URL="${NODEJS_MOBILE_URL:-https://github.com/fogtape/nodejs-mobile/releases/download/v24.22.1-0/nodejs-mobile-android-24.22.1-0.zip}"
CACHE_DIR=".cache"
ZIP="$CACHE_DIR/nodejs-mobile-v24.22.1-android.zip"
JNI_ROOT="android/app/src/main/jniLibs"
INCLUDE_DIR="android/app/libnode/include"
# 默认仅打包正式版 arm64；x86_64 等测试 ABI 通过 STUDY_ANDROID_ABIS=arm64-v8a,x86_64 显式开启。
ABIS="${STUDY_ANDROID_ABIS:-arm64-v8a}"

if [ ! -f "$ZIP" ]; then
  mkdir -p "$CACHE_DIR"
  echo "下载 Node.js 24 LTS 移动运行时（fogtape/nodejs-mobile full）…"
  curl -L --fail --retry 3 -o "$ZIP.tmp" "$RELEASE_URL"
  mv -f "$ZIP.tmp" "$ZIP"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
unzip -q "$ZIP" 'include/node/*' -d "$TMP_DIR"
mkdir -p "$INCLUDE_DIR"
rm -rf "$INCLUDE_DIR/node"
cp -R "$TMP_DIR/include/node" "$INCLUDE_DIR/node"

NDK_DIR="${ANDROID_NDK_HOME:-${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}/ndk/27.3.13750724}"
STRIP_BIN="$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"

READY_DIRS=""
for ABI in $(printf '%s' "$ABIS" | tr ',' ' '); do
  case "$ABI" in
    arm64-v8a|armeabi-v7a|x86_64|x86) ;;
    *) echo "Unsupported ABI: $ABI" >&2; exit 1 ;;
  esac
  unzip -q -o "$ZIP" "bin/$ABI/libnode.so" -d "$TMP_DIR"
  JNI_DIR="$JNI_ROOT/$ABI"
  mkdir -p "$JNI_DIR"
  cp "$TMP_DIR/bin/$ABI/libnode.so" "$JNI_DIR/libnode.so"
  # 仅移除调试信息，保留 node::Start 等导出符号。
  if [ -x "$STRIP_BIN" ]; then
    "$STRIP_BIN" --strip-debug "$JNI_DIR/libnode.so" || true
  fi
  READY_DIRS="$READY_DIRS $JNI_DIR/libnode.so"
done

echo "Node 24 mobile runtime ready:$READY_DIRS"
echo "Node headers ready: $INCLUDE_DIR/node"
