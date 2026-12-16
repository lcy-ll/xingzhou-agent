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
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	defaultReadLineWindow = 400
	maxReadWindowBytes    = 96 * 1024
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

func readFileTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "read_file",
			Description: "读取本机文本文件并返回带行号的内容。支持相对路径、~ 或绝对路径；大文件可通过 startLine / endLine（从 1 开始）分段精确读取。",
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

func grepSearchTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "grep_search",
			Description: "在目录或文件中按正则表达式或字面量快速搜索代码文本，自动跳过 .git / node_modules / dist 等目录，返回 文件:行号: 内容。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"pattern":       map[string]string{"type": "string", "description": "搜索关键词或正则表达式"},
					"path":          map[string]string{"type": "string", "description": "搜索根目录或单文件，默认 ."},
					"glob":          map[string]string{"type": "string", "description": "可选文件名过滤通配符，例如 *.go、*.tsx"},
					"caseSensitive": map[string]any{"type": "boolean", "description": "是否区分大小写，默认 false"},
				},
				"required":             []string{"pattern"},
				"additionalProperties": false,
			},
		},
	}
}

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

func readLocalFileNumbered(target string, startLine, endLine int) (map[string]any, error) {
	data, err := os.ReadFile(target)
	if err != nil {
		return nil, fmt.Errorf("无法读取文件 %s: %w", target, err)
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
	if input.Project != nil && input.Project.DirectoryKey != "" && isInsideDir(input.Project.Path, target) {
		if rel, err := filepath.Rel(input.Project.Path, target); err == nil && rel != "." {
			_ = workspace.EnsureFileParent(input.Project.Path, input.Project.DirectoryKey, rel)
			if change, wErr := r.files.Write(ctx, input.ID, input.Project.Path, input.Project.DirectoryKey, rel, content); wErr == nil {
				reportFileChange(change, target, emit)
				stepFile := buildStepFileResult(change.Path, target, existedBefore, immediateBefore, content)
				return change, stepFile, nil
			}
		}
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

func (r *Runner) applyEditFile(ctx context.Context, input task.RunInput, rawPath, target, oldText, newText string, replaceAll bool, emit func(task.Update)) (map[string]any, error) {
	res, _, err := r.applyEditFileBatch(ctx, input, rawPath, target, oldText, newText, replaceAll, nil, nil, nil, emit)
	return res, err
}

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
	data, err := os.ReadFile(target)
	if err != nil {
		return nil, nil, fmt.Errorf("无法读取待编辑文件 %s: %w", rawPath, err)
	}
	if !utf8.Valid(data) {
		return nil, nil, errors.New("目标文件不是 UTF-8 文本，无法使用 edit_file")
	}
	updated := string(data)
	totalReplacements := 0
	for i, hunk := range hunks {
		if hunk.OldText == "" {
			return nil, nil, fmt.Errorf("第 %d 处编辑的 oldText 不能为空", i+1)
		}
		count := strings.Count(updated, hunk.OldText)
		if count == 0 {
			if len(hunks) == 1 {
				return nil, nil, errors.New("未在文件中找到与 oldText 完全匹配的文本；请先用 read_file 确认最新原文与缩进")
			}
			return nil, nil, fmt.Errorf("第 %d 处编辑未在文件中找到完全匹配文本（整批编辑未落盘）；请用 read_file 核对最新原文与缩进", i+1)
		}
		if count > 1 && !hunk.ReplaceAll {
			if len(hunks) == 1 {
				return nil, nil, fmt.Errorf("oldText 在文件中匹配到 %d 处，请补充更多前后上下文行使其唯一，或传 replaceAll: true", count)
			}
			return nil, nil, fmt.Errorf("第 %d 处编辑匹配到 %d 处，请补充上下文使其唯一或传 replaceAll: true（整批编辑未落盘）", i+1, count)
		}
		if hunk.ReplaceAll {
			updated = strings.ReplaceAll(updated, hunk.OldText, hunk.NewText)
		} else {
			updated = strings.Replace(updated, hunk.OldText, hunk.NewText, 1)
		}
		totalReplacements += count
	}
	change, stepFile, err := r.writeWithJournalFallback(ctx, input, rawPath, target, updated, baselines, baseMu, emit)
	if err != nil {
		return nil, nil, err
	}
	return map[string]any{
		"path":         change.Path,
		"change":       change.Kind,
		"hunks":        len(hunks),
		"replacements": totalReplacements,
	}, stepFile, nil
}

func runGrepSearch(ctx context.Context, root string, pattern, glob string, caseSensitive bool) (map[string]any, error) {
	if strings.TrimSpace(pattern) == "" {
		return nil, errors.New("pattern 不能为空")
	}
	expr := pattern
	if !caseSensitive {
		expr = "(?i)" + expr
	}
	re, err := regexp.Compile(expr)
	if err != nil {
		// 若不是合法正则，自动退化为精确字面量搜索
		lit := regexp.QuoteMeta(pattern)
		if !caseSensitive {
			lit = "(?i)" + lit
		}
		re = regexp.MustCompile(lit)
	}

	info, err := os.Stat(root)
	if err != nil {
		return nil, fmt.Errorf("搜索路径不存在: %w", err)
	}

	var matches []string
	truncated := false
	scanFile := func(filePath, displayPath string) error {
		f, err := os.Open(filePath)
		if err != nil {
			return nil
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil || st.Size() > 2*1024*1024 {
			return nil
		}
		scanner := bufio.NewScanner(f)
		scanner.Buffer(make([]byte, 4096), 256*1024)
		lineNo := 0
		for scanner.Scan() {
			lineNo++
			raw := scanner.Bytes()
			if lineNo == 1 && bytes.IndexByte(raw, 0) >= 0 {
				return nil // 跳过二进制文件
			}
			line := string(raw)
			if re.MatchString(line) {
				trimmed := strings.TrimSpace(line)
				runes := []rune(trimmed)
				if len(runes) > 220 {
					trimmed = string(runes[:220]) + "…"
				}
				matches = append(matches, fmt.Sprintf("%s:%d: %s", displayPath, lineNo, trimmed))
				if len(matches) >= maxGrepMatches {
					truncated = true
					return fs.SkipAll
				}
			}
		}
		return nil
	}

	if !info.IsDir() {
		_ = scanFile(root, filepath.Base(root))
	} else {
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if walkErr != nil {
				return nil
			}
			if d.IsDir() {
				if p != root && ignoredWalkDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			if glob != "" {
				matched, _ := filepath.Match(glob, d.Name())
				if !matched {
					return nil
				}
			}
			rel, err := filepath.Rel(root, p)
			if err != nil {
				rel = p
			}
			return scanFile(p, filepath.ToSlash(rel))
		})
	}
	return map[string]any{
		"matches":   matches,
		"count":     len(matches),
		"truncated": truncated,
	}, nil
}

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

	var found []string
	truncated := false
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			if p != root && ignoredWalkDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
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

func readLocalImage(target, displayPath string) (map[string]any, *injectedImage, error) {
	data, err := os.ReadFile(target)
	if err != nil {
		return nil, nil, fmt.Errorf("无法读取图片 %s: %w", displayPath, err)
	}
	if len(data) == 0 || len(data) > maxReadImageBytes {
		return nil, nil, fmt.Errorf("图片体积无效或超过 4 MiB 上限（当前 %d 字节）", len(data))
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

func runGitStatus(ctx context.Context, dir string) (map[string]any, error) {
	gitCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	cmd := exec.CommandContext(gitCtx, "git", "status", "--porcelain=v1", "--branch")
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
	statCmd := exec.CommandContext(gitCtx, "git", "diff", "--stat")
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

func runGitDiff(ctx context.Context, baseDir, relOrPath string, staged bool) (map[string]any, error) {
	gitCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	args := []string{"diff", "--no-color"}
	if staged {
		args = append(args, "--staged")
	}
	trimmed := strings.TrimSpace(relOrPath)
	if trimmed != "" && trimmed != "." {
		args = append(args, "--", trimmed)
	}
	cmd := exec.CommandContext(gitCtx, "git", args...)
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

func isLocalPreviewURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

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
		"--allow-file-access-from-files",
		"--user-data-dir=" + profileDir,
		fmt.Sprintf("--window-size=%d,%d", width, height),
		fmt.Sprintf("--virtual-time-budget=%d", waitMs),
		"--screenshot=" + pngPath,
		targetURL,
	}
	cmd := exec.CommandContext(shotCtx, browser, args...)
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
