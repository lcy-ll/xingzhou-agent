package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveSafeProjectFile(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "report.html")
	if err := os.WriteFile(target, []byte("<h1>ok</h1>"), 0600); err != nil {
		t.Fatal(err)
	}

	resolved, err := resolveSafeProjectFile(root, "report.html")
	if err != nil {
		t.Fatalf("合法项目文件应通过解析: %v", err)
	}
	want, _ := filepath.EvalSymlinks(target)
	if resolved != want {
		t.Fatalf("路径不一致: got=%s want=%s", resolved, want)
	}

	if _, err := resolveSafeProjectFile(root, "../outside.txt"); err == nil {
		t.Fatal("越界路径必须被拒绝")
	}
	if _, err := resolveSafeProjectFile(root, "missing.txt"); err == nil {
		t.Fatal("不存在的文件应返回错误")
	}
}

func TestUiPrefsPersistence(t *testing.T) {
	dir := t.TempDir()
	app := NewApp("", "core", dir)
	def := app.LoadUiPrefs()
	if def.FontSize != 13 || def.ReadingWidth != 780 {
		t.Fatalf("默认外观偏好异常: %+v", def)
	}

	if err := app.SaveUiPrefs(UiPrefs{FontSize: 14, ReadingWidth: 920}); err != nil {
		t.Fatalf("保存偏好失败: %v", err)
	}
	loaded := app.LoadUiPrefs()
	if loaded.FontSize != 14 || loaded.ReadingWidth != 920 {
		t.Fatalf("读取已保存偏好失败: %+v", loaded)
	}
}
