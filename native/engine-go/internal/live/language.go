// language.go 集成 gopls 与嵌入式 TypeScript 脚本，为代码智能查询与编辑后即时诊断提供支持。
package live

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

//go:embed language.cjs
var tsQuery string

const noFileDiagnostics = "当前文件未发现错误"

// languageTool 构造 code_intelligence 工具的 JSON Schema 声明。
func languageTool() model.Tool {
	t := definition("code_intelligence", "Go、TS、TSX 编译器诊断、查找引用或跳转定义。后两项需指定从 1 开始的行列。", "path", "action")
	props := map[string]any{
		"path":   map[string]string{"type": "string"},
		"action": map[string]any{"type": "string", "enum": []string{"diagnostics", "references", "definition"}},
		"line":   map[string]string{"type": "integer"}, "column": map[string]string{"type": "integer"},
	}
	t.Function.Parameters["properties"] = props
	return t
}

// resolveTypeScriptEntry 校验候选路径是否指向真实存在的 typescript.js 入口文件。
func resolveTypeScriptEntry(candidate string) string {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" || !filepath.IsAbs(candidate) {
		return ""
	}
	probes := []string{
		candidate,
		filepath.Join(candidate, "lib", "typescript.js"),
		filepath.Join(candidate, "typescript", "lib", "typescript.js"),
		filepath.Join(candidate, "node_modules", "typescript", "lib", "typescript.js"),
	}
	for _, p := range probes {
		info, err := os.Stat(p)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		if filepath.Ext(p) != ".js" && filepath.Ext(p) != ".cjs" {
			continue
		}
		if resolved, err := filepath.EvalSymlinks(p); err == nil {
			return resolved
		}
		return filepath.Clean(p)
	}
	return ""
}

// resolveTrustedTypeScript 仅从受信任路径（显式配置、应用自身资源/前端依赖、Node 全局目录）解析 typescript，
// 绝不从待分析的目标工作区 node_modules 加载，防止打开不可信仓库时自动执行任意 JS。
func resolveTrustedTypeScript(nodeBin string) string {
	var candidates []string
	add := func(p string) {
		if p != "" {
			candidates = append(candidates, p)
		}
	}

	// 1. 显式环境变量覆盖。
	if envPath := strings.TrimSpace(os.Getenv("XINGZHOU_TYPESCRIPT_PATH")); envPath != "" {
		add(envPath)
	}

	// 2. 应用自身随包资源（.app/Contents/Resources/node_modules/typescript 等）。
	exeDirs := make([]string, 0, 2)
	if exe, err := os.Executable(); err == nil && exe != "" {
		exeDirs = append(exeDirs, filepath.Dir(exe))
		if resolved, err := filepath.EvalSymlinks(exe); err == nil && filepath.Dir(resolved) != filepath.Dir(exe) {
			exeDirs = append(exeDirs, filepath.Dir(resolved))
		}
	}
	for _, dir := range exeDirs {
		add(filepath.Join(dir, "..", "Resources", "node_modules", "typescript"))
		add(filepath.Join(dir, "node_modules", "typescript"))
	}

	// 3. Node 全局 node_modules（覆盖 Homebrew、/usr/local、nvm、fnm、mise、volta 等）。
	if nodeBin != "" && filepath.IsAbs(nodeBin) {
		add(filepath.Join(filepath.Dir(nodeBin), "..", "lib", "node_modules", "typescript"))
		if resolved, err := filepath.EvalSymlinks(nodeBin); err == nil && resolved != nodeBin {
			add(filepath.Join(filepath.Dir(resolved), "..", "lib", "node_modules", "typescript"))
		}
	}
	add("/opt/homebrew/lib/node_modules/typescript")
	add("/usr/local/lib/node_modules/typescript")
	add("/usr/lib/node_modules/typescript")
	for _, entry := range filepath.SplitList(os.Getenv("NODE_PATH")) {
		if filepath.IsAbs(entry) {
			add(filepath.Join(entry, "typescript"))
		}
	}

	// 4. 开发态/本仓库自带受信任前端依赖（native/desktop-wails/frontend/node_modules/typescript）。
	for _, dir := range exeDirs {
		add(filepath.Join(dir, "..", "..", "desktop-wails", "frontend", "node_modules", "typescript"))
		add(filepath.Join(dir, "..", "desktop-wails", "frontend", "node_modules", "typescript"))
		add(filepath.Join(dir, "..", "..", "..", "..", "frontend", "node_modules", "typescript"))
	}
	if _, srcFile, _, ok := runtime.Caller(0); ok && filepath.IsAbs(srcFile) {
		add(filepath.Join(filepath.Dir(srcFile), "..", "..", "..", "desktop-wails", "frontend", "node_modules", "typescript"))
	}

	for _, c := range candidates {
		if entry := resolveTypeScriptEntry(c); entry != "" {
			return entry
		}
	}
	return ""
}

