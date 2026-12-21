#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

echo "[1/4] 构建桌面 Web 前端…"
npm run build

echo "[2/4] 打包共享 Node 后端 + Web 前端到 Android assets…"
node scripts/build-android-node.mjs

echo "[3/4] 准备 nodejs-mobile 运行时与头文件…"
bash scripts/prepare-android-node-runtime.sh

echo "[4/4] 构建 Android APK…"
cd android
if [ -n "${GRADLE_BIN:-}" ]; then
  "$GRADLE_BIN" :app:assembleRelease --no-daemon
elif [ -x "./gradlew" ]; then
  ./gradlew :app:assembleRelease --no-daemon
else
  gradle :app:assembleRelease --no-daemon
fi

echo "APK: android/app/build/outputs/apk/release/app-release.apk"
