package live

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/task"
)

func TestGrepSearchGoFallbackSkipsHiddenAndSensitiveFiles(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	for _, sub := range []string{"src", ".ssh"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0755); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]string{
		"src/app.go":     "package app\nconst token = \"SECRET_TOKEN_VISIBLE\"\n",
		".env":           "API_KEY=SECRET_TOKEN_DOTENV\n",
		".env.local":     "API_KEY=SECRET_TOKEN_DOTENV_LOCAL\n",
		".hidden_config": "SECRET_TOKEN_HIDDEN\n",
		".ssh/id_rsa":    "SECRET_TOKEN_SSH\n",
	}
	for rel, content := range files {
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}

	res, err := runGrepSearchGoFallback(ctx, dir, "SECRET_TOKEN", "", false, 0)
	if err != nil {
		t.Fatalf("纯 Go 回退搜索失败: %v", err)
	}
	if res["count"].(int) != 1 {
		t.Fatalf("纯 Go 回退搜索应仅命中非隐藏普通文件，实际: %+v", res)
	}
	matches := res["matches"].([]string)
	if len(matches) != 1 || !strings.HasPrefix(matches[0], "src/app.go:") {
		t.Fatalf("命中内容异常: %+v", matches)
	}

	// 即使显式传 glob=".env*"，无论走 rg 还是纯 Go 回退都不应泄漏 .env。
	envRes, err := runGrepSearchWithContext(ctx, dir, "SECRET_TOKEN", ".env*", false, 0)
	if err != nil {
		t.Fatalf("带 glob 搜索失败: %v", err)
	}
	if envRes["count"].(int) != 0 {
		t.Fatalf("显式 glob=.env* 不应命中敏感 .env 文件，实际: %+v", envRes)
	}

	// find_files 也应跳过敏感路径。
	findRes, err := runFindFiles(ctx, dir, "env")
	if err != nil {
		t.Fatalf("find_files 失败: %v", err)
	}
	if findRes["count"].(int) != 0 {
		t.Fatalf("find_files 不应返回 .env 等敏感文件，实际: %+v", findRes)
	}
}

func TestProjectReadAndListUseOSRootAgainstSymlinkEscape(t *testing.T) {
	ctx := context.Background()
	projDir := t.TempDir()
	outsideDir := t.TempDir()

	if err := os.MkdirAll(filepath.Join(projDir, "sub"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "ok.txt"), []byte("hello inside\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "sub", "inside.txt"), []byte("nested\n"), 0644); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("TOP_SECRET_OUTSIDE\n"), 0644); err != nil {
		t.Fatal(err)
	}
	escapeFile := filepath.Join(projDir, "escape_file.txt")
	if err := os.Symlink(outsideFile, escapeFile); err != nil {
		t.Fatal(err)
	}
	escapeDir := filepath.Join(projDir, "escape_dir")
	if err := os.Symlink(outsideDir, escapeDir); err != nil {
		t.Fatal(err)
	}

	proj := &task.Project{ID: "p-root", Name: "demo", Path: projDir}

	// 1. 绕过 needsApproval 直接调用读/列接口（模拟 TOCTOU 窗口内符号链接替换），os.Root 必须在打开阶段拒绝。
	if _, err := readProjectFile(proj, escapeFile, "escape_file.txt", 1, 10); err == nil {
		t.Fatal("readProjectFile 应通过 os.Root 拒绝越界符号链接文件")
	}
	if _, _, err := readLocalFileInProject(proj, filepath.Join(escapeDir, "secret.txt")); err == nil {
		t.Fatal("readLocalFileInProject 应通过 os.Root 拒绝经符号链接父目录越界读取")
	}
	if _, err := listProjectDir(proj, escapeDir); err == nil {
		t.Fatal("listProjectDir 应通过 os.Root 拒绝越界符号链接目录")
	}
	if _, _, err := readProjectImage(proj, escapeFile, "escape_file.txt"); err == nil {
		t.Fatal("readProjectImage 应通过 os.Root 拒绝越界符号链接图片")
	}
	if grepRes, err := runGrepSearchInProject(ctx, proj, escapeFile, "TOP_SECRET_OUTSIDE", "", false, 0); err != nil || grepRes["count"].(int) != 0 {
		t.Fatalf("runGrepSearchInProject 不应经越界符号链接读到区外内容: %+v %v", grepRes, err)
	}

	// 2. 项目内正常文件与目录读取不受影响。
	okRes, err := readProjectFile(proj, filepath.Join(projDir, "ok.txt"), "ok.txt", 1, 10)
	if err != nil || !strings.Contains(okRes["text"].(string), "hello inside") {
		t.Fatalf("项目内正常 readProjectFile 失败: %+v %v", okRes, err)
	}
	entries, err := listProjectDir(proj, filepath.Join(projDir, "sub"))
	if err != nil || len(entries) != 1 || entries[0].Name != "inside.txt" {
		t.Fatalf("项目内正常 listProjectDir 失败: %+v %v", entries, err)
	}
}
