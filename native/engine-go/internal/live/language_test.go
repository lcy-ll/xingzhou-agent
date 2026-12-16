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