// languageQuery 按文件扩展名调用 gopls 或 node/TypeScript 服务执行诊断、查引用或跳定义（限 20 秒超时）。
func languageQuery(ctx context.Context, target, action string, line, col int) (string, error) {
	if action != "diagnostics" && action != "references" && action != "definition" {
		return "", errors.New("请选择 diagnostics、references 或 definition")
	}
	if action != "diagnostics" && (line < 1 || col < 1) {
		return "", errors.New("请传入从 1 开始的 line 和 column")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	switch filepath.Ext(target) {
	case ".go":
		bin := workspace.LocalTool(ctx, "gopls").Path
		if !filepath.IsAbs(bin) {
			home, _ := os.UserHomeDir()
			bin = filepath.Join(home, "go", "bin", "gopls")
			if _, err := os.Stat(bin); err != nil {
				return "", errors.New("需要安装 gopls")
			}
		}
		if action == "diagnostics" {
			cmd = workspace.LocalTool(ctx, bin, "check", "-severity=error", target)
		} else {
			cmd = workspace.LocalTool(ctx, bin, action, fmt.Sprintf("%s:%d:%d", target, line, col))
		}
		cmd.Dir = filepath.Dir(target)
		cmd.Env = append(cmd.Env, "PWD="+cmd.Dir)
	case ".ts", ".tsx":
		cmd = workspace.LocalTool(ctx, "node", "-e", tsQuery, target, action, fmt.Sprint(line), fmt.Sprint(col))
		tsPath := resolveTrustedTypeScript(cmd.Path)
		if tsPath == "" {
			return "", errors.New("未找到受信任的 typescript（可全局安装 npm i -g typescript 或设置 XINGZHOU_TYPESCRIPT_PATH）")
		}
		cmd.Dir = os.TempDir()
		cmd.Env = append(cmd.Env, "XZ_TRUSTED_TYPESCRIPT="+tsPath, "PWD="+cmd.Dir)
	default:
		return "", errors.New("支持 .go、.ts 和 .tsx 文件")
	}
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	result := clipRunes(strings.TrimSpace(string(out)), 12000)
	if err != nil {
		return "", fmt.Errorf("语言服务调用失败 %w %s", err, result)
	}
	if result == "" && action == "diagnostics" {
		result = noFileDiagnostics
	}
	return result, nil
}

// 在整批改动落盘后检查，诊断失败不改变写入结果。
func diagnoseEdit(ctx context.Context, target string, result map[string]any) {
	switch filepath.Ext(target) {
	case ".go", ".ts", ".tsx":
		text, err := languageQuery(ctx, target, "diagnostics", 0, 0)
		if err != nil {
			result["diagnosticError"] = err.Error()
		} else {
			result["diagnostics"] = text
		}
	}
}

// 编译器会加载整个项目，最多并行两个以控制峰值内存。
func diagnosePatch(ctx context.Context, project *task.Project, files []map[string]any) {
	var wg sync.WaitGroup
	slots := make(chan struct{}, 2)
	for _, file := range files {
		if ctx.Err() != nil {
			continue
		}
		target, err := resolveLocalPath(project, fmt.Sprint(file["path"]))
		if err != nil {
			continue
		}
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			addProjectContext(project, target, file)
			if file["action"] != "deleted" && file["action"] != "unchanged" {
				diagnoseEdit(ctx, target, file)
			}
		})
	}
	wg.Wait()
}
