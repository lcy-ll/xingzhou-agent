// tools.go 实现核心内置本地工具（分段读文件、精准编辑、grep/find、Git 查探、图片读取与无头浏览器截图）。
package live

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	defaultReadLineWindow = 250
	maxReadWindowBytes    = 48 * 1024
	maxReadNumberedBytes  = 16 * 1024 * 1024
	maxGrepMatches        = 80
	maxFindResults        = 150
	maxReadImageBytes     = 4 * 1024 * 1024
	maxGitDiffBytes       = 32 * 1024
)

var ignoredWalkDirs = map[string]bool{
	".git":         true,
	".hg":          true,
	".svn":         true,
	"node_modules": true,
	"dist":         true,
	"build":        true,
	".next":        true,
	".venv":        true,
	"venv":         true,
	"__pycache__":  true,
	"target":       true,
}

type injectedImage struct {
	Path      string
	MediaType string
	DataURL   string
}

// readFileTool 构造 read_file 工具的 JSON Schema 声明。
func readFileTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "read_file",
			Description: "读取本机文本文件并返回带行号的内容。支持相对路径、~ 或绝对路径；大文件可通过 startLine / endLine（从 1 开始）分段读取。工作区内的结果可附局部协作约定路径和项目检查命令。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":      map[string]string{"type": "string", "description": "文件路径（相对、~ 或绝对路径）"},
					"startLine": map[string]any{"type": "integer", "description": "可选起始行号（从 1 开始）"},
					"endLine":   map[string]any{"type": "integer", "description": "可选结束行号（含）"},
				},
				"required":             []string{"path"},
				"additionalProperties": false,
			},
		},
	}
}

type fileEditHunk struct {
	OldText    string `json:"oldText"`
	NewText    string `json:"newText"`
	ReplaceAll bool   `json:"replaceAll"`
}

type localFileBaseline struct {
	existed bool
	before  string
}

// editFileTool 构造 edit_file 精准局部替换工具的 JSON Schema 声明。
func editFileTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "edit_file",
			Description: "对已有文本文件执行精准局部替换（修改已有代码时优先使用，比整文件 write_file 更快更安全）。单处修改传 oldText + newText；同一文件修改多处请传 edits 数组一次性原子完成。oldText 必须与文件原文完全匹配（含缩进）。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":       map[string]string{"type": "string", "description": "文件路径"},
					"oldText":    map[string]string{"type": "string", "description": "单处修改时：要被替换的原始精确文本"},
					"newText":    map[string]string{"type": "string", "description": "单处修改时：替换后的新文本（可为空字符串以删除）"},
					"replaceAll": map[string]any{"type": "boolean", "description": "单处修改时：是否替换全部匹配项，默认 false"},
					"edits": map[string]any{
						"type":        "array",
						"description": "同文件多处原子修改列表，按顺序依次应用；任一处不匹配则整体回滚不落盘",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"oldText":    map[string]string{"type": "string", "description": "要被替换的原始精确文本"},
								"newText":    map[string]string{"type": "string", "description": "替换后的新文本"},
								"replaceAll": map[string]any{"type": "boolean", "description": "是否替换全部匹配项，默认 false"},
							},
							"required":             []string{"oldText", "newText"},
							"additionalProperties": false,
						},
					},
				},
				"required":             []string{"path"},
				"additionalProperties": false,
			},
		},
	}
}

// grepSearchTool 构造 grep_search 文本/正则搜索工具的 JSON Schema 声明。
func grepSearchTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "grep_search",
			Description: "在目录或文件中按正则表达式或字面量快速搜索代码文本（自动遵循 .gitignore 并跳过 .git / node_modules / dist 等噪声目录），返回 文件:行号: 内容。传 contextLines（1-5）可直接附带命中前后上下文行，避免多余的二次 read_file。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"pattern":       map[string]string{"type": "string", "description": "搜索关键词或正则表达式"},
					"path":          map[string]string{"type": "string", "description": "搜索根目录或单文件，默认 ."},
					"glob":          map[string]string{"type": "string", "description": "可选文件名过滤通配符，例如 *.go、*.tsx"},
					"caseSensitive": map[string]any{"type": "boolean", "description": "是否区分大小写，默认 false"},
					"contextLines":  map[string]any{"type": "integer", "description": "可选返回每个命中行前后的上下文行数（0-5，默认 0）"},
				},
				"required":             []string{"pattern"},
				"additionalProperties": false,
			},
		},
	}
}

// findFilesTool 构造 find_files 按文件名或通配符检索工具的 JSON Schema 声明。
func findFilesTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "find_files",
			Description: "按文件名关键词或通配符快速查找项目或本机目录下的文件，自动跳过 .git / node_modules / dist。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"pattern": map[string]string{"type": "string", "description": "文件名通配符（如 *.tsx）或路径子串（如 sidebar）"},
					"path":    map[string]string{"type": "string", "description": "查找根目录，默认 ."},
				},
				"required":             []string{"pattern"},
				"additionalProperties": false,
			},
		},
	}
}

