package workflows

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWithinProjectResolvesSymlinks(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if !withinProject(filepath.Join(root, "src", "a.ts"), root) {
		t.Fatal("项目内相对/绝对路径应判定为项目内")
	}
	if withinProject(filepath.Join(outside, "secret.txt"), root) {
		t.Fatal("项目外路径不应被判定为项目内")
	}
	if withinProject(filepath.Join(root, "..", "escaped.txt"), root) {
		t.Fatal("上级目录路径不应被判定为项目内")
	}
	link := filepath.Join(root, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("无法创建符号链接: %v", err)
	}
	if withinProject(filepath.Join(link, "secret.txt"), root) {
		t.Fatal("指向项目外的符号链接不应被判定为项目内")
	}
}
