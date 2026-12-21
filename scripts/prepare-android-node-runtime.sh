#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

RELEASE_URL="${NODEJS_MOBILE_URL:-https://github.com/fogtape/nodejs-mobile/releases/download/v24.22.1-0/nodejs-mobile-android-24.22.1-0.zip}"
CACHE_DIR=".cache"
ZIP="$CACHE_DIR/nodejs-mobile-v24.22.1-android.zip"
JNI_DIR="android/app/src/main/jniLibs/arm64-v8a"
INCLUDE_DIR="android/app/libnode/include"

if [ ! -f "$ZIP" ]; then
  mkdir -p "$CACHE_DIR"
  echo "下载 Node.js 24 LTS 移动运行时（fogtape/nodejs-mobile full）…"
  curl -L --fail --retry 3 -o "$ZIP.tmp" "$RELEASE_URL"
  mv -f "$ZIP.tmp" "$ZIP"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
unzip -q "$ZIP" 'bin/arm64-v8a/libnode.so' 'include/node/*' -d "$TMP_DIR"

mkdir -p "$JNI_DIR" "$INCLUDE_DIR"
cp "$TMP_DIR/bin/arm64-v8a/libnode.so" "$JNI_DIR/libnode.so"
rm -rf "$INCLUDE_DIR/node"
cp -R "$TMP_DIR/include/node" "$INCLUDE_DIR/node"

# 仅移除调试信息，保留 node::Start 等导出符号。
NDK_DIR="${ANDROID_NDK_HOME:-${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}/ndk/27.3.13750724}"
if [ -x "$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip" ]; then
  "$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip" --strip-debug "$JNI_DIR/libnode.so" || true
fi

echo "Node 24 mobile runtime ready: $JNI_DIR/libnode.so"
echo "Node headers ready: $INCLUDE_DIR/node"