// readImageTool 构造 read_image 本地视觉图片读取工具的 JSON Schema 声明。
func readImageTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "read_image",
			Description: "读取本机图片文件（PNG/JPEG/WebP/GIF）并直接呈现给视觉模型查看，适合验收网页/SVG 截图或分析本机图片。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]string{"type": "string", "description": "图片文件路径（相对、~ 或绝对路径）"},
				},
				"required":             []string{"path"},
				"additionalProperties": false,
			},
		},
	}
}

// gitStatusTool 构造 git_status 只读仓库状态查询工具的 JSON Schema 声明。
func gitStatusTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "git_status",
			Description: "只读查看当前项目或指定目录的 Git 分支、未提交文件清单与简要 diff stat，无需审批，适合修改前确认基线和提交前核对改动范围。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]string{"type": "string", "description": "可选仓库目录路径，默认当前工作区 ."},
				},
				"required":             []string{},
				"additionalProperties": false,
			},
		},
	}
}

// gitDiffTool 构造 git_diff 只读差异查询工具的 JSON Schema 声明。
func gitDiffTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "git_diff",
			Description: "只读查看 Git 精确代码差异（支持全仓库或单文件、工作区或暂存区），适合交付前复核是否有误改、调试残留或无关改动。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":   map[string]string{"type": "string", "description": "可选文件或子目录路径，留空查看全仓库差异"},
					"staged": map[string]any{"type": "boolean", "description": "是否查看暂存区（--staged）差异，默认 false"},
				},
				"required":             []string{},
				"additionalProperties": false,
			},
		},
	}
}

// previewScreenshotTool 构造 preview_screenshot 无头浏览器页面截图工具的 JSON Schema 声明。
func previewScreenshotTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "preview_screenshot",
			Description: "使用本机无头 Chrome/Chromium 渲染本地 HTML/SVG 文件或本机开发页面（http://127.0.0.1 / localhost）并自动截图，直接将渲染画面呈现给视觉模型做排版、遮挡与动画自检。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":   map[string]string{"type": "string", "description": "本地 HTML/SVG 文件路径，或本机开发服务地址（如 http://127.0.0.1:5173）"},
					"width":  map[string]any{"type": "integer", "description": "视口宽度像素，默认 1280（范围 320-2560）"},
					"height": map[string]any{"type": "integer", "description": "视口高度像素，默认 800（范围 240-2000）"},
					"waitMs": map[string]any{"type": "integer", "description": "页面渲染与动画等待毫秒数，默认 800（范围 100-5000）"},
				},
				"required":             []string{"path"},
				"additionalProperties": false,
			},
		},
	}
}

// readLocalFileNumbered 读取 UTF-8 文本文件指定行窗口并附加 1-based 行号，防止单次返回过大。
func readLocalFileNumbered(target string, startLine, endLine int) (map[string]any, error) {
	return readLocalFileNumberedInProject(nil, target, startLine, endLine)
}

// readLocalFileNumberedInProject 在项目边界内通过 os.Root 原子读取 UTF-8 文本文件指定行窗口并附加 1-based 行号。
func readLocalFileNumberedInProject(project *task.Project, target string, startLine, endLine int) (map[string]any, error) {
	data, totalSize, truncatedByCap, err := readFileCappedInProject(project, target, maxReadNumberedBytes)
	if err != nil {
		return nil, fmt.Errorf("无法读取文件 %s: %w", target, err)
	}
	if truncatedByCap {
		return nil, fmt.Errorf("文件体积超过 16 MiB 上限（当前 %d 字节），请改用 grep_search 或 run_command 按需查看", totalSize)
	}
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return nil, errors.New("目标不是 UTF-8 文本文件（图片请用 read_image，二进制文件请用 run_command）")
	}
	raw := string(data)
	allLines := strings.Split(raw, "\n")
	totalLines := len(allLines)

	start := startLine
	if start < 1 {
		start = 1
	}
	if start > totalLines {
		return map[string]any{
			"totalLines": totalLines,
			"startLine":  start,
			"endLine":    totalLines,
			"text":       "",
			"note":       fmt.Sprintf("起始行 %d 超出文件总行数 %d", start, totalLines),
		}, nil
	}

	end := endLine
	if end <= 0 {
		end = min(totalLines, start+defaultReadLineWindow-1)
	} else {
		end = min(totalLines, end)
	}
	if end < start {
		end = start
	}

	var b strings.Builder
	actualEnd := start - 1
	truncated := false
	for i := start; i <= end; i++ {
		line := fmt.Sprintf("%d: %s\n", i, allLines[i-1])
		if b.Len()+len(line) > maxReadWindowBytes && actualEnd >= start {
			truncated = true
			break
		}
		b.WriteString(line)
		actualEnd = i
	}
	hasMore := actualEnd < totalLines
	res := map[string]any{
		"totalLines": totalLines,
		"startLine":  start,
		"endLine":    actualEnd,
		"hasMore":    hasMore,
		"text":       strings.TrimSuffix(b.String(), "\n"),
	}
	if hasMore || truncated {
		res["hint"] = fmt.Sprintf("文件共 %d 行，当前返回第 %d-%d 行；如需其余部分可指定 startLine=%d。", totalLines, start, actualEnd, actualEnd+1)
	}
	return res, nil
}

