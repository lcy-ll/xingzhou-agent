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
ts_src="$wails_dir/frontend/node_modules/typescript"
if [ ! -f "$ts_src/lib/typescript.js" ]; then
  printf '未找到随包 TypeScript 入口：%s/lib/typescript.js（请先在 %s/frontend 运行 npm install）\n' "$ts_src" "$wails_dir" >&2
  exit 1
fi
ts_dst="$res_dir/node_modules/typescript"
mkdir -p "$ts_dst"
cp -R "$ts_src/lib" "$ts_dst/lib"
if [ -f "$ts_src/package.json" ]; then
  cp "$ts_src/package.json" "$ts_dst/package.json"
fi
if [ -f "$ts_src/LICENSE.txt" ]; then
  cp "$ts_src/LICENSE.txt" "$ts_dst/LICENSE.txt"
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
local_identity_name="Xingzhou Local Signing"
login_keychain="$HOME/Library/Keychains/login.keychain-db"

# 查找 login keychain 中已通过验证的本地签名证书指纹。
find_local_signing_identity() {
  security find-identity -v -p codesigning "$login_keychain" 2>/dev/null |
    awk -v name="$local_identity_name" 'index($0, "\"" name "\"") { print $2; exit }'
}

# 首次打包时创建自签名代码签名证书并设为信任，为 TCC 提供跨构建稳定的应用身份。
# ad-hoc 签名的 designated requirement 是 cdhash，每次重新打包都会变化，系统设置里
# 已打开的辅助功能/屏幕录制授权会与当前二进制不匹配而静默失效。
create_local_signing_identity() {
  cert_dir=$(mktemp -d "$build_dir/.sign.XXXXXX") || return 1
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$cert_dir/key.pem" -out "$cert_dir/cert.pem" -days 3650 \
    -subj "/CN=$local_identity_name" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=critical,codeSigning" >/dev/null 2>&1 || return 1
  openssl pkcs12 -export -legacy -inkey "$cert_dir/key.pem" -in "$cert_dir/cert.pem" \
    -out "$cert_dir/cert.p12" -passout pass:xingzhou-local >/dev/null 2>&1 || return 1
  security import "$cert_dir/cert.p12" -k "$login_keychain" \
    -P xingzhou-local -T /usr/bin/codesign -A >/dev/null 2>&1 || return 1
  security add-trusted-cert -r trustRoot -p codeSign -k "$login_keychain" \
    "$cert_dir/cert.pem" >/dev/null 2>&1 || return 1
  rm -rf -- "$cert_dir"
}

identity="${XINGZHOU_MACOS_SIGN_IDENTITY:-auto}"
sign_mode="local"
if [ "$identity" = "-" ]; then
  sign_mode="adhoc"
else
  local_identity=$(find_local_signing_identity)
  if [ "$identity" = "auto" ] || [ "$identity" = "$local_identity_name" ] ||
    { [ -n "$local_identity" ] && [ "$identity" = "$local_identity" ]; }; then
    if [ -z "$local_identity" ]; then
      if ! create_local_signing_identity; then
        printf '创建本地稳定签名证书失败；可改用 XINGZHOU_MACOS_SIGN_IDENTITY=- 使用临时签名，或传入 Developer ID 身份。\n' >&2
        exit 1
      fi
      local_identity=$(find_local_signing_identity)
    fi
    if [ -z "$local_identity" ]; then
      printf '未找到可用的本地稳定签名证书。\n' >&2
      exit 1
    fi
    identity="$local_identity"
    sign_mode="local"
  else
    sign_mode="developer"
  fi
fi

# 内嵌引擎与外壳使用同一标识符与同一签名身份，确保二者在 TCC 中都属于「行舟」。
sign() {
  if [ "$sign_mode" = "adhoc" ]; then
    codesign --force --sign - --identifier "$bundle_id" "$1"
  elif [ "$sign_mode" = "local" ]; then
    codesign --force --sign "$identity" --identifier "$bundle_id" "$1"
  else
    codesign --force --options runtime --timestamp --sign "$identity" --identifier "$bundle_id" "$1"
  fi
}
# 先签内嵌引擎，再签外层应用，任何一步失败都停止发布。
sign "$macos_dir/xingzhou-engine"
sign "$staged_bundle"
codesign --verify --deep --strict "$staged_bundle"
if [ "$sign_mode" = "adhoc" ]; then
  printf '签名模式：本地临时签名\n'
elif [ "$sign_mode" = "local" ]; then
  printf '签名模式：本地稳定签名（%s）\n' "$local_identity_name"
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
