// apps.go 扫描本机常见应用目录，为「禁止电脑操控的应用」提供可选应用列表。
package computer

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// installedAppDirs 返回 macOS 常见应用安装目录（其他平台扫描后通常为空）。
func installedAppDirs() []string {
	home, _ := os.UserHomeDir()
	dirs := []string{
		"/Applications",
		"/System/Applications",
		"/System/Applications/Utilities",
	}
	if home != "" {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	return dirs
}

// ListInstalledApps 扫描常见应用目录并返回去重、排序后的应用名称（去掉 .app 后缀，最多 300 项）。
func ListInstalledApps() []string {
	return scanInstalledApps(installedAppDirs())
}

func scanInstalledApps(dirs []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, 64)
	var scan func(dir string, depth int)
	scan = func(dir string, depth int) {
		if depth > 1 || len(out) >= 300 {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, entry := range entries {
			if len(out) >= 300 {
				return
			}
			name := entry.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			full := filepath.Join(dir, name)
			if strings.HasSuffix(strings.ToLower(name), ".app") {
				appName := strings.TrimSpace(strings.TrimSuffix(name, filepath.Ext(name)))
				if appName == "" {
					continue
				}
				key := strings.ToLower(appName)
				if !seen[key] {
					seen[key] = true
					out = append(out, appName)
				}
				continue
			}
			if entry.IsDir() && depth == 0 {
				scan(full, depth+1)
			}
		}
	}
	for _, dir := range dirs {
		scan(dir, 0)
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i]) < strings.ToLower(out[j])
	})
	return out
}