// buildStepFileResult 计算单次文件写入前后的即时差异，用于步骤卡片展示本次增量改动。
func buildStepFileResult(displayPath, absolutePath string, existedBefore bool, immediateBefore, after string) *task.FileResult {
	kind := "modified"
	if !existedBefore {
		kind = "created"
	} else if immediateBefore == after {
		return nil
	}
	summary := workspace.DescribeDiff(workspace.Change{
		Path:   displayPath,
		Kind:   kind,
		Before: immediateBefore,
		After:  after,
	})
	return &task.FileResult{
		Path:         displayPath,
		AbsolutePath: absolutePath,
		Change:       kind,
		Diff:         summary.Text,
		Added:        &summary.Added,
		Removed:      &summary.Removed,
	}
}

// writeWithJournalFallback 优先通过工作区撤销日志写文件，区外文件则退回本地写入并记录任务基线以计算累计 Diff。
func (r *Runner) writeWithJournalFallback(
	ctx context.Context,
	input task.RunInput,
	rawPath, target, content string,
	baselines map[string]localFileBaseline,
	baseMu *sync.Mutex,
	emit func(task.Update),
) (workspace.Change, *task.FileResult, error) {
	var immediateBefore string
	existedBefore := false
	if existing, err := os.ReadFile(target); err == nil && utf8.Valid(existing) {
		immediateBefore = string(existing)
		existedBefore = true
	}

	// 凡是位于当前绑定项目或本地工作区内的路径（无论模型传相对路径、./ 还是绝对路径），统一归一为规范相对路径走撤销日志与任务累计 Diff。
	// 工作区写入失败（受保护路径、上限、并发冲突等）必须原样返回，不能退回本地写入绕过保护规则。
	if input.Project != nil && input.Project.DirectoryKey != "" && isInsideDir(input.Project.Path, target) {
		rel, err := filepath.Rel(input.Project.Path, target)
		if err != nil || rel == "." {
			return workspace.Change{}, nil, fmt.Errorf("无法写入项目路径 %s", rawPath)
		}
		if err := workspace.EnsureFileParent(input.Project.Path, input.Project.DirectoryKey, rel); err != nil {
			return workspace.Change{}, nil, err
		}
		change, err := r.files.Write(ctx, input.ID, input.Project.Path, input.Project.DirectoryKey, rel, content)
		if err != nil {
			return workspace.Change{}, nil, err
		}
		reportFileChange(change, target, emit)
		stepFile := buildStepFileResult(change.Path, target, existedBefore, immediateBefore, content)
		return change, stepFile, nil
	}

	if baselines != nil && baseMu != nil {
		baseMu.Lock()
		if _, seen := baselines[target]; !seen {
			baselines[target] = localFileBaseline{existed: existedBefore, before: immediateBefore}
		}
		base := baselines[target]
		baseMu.Unlock()

		change, err := writeLocalFile(target, rawPath, content)
		if err != nil {
			return workspace.Change{}, nil, err
		}
		cumKind := "modified"
		if !base.existed {
			cumKind = "created"
		} else if base.before == content {
			cumKind = "unchanged"
		}
		taskChange := workspace.Change{
			Path:   change.Path,
			Kind:   cumKind,
			Before: base.before,
			After:  content,
		}
		reportFileChange(taskChange, target, emit)
		stepFile := buildStepFileResult(change.Path, target, existedBefore, immediateBefore, content)
		return taskChange, stepFile, nil
	}

	change, err := writeLocalFile(target, rawPath, content)
	if err != nil {
		return workspace.Change{}, nil, err
	}
	reportFileChange(change, target, emit)
	stepFile := buildStepFileResult(change.Path, target, existedBefore, immediateBefore, content)
	return change, stepFile, nil
}

