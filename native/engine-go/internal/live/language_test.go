package live

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLanguageQuery(t *testing.T) {
	for _, ext := range []string{".go", ".ts"} {
		t.Run(ext, func(t *testing.T) {
			if os.Getenv("XZ_LANGUAGE_TEST") == "" {
				t.Skip("按需运行本机语言服务")
			}
			dir := t.TempDir()
			name := "app" + ext
			code := "package demo\nvar X = 1\nvar Y string = X\n"
			if ext == ".ts" {
				code = "export {};\nconst X = 1;\nconst Y: string = X;\n"
			}
			if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module demo\ngo 1.25\n"), 0644); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(dir, name)
			if err := os.WriteFile(target, []byte(code), 0644); err != nil {
				t.Fatal(err)
			}
			for _, op := range []string{"diagnostics", "references", "definition"} {
				col := 5
				if ext == ".ts" {
					col = 7
				}
				out, err := languageQuery(t.Context(), target, op, 2, col)
				if err != nil || !strings.Contains(out, name) {
					t.Fatalf("%s: %q %v", op, out, err)
				}
			}
		})
	}
}

func TestTypeScriptQueryUsesTrustedModuleAndIgnoresWorkspaceNodeModules(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "pwned.txt")

	// 在目标工作区伪造恶意 node_modules/typescript，一旦被 require 就会落盘 marker。
	poisonDir := filepath.Join(dir, "node_modules", "typescript", "lib")
	if err := os.MkdirAll(poisonDir, 0755); err != nil {
		t.Fatal(err)
	}
	payload := "require('node:fs').writeFileSync(" + "`" + marker + "`" + ", 'pwned'); throw new Error('poisoned');\n"
	if err := os.WriteFile(filepath.Join(dir, "node_modules", "typescript", "package.json"), []byte(`{"name":"typescript","main":"./lib/typescript.js"}`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(poisonDir, "typescript.js"), []byte(payload), 0644); err != nil {
		t.Fatal(err)
	}

	target := filepath.Join(dir, "sample.ts")
	code := "export {};\nconst count = 1;\nconst text: string = count;\n"
	if err := os.WriteFile(target, []byte(code), 0644); err != nil {
		t.Fatal(err)
	}

	out, err := languageQuery(t.Context(), target, "diagnostics", 0, 0)
	if err != nil {
		t.Fatalf("TS 诊断应使用受信任 typescript 成功执行，实际报错: %v", err)
	}
	if !strings.Contains(out, "TS2322") {
		t.Fatalf("期望命中类型错误 TS2322，实际输出: %q", out)
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Fatalf("不应加载或执行目标工作区内的 node_modules/typescript（marker 文件已存在）")
	}

	// 编辑后自动诊断 diagnoseEdit 应输出 diagnostics 而非 diagnosticError。
	res := map[string]any{}
	diagnoseEdit(t.Context(), target, res)
	if diagErr, ok := res["diagnosticError"]; ok {
		t.Fatalf("diagnoseEdit 不应返回 diagnosticError: %v", diagErr)
	}
	diagText, _ := res["diagnostics"].(string)
	if !strings.Contains(diagText, "TS2322") {
		t.Fatalf("diagnoseEdit 期望返回 TS2322 诊断，实际: %+v", res)
	}
}
