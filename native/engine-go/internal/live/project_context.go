// project_context.go 在读写项目文件时自动向上发现局部规则文件（AGENTS.md/CLAUDE.md）与工程验证命令。
package live

import (
	"encoding/json"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"xingzhou-agent/native/engine-go/internal/task"
)

type checkCommand struct {
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Cwd     string   `json:"cwd"`
}

// readProjectFile 按行号分段读取项目文件，并附带当前目录对应的局部约定和推荐验证命令。
func readProjectFile(project *task.Project, target, displayPath string, start, end int) (map[string]any, error) {
	result, err := readLocalFileNumberedInProject(project, target, start, end)
	if err != nil {
		return nil, err
	}
	result["path"] = displayPath
	addProjectContext(project, target, result)
	return result, nil
}

// 从目标文件向上查找局部约定与检查入口，范围限于已选工作区。
func addProjectContext(project *task.Project, target string, result map[string]any) {
	if project == nil || !isInsideDir(project.Path, target) {
		return
	}
	relative, err := filepath.Rel(project.Path, target)
	if err != nil {
		return
	}
	root, err := os.OpenRoot(project.Path)
	if err != nil {
		return
	}
	defer root.Close()

	var rules []string
	var checks []checkCommand
	dir := path.Dir(filepath.ToSlash(relative))
	for current := dir; ; current = path.Dir(current) {
		if current != "." {
			for _, name := range []string{"AGENTS.md", "CLAUDE.md"} {
				file := path.Join(current, name)
				if info, err := root.Stat(file); err == nil && info.Mode().IsRegular() {
					if file != filepath.ToSlash(relative) {
						rules = append(rules, file)
					}
					break
				}
			}
		}

		if len(checks) == 0 {
			switch filepath.Ext(target) {
			case ".go":
				if _, err := root.Stat(path.Join(current, "go.mod")); err == nil {
					checks = []checkCommand{{Command: "go", Args: []string{"test", "."}, Cwd: dir}}
				}
			case ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".vue", ".svelte":
				checks = packageChecks(root, current)
			}
		}

		if current == "." {
			break
		}
	}
	if len(rules) > 0 {
		slices.Reverse(rules)
		result["scopedRules"] = rules
	}
	if len(checks) > 0 {
		result["projectChecks"] = checks
	}
}

// packageChecks 解析 package.json 与锁文件，推断包管理器及可用的测试/类型检查/构建脚本。
func packageChecks(root *os.Root, dir string) []checkCommand {
	name := path.Join(dir, "package.json")
	if info, err := root.Stat(name); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	file, err := root.Open(name)
	if err != nil {
		return nil
	}
	defer file.Close()
	var manifest struct {
		PackageManager string
		Scripts        map[string]string
	}
	data, err := io.ReadAll(io.LimitReader(file, 64*1024))
	if err != nil || json.Unmarshal(data, &manifest) != nil {
		return nil
	}

	if len(manifest.Scripts) == 0 {
		return nil
	}
	manager, _, _ := strings.Cut(manifest.PackageManager, "@")
	switch manager {
	case "npm", "pnpm", "yarn", "bun":
	default:
		manager = "npm"
		for current := dir; ; current = path.Dir(current) {
			for _, lock := range []struct{ name, manager string }{
				{"pnpm-lock.yaml", "pnpm"}, {"yarn.lock", "yarn"},
				{"bun.lock", "bun"}, {"bun.lockb", "bun"}, {"package-lock.json", "npm"},
			} {
				if _, err := root.Stat(path.Join(current, lock.name)); err == nil {
					manager = lock.manager
					return declaredChecks(manifest.Scripts, manager, dir)
				}
			}
			if current == "." {
				break
			}
		}
	}
	return declaredChecks(manifest.Scripts, manager, dir)
}

// declaredChecks 从 package.json scripts 中筛选标准验证脚本（test/typecheck/check/lint/build）。
func declaredChecks(scripts map[string]string, manager, dir string) []checkCommand {
	var checks []checkCommand
	for _, name := range []string{"test", "typecheck", "check", "lint", "build"} {
		script := strings.TrimSpace(scripts[name])
		if script != "" && script != `echo "Error: no test specified" && exit 1` {
			checks = append(checks, checkCommand{Command: manager, Args: []string{"run", name}, Cwd: dir})
		}
	}
	return checks
}