// deleteWithJournalFallback 优先通过工作区撤销日志删除项目内文件，区外文件退回本地删除；项目内删除失败原样返回。
func (r *Runner) deleteWithJournalFallback(ctx context.Context, input task.RunInput, rawPath, target string, emit func(task.Update)) (workspace.Change, error) {
	if input.Project != nil && input.Project.DirectoryKey != "" && isInsideDir(input.Project.Path, target) {
		rel, err := filepath.Rel(input.Project.Path, target)
		if err != nil || rel == "." {
			return workspace.Change{}, fmt.Errorf("无法删除项目路径 %s", rawPath)
		}
		change, err := r.files.Delete(ctx, input.ID, input.Project.Path, input.Project.DirectoryKey, rel)
		if err != nil {
			return workspace.Change{}, err
		}
		reportFileChange(change, target, emit)
		return change, nil
	}
	existing, err := os.ReadFile(target)
	if err != nil {
		return workspace.Change{}, fmt.Errorf("无法读取待删除文件 %s: %w", rawPath, err)
	}
	if err := os.Remove(target); err != nil {
		return workspace.Change{}, fmt.Errorf("删除文件失败: %w", err)
	}
	change := workspace.Change{Path: rawPath, Kind: "deleted", Before: string(existing), After: ""}
	reportFileChange(change, target, emit)
	return change, nil
}

// applyEditFile 是单处编辑的便捷包装，内部复用 applyEditFileBatch。
func (r *Runner) applyEditFile(ctx context.Context, input task.RunInput, rawPath, target, oldText, newText string, replaceAll bool, emit func(task.Update)) (map[string]any, error) {
	res, _, err := r.applyEditFileBatch(ctx, input, rawPath, target, oldText, newText, replaceAll, nil, nil, nil, emit)
	return res, err
}

// applyEditFileBatch 读取目标文件并原子应用全部编辑块后落盘，任一处失败不修改磁盘。
func (r *Runner) applyEditFileBatch(
	ctx context.Context,
	input task.RunInput,
	rawPath, target, oldText, newText string,
	replaceAll bool,
	edits []fileEditHunk,
	baselines map[string]localFileBaseline,
	baseMu *sync.Mutex,
	emit func(task.Update),
) (map[string]any, *task.FileResult, error) {
	hunks := edits
	if len(hunks) == 0 {
		if oldText == "" {
			return nil, nil, errors.New("oldText 不能为空（或传入非空 edits 数组）；创建新文件请使用 write_file")
		}
		hunks = []fileEditHunk{{OldText: oldText, NewText: newText, ReplaceAll: replaceAll}}
	}
	data, totalSize, truncatedByCap, err := readFileCappedInProject(input.Project, target, maxReadNumberedBytes)
	if err != nil {
		return nil, nil, fmt.Errorf("无法读取待编辑文件 %s: %w", rawPath, err)
	}
	if truncatedByCap {
		return nil, nil, fmt.Errorf("待编辑文件超过 16 MiB 上限（当前 %d 字节）", totalSize)
	}
	if !utf8.Valid(data) {
		return nil, nil, errors.New("目标文件不是 UTF-8 文本，无法使用 edit_file")
	}
	updated, totalReplacements, fuzzyUsed, err := applyHunksToText(string(data), hunks)
	if err != nil {
		return nil, nil, err
	}
	change, stepFile, err := r.writeWithJournalFallback(ctx, input, rawPath, target, updated, baselines, baseMu, emit)
	if err != nil {
		return nil, nil, err
	}
	out := map[string]any{
		"path":         change.Path,
		"change":       change.Kind,
		"hunks":        len(hunks),
		"replacements": totalReplacements,
	}
	if fuzzyUsed {
		out["fuzzyMatched"] = true
	}
	return out, stepFile, nil
}

// runGrepSearch 是无上下文行的 grep 搜索便捷入口。
func runGrepSearch(ctx context.Context, root string, pattern, glob string, caseSensitive bool) (map[string]any, error) {
	return runGrepSearchWithContext(ctx, root, pattern, glob, caseSensitive, 0)
}

// runGrepSearchWithContext 优先使用本机 ripgrep 搜索，不可用时回退至遵循 .gitignore 的纯 Go 并发扫描。
func runGrepSearchWithContext(ctx context.Context, root string, pattern, glob string, caseSensitive bool, contextLines int) (map[string]any, error) {
	return runGrepSearchInProject(ctx, nil, root, pattern, glob, caseSensitive, contextLines)
}

