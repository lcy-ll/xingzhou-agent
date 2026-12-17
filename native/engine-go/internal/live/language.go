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
	case ".ts", ".tsx":
		cmd = workspace.LocalTool(ctx, "node", "-e", tsQuery, target, action, fmt.Sprint(line), fmt.Sprint(col))
	default:
		return "", errors.New("支持 .go、.ts 和 .tsx 文件")
	}
	cmd.Dir = filepath.Dir(target)
	cmd.Env = append(cmd.Env, "PWD="+cmd.Dir)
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
