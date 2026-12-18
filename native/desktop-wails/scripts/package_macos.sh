#!/bin/sh
# 构建原生轻量化 macOS 行舟 .app（Go Wails WKWebView + Go 引擎）
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
wails_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
native_dir=$(CDPATH= cd -- "$wails_dir/.." && pwd)
engine_dir="$native_dir/engine-go"

out_dir="${1:-$wails_dir/dist}"
mkdir -p "$out_dir"
out_dir=$(CDPATH= cd -- "$out_dir" && pwd)
app_name="行舟"
bundle_id="com.xingzhou.desktop"
version_file="$native_dir/../VERSION"
if [ ! -f "$version_file" ]; then
  printf '未找到版本文件：%s\n' "$version_file" >&2
  exit 1
fi
version=$(tr -d '[:space:]' < "$version_file")
if [ -z "$version" ]; then
  printf '版本文件为空：%s\n' "$version_file" >&2
  exit 1
fi
# 显示版本保留测试后缀（如 0.4.0-beta.1），构建号只能是数字（转为 0.4.0.1）。
build_version=$(printf '%s' "$version" | sed -E 's/-beta\.([0-9]+)$/.\1/; s/-.*$//')
app_bundle="$out_dir/$app_name.app"
identity="${XINGZHOU_MACOS_SIGN_IDENTITY:--}"
build_dir=$(mktemp -d "$out_dir/.xingzhou-build.XXXXXX")
staged_bundle="$build_dir/$app_name.app"
previous_bundle="$build_dir/previous.app"
macos_dir="$staged_bundle/Contents/MacOS"
res_dir="$staged_bundle/Contents/Resources"

cleanup() {
  # 发布中断时恢复原包。若目录无法恢复，保留原包位置供手工处理。
  if [ -e "$previous_bundle" ] || [ -L "$previous_bundle" ]; then
    if [ ! -e "$app_bundle" ] && [ ! -L "$app_bundle" ]; then
      if ! mv "$previous_bundle" "$app_bundle"; then
        printf '未能恢复原安装包，备份位于 %s\n' "$previous_bundle" >&2
        return
      fi
    fi
  fi
  rm -rf -- "$build_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$PATH"

echo "1/5 构建 React + TypeScript 前端..."
npm --prefix "$wails_dir/frontend" run build

echo "2/5 编译 Go 引擎..."
mkdir -p "$macos_dir" "$res_dir"
(
  cd "$engine_dir"
  CGO_ENABLED=1 go build -trimpath -o "$macos_dir/xingzhou-engine" ./cmd/engine
)

echo "3/5 编译 Wails 原生 macOS 桌面外壳..."
(
  cd "$wails_dir"
  CGO_ENABLED=1 go build -tags desktop,production -trimpath -ldflags="-s -w" -o "$macos_dir/$app_name" .
)

echo "4/5 签名并严格验证应用包..."
if [ -f "$wails_dir/assets/icon.icns" ]; then
  cp "$wails_dir/assets/icon.icns" "$res_dir/icon.icns"
fi
cat > "$staged_bundle/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>$app_name</string>
  <key>CFBundleExecutable</key>
  <string>$app_name</string>
  <key>CFBundleIconFile</key>
  <string>icon</string>
  <key>CFBundleIdentifier</key>
  <string>$bundle_id</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$app_name</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$version</string>
  <key>CFBundleVersion</key>
  <string>$build_version</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSRequiresAquaSystemAppearance</key>
  <false/>
  <key>NSAppleEventsUsageDescription</key>
  <string>行舟需要自动化权限以在你的授权下协助操控桌面应用。</string>
</dict>
</plist>
EOF

chmod +x "$macos_dir/$app_name" "$macos_dir/xingzhou-engine"
# 签名：本地临时签名使用稳定的 designated requirement（按标识符判定），
# 默认 ad-hoc 需求是 cdhash，每次重新打包都会变化，导致系统设置里已打开的
# 辅助功能/屏幕录制授权仍被判为未授权；正式发布仍应传入 Developer ID。
sign() {
  bin_path="$1"
  bin_id="$2"
  if [ "$identity" = "-" ]; then
    codesign --force --sign - --identifier "$bin_id" \
      -r="designated => identifier \"$bin_id\"" "$bin_path"
  else
    codesign --force --options runtime --timestamp --sign "$identity" "$bin_path"
  fi
}
# 先签内嵌引擎，再签外层应用，任何一步失败都停止发布。
sign "$macos_dir/xingzhou-engine" "com.xingzhou.desktop.engine"
sign "$staged_bundle" "$bundle_id"
codesign --verify --deep --strict "$staged_bundle"
if [ "$identity" = "-" ]; then
  printf '签名模式：本地临时签名\n'
else
  printf '签名模式：%s\n' "$identity"
fi

echo "5/5 从包内启动并验证空档案..."
smoke_dir="$build_dir/smoke"
mkdir "$smoke_dir"
"$macos_dir/$app_name" --verify-bundle --mode core --data-dir "$smoke_dir"

if [ -e "$app_bundle" ] || [ -L "$app_bundle" ]; then
  mv "$app_bundle" "$previous_bundle"
fi
mv "$staged_bundle" "$app_bundle"

size=$(du -sh "$app_bundle" | awk '{print $1}')
printf '构建完成：%s（版本 v%s，体积 %s，严格签名验证与空档案恢复通过）\n' "$app_bundle" "$version" "$size"