// runGrepSearchInProject 在项目边界内执行目录或单文件搜索，单文件扫描通过 os.Root 防止符号链接越界与 TOCTOU。
func runGrepSearchInProject(ctx context.Context, project *task.Project, root string, pattern, glob string, caseSensitive bool, contextLines int) (map[string]any, error) {
	if strings.TrimSpace(pattern) == "" {
		return nil, errors.New("pattern 不能为空")
	}
	contextLines = max(0, min(5, contextLines))

	info, err := os.Stat(root)
	if err != nil {
		return nil, fmt.Errorf("搜索路径不存在: %w", err)
	}

	// 优先调用本机 ripgrep（自动遵循 .gitignore 且在大仓库中速度领先数量级），不可用时无缝回退至纯 Go 引擎。
	if info.IsDir() {
		if res, ok := tryRipgrepSearch(ctx, root, pattern, glob, caseSensitive, contextLines); ok {
			return res, nil
		}
		return runGrepSearchGoFallback(ctx, root, pattern, glob, caseSensitive, contextLines)
	}

	re := compileGrepRegexp(pattern, caseSensitive)
	var hits grepHits
	if base, rel, inside := projectRelativePath(project, root); inside {
		rootFS, openErr := os.OpenRoot(base)
		if openErr != nil {
			return nil, fmt.Errorf("无法打开项目根目录: %w", openErr)
		}
		defer rootFS.Close()
		hits = scanLimitedInRoot(rootFS, root, filepath.ToSlash(rel), re, contextLines, maxGrepMatches)
	} else {
		hits = scanMatches(root, filepath.Base(root), re, contextLines)
	}
	return map[string]any{"matches": hits.lines, "count": hits.count, "truncated": hits.count >= maxGrepMatches}, ctx.Err()
}

// compileGrepRegexp 编译搜索正则表达式，非法正则时自动退化为精确字面量匹配。
func compileGrepRegexp(pattern string, caseSensitive bool) *regexp.Regexp {
	expr := pattern
	if !caseSensitive {
		expr = "(?i)" + expr
	}
	re, err := regexp.Compile(expr)
	if err != nil {
		lit := regexp.QuoteMeta(pattern)
		if !caseSensitive {
			lit = "(?i)" + lit
		}
		re = regexp.MustCompile(lit)
	}
	return re
}

// runGrepSearchGoFallback 是无 ripgrep 时的纯 Go 目录并发扫描回退路径；与 rg 默认行为一致，自动跳过隐藏目录/隐藏文件及敏感路径，并通过 os.Root 锁定根目录防符号链接越界。
func runGrepSearchGoFallback(ctx context.Context, root, pattern, glob string, caseSensitive bool, contextLines int) (map[string]any, error) {
	re := compileGrepRegexp(pattern, caseSensitive)
	rootFS, err := os.OpenRoot(root)
	if err != nil {
		return nil, fmt.Errorf("无法打开搜索根目录: %w", err)
	}
	defer rootFS.Close()

	ignoreRules := loadGitignoreRules(root)
	var hits grepHits
	batch := make([]grepFile, 0, grepParallelism)
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return nil
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if d.IsDir() {
			if p != root && (strings.HasPrefix(d.Name(), ".") || ignoredWalkDirs[d.Name()] || isSensitivePath(p) || ignoreRules.matches(d.Name(), relSlash, true)) {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") || isSensitivePath(p) || ignoreRules.matches(d.Name(), relSlash, false) {
			return nil
		}
		if glob != "" {
			matched, _ := filepath.Match(glob, d.Name())
			if !matched {
				return nil
			}
		}
		if !d.Type().IsRegular() {
			return nil
		}
		batch = append(batch, grepFile{p, relSlash})
		if len(batch) < cap(batch) {
			return nil
		}
		err := scanBatchInRoot(ctx, rootFS, batch, re, contextLines, &hits)
		batch = batch[:0]
		return err
	})
	if len(batch) > 0 {
		_ = scanBatchInRoot(ctx, rootFS, batch, re, contextLines, &hits)
	}
	return map[string]any{"matches": hits.lines, "count": hits.count, "truncated": hits.count >= maxGrepMatches}, ctx.Err()
}

