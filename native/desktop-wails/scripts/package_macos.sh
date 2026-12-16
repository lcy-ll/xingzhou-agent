#!/bin/sh
# 构建原生轻量化 macOS 行舟 .app（Go Wails WKWebView + CGO 钥匙串 Go 引擎）
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
wails_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
native_dir=$(CDPATH= cd -- "$wails_dir/.." && pwd)
engine_dir="$native_dir/engine-go"

out_dir="${1:-$wails_dir/dist}"
app_name="行舟"
bundle_id="com.xingzhou.desktop"
app_bundle="$out_dir/$app_name.app"
macos_dir="$app_bundle/Contents/MacOS"
res_dir="$app_bundle/Contents/Resources"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$PATH"

echo "1/4 构建 React + TypeScript 前端..."
npm --prefix "$wails_dir/frontend" run build

echo "2/4 编译 Go 引擎（CGO_ENABLED=1，启用 macOS 系统钥匙串）..."
rm -rf "$app_bundle"
mkdir -p "$macos_dir" "$res_dir"
(
  cd "$engine_dir"
  CGO_ENABLED=1 go build -trimpath -o "$macos_dir/xingzhou-engine" ./cmd/engine
)

echo "3/4 编译 Wails 原生 macOS 桌面外壳..."
(
  cd "$wails_dir"
  CGO_ENABLED=1 go build -tags desktop,production -trimpath -ldflags="-s -w" -o "$macos_dir/$app_name" .
)

echo "4/4 写入 Info.plist 并签名..."
cat > "$app_bundle/Contents/Info.plist" <<EOF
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
  <key>CFBundleIdentifier</key>
  <string>$bundle_id</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$app_name</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.3.0</string>
  <key>CFBundleVersion</key>
  <string>0.3.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSRequiresAquaSystemAppearance</key>
  <false/>
</dict>
</plist>
EOF

chmod +x "$macos_dir/$app_name" "$macos_dir/xingzhou-engine"
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$app_bundle" >/dev/null 2>&1 || true
fi

# 无窗口干净档案冒烟校验内置引擎握手与钥匙串能力
smoke_dir=$(mktemp -d "${TMPDIR:-/tmp}/xingzhou-wails-smoke.XXXXXX")
trap 'rm -rf -- "$smoke_dir"' EXIT HUP INT TERM
python3 - "$macos_dir/xingzhou-engine" "$smoke_dir" <<'PY'
import json, subprocess, sys
bin_path, data_dir = sys.argv[1], sys.argv[2]
p = subprocess.Popen(
    [bin_path, "--mode", "core", "--data-dir", data_dir],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
)
p.stdin.write(json.dumps({"id": "1", "method": "hello", "params": {"protocolVersion": 1}}) + "\n")
p.stdin.write(json.dumps({"id": "2", "method": "config.get"}) + "\n")
p.stdin.flush()
hello = json.loads(p.stdout.readline())["result"]
cfg = json.loads(p.stdout.readline())["result"]
p.stdin.close()
p.wait(timeout=5)
assert hello["protocolVersion"] == 1 and hello["mode"] == "core", hello
assert cfg["keychainAvailable"] is True, cfg
PY

size=$(du -sh "$app_bundle" | awk '{print $1}')
printf '构建完成：%s（体积 %s，内置引擎 v1 握手与 macOS 钥匙串校验通过）\n' "$app_bundle" "$size"
