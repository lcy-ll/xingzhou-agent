package main

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// 保证引擎内置版本、根目录 VERSION 与前端/打包脚本使用同一版本号。
func TestVersionMatchesRepositoryFile(t *testing.T) {
	raw, err := os.ReadFile("../../../../VERSION")
	if err != nil {
		t.Fatalf("读取 VERSION 文件失败: %v", err)
	}
	if want := strings.TrimSpace(string(raw)); version != want {
		t.Fatalf("引擎版本 %q 与 VERSION 文件 %q 不一致", version, want)
	}
	if !regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`).MatchString(version) {
		t.Fatalf("版本号 %q 不符合语义化版本格式", version)
	}
	pkg, err := os.ReadFile("../../../../native/desktop-wails/frontend/package.json")
	if err != nil {
		t.Fatalf("读取前端 package.json 失败: %v", err)
	}
	match := regexp.MustCompile(`"version"\s*:\s*"([^"]+)"`).FindSubmatch(pkg)
	if len(match) != 2 || string(match[1]) != version {
		t.Fatalf("前端 package.json 版本 %q 与 VERSION 文件 %q 不一致", match, version)
	}
}