// tryRipgrepSearch 尝试调用本机 rg 执行快速搜索，遇到无效正则时自动退化为字面量模式。
func tryRipgrepSearch(ctx context.Context, root, pattern, glob string, caseSensitive bool, contextLines int) (map[string]any, bool) {
	rgBin, err := exec.LookPath("rg")
	if err != nil {
		// 兼容 macOS Homebrew 默认路径
		for _, candidate := range []string{"/opt/homebrew/bin/rg", "/usr/local/bin/rg"} {
			if st, statErr := os.Stat(candidate); statErr == nil && !st.IsDir() {
				rgBin = candidate
				break
			}
		}
	}
	if rgBin == "" {
		return nil, false
	}

	run := func(fixed bool) ([]byte, error) {
		rgCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		args := []string{
			"--no-require-git", "--line-number",
			"--with-filename",
			"--no-heading",
			"--color=never",
			"--max-filesize=2M",
			"--glob=!node_modules/**",
			"--glob=!dist/**",
		}
		if !caseSensitive {
			args = append(args, "-i")
		}
		if contextLines > 0 {
			args = append(args, fmt.Sprintf("-C%d", contextLines))
		}
		if glob != "" {
			args = append(args, "--glob="+glob)
		}
		// 敏感路径排除规则置于用户 glob 之后，防止显式 glob=".env*" 绕过隐藏文件过滤。
		args = append(args,
			"--glob=!.git/**",
			"--glob=!.ssh/**",
			"--glob=!.env",
			"--glob=!.env.*",
		)
		if fixed {
			args = append(args, "--fixed-strings")
		}
		args = append(args, "--", pattern, ".")
		cmd := exec.CommandContext(rgCtx, rgBin, args...)
		cmd.Dir = root
		return cmd.Output()
	}

	out, err := run(false)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			if exitErr.ExitCode() == 1 {
				return map[string]any{"matches": []string{}, "count": 0, "truncated": false}, true
			}
			// 正则解析失败时自动退化为字面量搜索
			if exitErr.ExitCode() == 2 {
				out, err = run(true)
				if err != nil {
					if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
						return map[string]any{"matches": []string{}, "count": 0, "truncated": false}, true
					}
					return nil, false
				}
			} else {
				return nil, false
			}
		} else {
			return nil, false
		}
	}

	var matches []string
	matchCount := 0
	truncated := false
	maxLines := maxGrepMatches * (1 + 2*contextLines)
	scanner := bufio.NewScanner(bytes.NewReader(out))
	scanner.Buffer(make([]byte, 4096), 256*1024)
	for scanner.Scan() {
		line := strings.TrimPrefix(scanner.Text(), "./")
		if line == "" {
			continue
		}
		runes := []rune(line)
		if len(runes) > 260 {
			line = string(runes[:260]) + "…"
		}
		matches = append(matches, line)
		if line != "--" && (contextLines == 0 || isRipgrepMatchLine(line)) {
			matchCount++
		}
		if matchCount >= maxGrepMatches || len(matches) >= maxLines {
			truncated = true
			break
		}
	}
	return map[string]any{
		"matches":   matches,
		"count":     matchCount,
		"truncated": truncated,
	}, true
}

func isRipgrepMatchLine(line string) bool {
	// 格式 path:line:text 表示命中行，path-line-text 表示上下文行
	idx := strings.IndexByte(line, ':')
	if idx <= 0 {
		return false
	}
	rest := line[idx+1:]
	idx2 := strings.IndexByte(rest, ':')
	if idx2 <= 0 {
		return false
	}
	for i := 0; i < idx2; i++ {
		if rest[i] < '0' || rest[i] > '9' {
			return false
		}
	}
	return true
}

type gitignoreRules struct {
	patterns []gitignorePattern
}

type gitignorePattern struct {
	pattern string
	dirOnly bool
	hasPath bool
}

// loadGitignoreRules 解析根目录 .gitignore 的基础忽略模式，供纯 Go 文件遍历复用。
func loadGitignoreRules(root string) gitignoreRules {
	data, err := os.ReadFile(filepath.Join(root, ".gitignore"))
	if err != nil || len(data) == 0 {
		return gitignoreRules{}
	}
	var rules gitignoreRules
	for _, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "!") {
			continue
		}
		dirOnly := strings.HasSuffix(line, "/")
		line = strings.TrimSuffix(line, "/")
		line = strings.TrimPrefix(line, "/")
		if line == "" {
			continue
		}
		rules.patterns = append(rules.patterns, gitignorePattern{
			pattern: line,
			dirOnly: dirOnly,
			hasPath: strings.Contains(line, "/"),
		})
	}
	return rules
}

func (g gitignoreRules) matches(name, relSlash string, isDir bool) bool {
	for _, rule := range g.patterns {
		if rule.dirOnly && !isDir {
			continue
		}
		if rule.hasPath {
			if ok, _ := filepath.Match(rule.pattern, relSlash); ok {
				return true
			}
			continue
		}
		if ok, _ := filepath.Match(rule.pattern, name); ok {
			return true
		}
	}
	return false
}

// runFindFiles 遍历目录按通配符或路径子串查找文件，自动跳过常见构建产物目录与 .gitignore 项。
func runFindFiles(ctx context.Context, root, pattern string) (map[string]any, error) {
	pat := strings.TrimSpace(pattern)
	if pat == "" {
		return nil, errors.New("pattern 不能为空")
	}
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return nil, errors.New("查找根目录不存在或不是目录")
	}
	lowerPat := strings.ToLower(pat)
	hasGlob := strings.ContainsAny(pat, "*?[")

	ignoreRules := loadGitignoreRules(root)
	var found []string
	truncated := false
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if d.IsDir() {
			if p != root && (ignoredWalkDirs[d.Name()] || isSensitivePath(p) || ignoreRules.matches(d.Name(), relSlash, true)) {
				return filepath.SkipDir
			}
			return nil
		}
		if isSensitivePath(p) || ignoreRules.matches(d.Name(), relSlash, false) {
			return nil
		}
		ok := false
		if hasGlob {
			if m, _ := filepath.Match(lowerPat, strings.ToLower(d.Name())); m {
				ok = true
			} else if m, _ := filepath.Match(lowerPat, strings.ToLower(relSlash)); m {
				ok = true
			}
		} else {
			ok = strings.Contains(strings.ToLower(relSlash), lowerPat)
		}
		if ok {
			found = append(found, relSlash)
			if len(found) >= maxFindResults {
				truncated = true
				return fs.SkipAll
			}
		}
		return nil
	})
	sort.Strings(found)
	return map[string]any{
		"files":     found,
		"count":     len(found),
		"truncated": truncated,
	}, nil
}

// readLocalImage 校验图片体积与 MIME 类型后编码为 data URL，供后续多模态视觉消息注入。
func readLocalImage(target, displayPath string) (map[string]any, *injectedImage, error) {
	return readProjectImage(nil, target, displayPath)
}

// readProjectImage 在项目边界内通过 os.Root 原子读取并校验图片，防符号链接越界与 TOCTOU。
func readProjectImage(project *task.Project, target, displayPath string) (map[string]any, *injectedImage, error) {
	data, totalSize, truncatedByCap, err := readFileCappedInProject(project, target, maxReadImageBytes)
	if err != nil {
		return nil, nil, fmt.Errorf("无法读取图片 %s: %w", displayPath, err)
	}
	if len(data) == 0 || truncatedByCap {
		return nil, nil, fmt.Errorf("图片体积无效或超过 4 MiB 上限（当前 %d 字节）", totalSize)
	}
	mediaType := http.DetectContentType(data)
	switch mediaType {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
	default:
		return nil, nil, fmt.Errorf("不支持的图片格式：%s（仅支持 PNG/JPEG/WebP/GIF）", mediaType)
	}
	dataURL := "data:" + mediaType + ";base64," + base64.StdEncoding.EncodeToString(data)
	return map[string]any{
		"path":      displayPath,
		"mediaType": mediaType,
		"sizeBytes": len(data),
		"note":      "图片已加载并附在随后的视觉消息中，请直接观察画面内容。",
	}, &injectedImage{
		Path:      displayPath,
		MediaType: mediaType,
		DataURL:   dataURL,
	}, nil
}

// safeGitArgs 返回禁用外部 diff/textconv/fsmonitor/hooks/sshCommand 的安全 Git 前置参数。
func safeGitArgs(subcommand ...string) []string {
	args := []string{
		"-c", "core.fsmonitor=false",
		"-c", "core.hooksPath=/dev/null",
		"-c", "diff.external=",
		"-c", "core.sshCommand=false",
	}
	return append(args, subcommand...)
}

// runGitStatus 查询目录的 Git 分支、未提交文件清单及 diff stat，非 Git 仓库返回友好提示。
func runGitStatus(ctx context.Context, dir string) (map[string]any, error) {
	gitCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	cmd := workspace.LocalTool(gitCtx, "git", safeGitArgs("status", "--porcelain=v1", "--branch")...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if strings.Contains(strings.ToLower(msg), "not a git repository") {
			return map[string]any{
				"isGitRepo": false,
				"note":      "当前目录不是 Git 仓库。",
			}, nil
		}
		return nil, fmt.Errorf("git status 执行失败: %s", msg)
	}
	lines := strings.Split(strings.TrimRight(string(out), "\r\n"), "\n")
	branch := ""
	var dirtyFiles []string
	for i, line := range lines {
		if i == 0 && strings.HasPrefix(line, "## ") {
			branch = strings.TrimPrefix(line, "## ")
			continue
		}
		if strings.TrimSpace(line) != "" {
			dirtyFiles = append(dirtyFiles, line)
		}
	}
	statCmd := workspace.LocalTool(gitCtx, "git", safeGitArgs("diff", "--no-ext-diff", "--no-textconv", "--stat")...)
	statCmd.Dir = dir
	statOut, _ := statCmd.Output()
	diffStat := strings.TrimSpace(string(statOut))
	if len(diffStat) > 4096 {
		diffStat = strings.ToValidUTF8(diffStat[:4096], "") + "\n…（已截断）"
	}
	return map[string]any{
		"isGitRepo":  true,
		"branch":     branch,
		"clean":      len(dirtyFiles) == 0,
		"dirtyCount": len(dirtyFiles),
		"dirtyFiles": dirtyFiles,
		"diffStat":   diffStat,
	}, nil
}

// runGitDiff 获取工作区或暂存区的精确代码差异，超长时截断至 32 KiB 上限。
func runGitDiff(ctx context.Context, baseDir, relOrPath string, staged bool) (map[string]any, error) {
	gitCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	args := safeGitArgs("diff", "--no-color", "--no-ext-diff", "--no-textconv")
	if staged {
		args = append(args, "--staged")
	}
	trimmed := strings.TrimSpace(relOrPath)
	if trimmed != "" && trimmed != "." {
		args = append(args, "--", trimmed)
	}
	cmd := workspace.LocalTool(gitCtx, "git", args...)
	cmd.Dir = baseDir
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if strings.Contains(strings.ToLower(msg), "not a git repository") {
			return map[string]any{
				"isGitRepo": false,
				"diff":      "",
				"note":      "当前目录不是 Git 仓库。",
			}, nil
		}
		return nil, fmt.Errorf("git diff 执行失败: %s", msg)
	}
	raw := string(out)
	totalBytes := len(raw)
	truncated := false
	if len(raw) > maxGitDiffBytes {
		raw = strings.ToValidUTF8(raw[:maxGitDiffBytes], "") + "\n…（diff 较长已截断，可传具体 path 分文件查看）"
		truncated = true
	}
	return map[string]any{
		"isGitRepo":  true,
		"staged":     staged,
		"path":       trimmed,
		"empty":      totalBytes == 0,
		"totalBytes": totalBytes,
		"truncated":  truncated,
		"diff":       raw,
	}, nil
}

// findHeadlessBrowser 依次在 macOS 常见应用目录与 PATH 中定位可用于无头截图的 Chromium 系浏览器。
func findHeadlessBrowser() string {
	candidates := []string{
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
	}
	for _, path := range candidates {
		if st, err := os.Stat(path); err == nil && !st.IsDir() {
			return path
		}
	}
	for _, bin := range []string{"google-chrome", "chromium", "chromium-browser"} {
		if path, err := exec.LookPath(bin); err == nil {
			return path
		}
	}
	return ""
}

// isLocalPreviewURL 判断地址是否为允许免审批直接截图的本机开发服务 URL。
func isLocalPreviewURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// runPreviewScreenshot 启动无头浏览器渲染本地 HTML/SVG 或本机开发页并截图，返回视觉注入数据。
func runPreviewScreenshot(ctx context.Context, project *task.Project, rawPath string, width, height, waitMs int) (map[string]any, *injectedImage, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return nil, nil, errors.New("path 不能为空")
	}
	browser := findHeadlessBrowser()
	if browser == "" {
		return nil, nil, errors.New("未在本机找到 Chrome/Chromium/Edge/Brave 浏览器，无法自动渲染截图")
	}
	if width <= 0 {
		width = 1280
	}
	width = max(320, min(2560, width))
	if height <= 0 {
		height = 800
	}
	height = max(240, min(2000, height))
	if waitMs <= 0 {
		waitMs = 800
	}
	waitMs = max(100, min(5000, waitMs))

	targetURL := trimmed
	if !isLocalPreviewURL(trimmed) {
		absPath, err := resolveLocalPath(project, trimmed)
		if err != nil {
			return nil, nil, err
		}
		st, err := os.Stat(absPath)
		if err != nil || st.IsDir() {
			return nil, nil, fmt.Errorf("目标页面文件不存在或为目录：%s", trimmed)
		}
		targetURL = (&url.URL{Scheme: "file", Path: absPath}).String()
	}

	tmpDir, err := os.MkdirTemp("", "xingzhou-shot-*")
	if err != nil {
		return nil, nil, fmt.Errorf("无法创建临时截图目录: %w", err)
	}
	defer os.RemoveAll(tmpDir)
	pngPath := filepath.Join(tmpDir, "preview.png")
	profileDir := filepath.Join(tmpDir, "profile")

	shotCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	args := []string{
		"--headless=new",
		"--disable-gpu",
		"--no-first-run",
		"--no-default-browser-check",
		"--hide-scrollbars",
		"--user-data-dir=" + profileDir,
		fmt.Sprintf("--window-size=%d,%d", width, height),
		fmt.Sprintf("--virtual-time-budget=%d", waitMs),
		"--screenshot=" + pngPath,
		targetURL,
	}
	cmd := workspace.LocalTool(shotCtx, browser, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 750 * time.Millisecond
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return os.ErrProcessDone
		}
		if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
			return err
		}
		return nil
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		if shotCtx.Err() == context.DeadlineExceeded {
			return nil, nil, errors.New("无头浏览器渲染超时（20s）")
		}
		msg := strings.TrimSpace(string(out))
		if len(msg) > 400 {
			msg = msg[:400] + "…"
		}
		return nil, nil, fmt.Errorf("网页截图失败: %v %s", err, msg)
	}

	meta, img, err := readLocalImage(pngPath, trimmed)
	if err != nil {
		return nil, nil, fmt.Errorf("无头浏览器未生成有效截图: %w", err)
	}
	meta["width"] = width
	meta["height"] = height
	meta["note"] = "已完成无头浏览器渲染截图并附在随后的视觉消息中，请直接检查画面排版、遮挡与细节。"
	return meta, img, nil
}
