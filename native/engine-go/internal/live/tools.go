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
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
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

func editFileTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "edit_file",
			Description: "对已有文本文件执行精准局部替换（修改已有代码时优先使用，比整文件 write_file 更快更安全）。oldText 必须与文件原文完全匹配（含缩进）；若文件中有多处匹配，请补充更多上下文行或传 replaceAll: true。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":       map[string]string{"type": "string", "description": "文件路径"},
					"oldText":    map[string]string{"type": "string", "description": "要被替换的原始精确文本"},
					"newText":    map[string]string{"type": "string", "description": "替换后的新文本（可为空字符串以删除）"},
					"replaceAll": map[string]any{"type": "boolean", "description": "是否替换文件中全部匹配项，默认 false"},
				},
				"required":             []string{"path", "oldText", "newText"},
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

func (r *Runner) writeWithJournalFallback(ctx context.Context, input task.RunInput, rawPath, target, content string, emit func(task.Update)) (workspace.Change, error) {
	if input.WorkspacePath != "" && input.Project != nil && isInsideDir(input.Project.Path, target) {
		rel, err := filepath.Rel(input.Project.Path, target)
		if err != nil {
			return workspace.Change{}, err
		}
		if err := workspace.EnsureFileParent(input.Project.Path, input.Project.DirectoryKey, rel); err != nil {
			return workspace.Change{}, err
		}
		change, err := r.files.Write(ctx, input.ID, input.Project.Path, input.Project.DirectoryKey, rel, content)
		if err != nil {
			return workspace.Change{}, err
		}
		reportFileChange(change, target, emit)
		return change, nil
	}
	if input.Project != nil && !filepath.IsAbs(rawPath) && !strings.HasPrefix(rawPath, "~") {
		if change, err := r.files.Write(ctx, input.ID, input.Project.Path, input.Project.DirectoryKey, rawPath, content); err == nil {
			reportFileChange(change, target, emit)
			return change, nil
		}
	}
	change, err := writeLocalFile(target, rawPath, content)
	if err != nil {
		return workspace.Change{}, err
	}
	reportFileChange(change, target, emit)
	return change, nil
}

func (r *Runner) applyEditFile(ctx context.Context, input task.RunInput, rawPath, target, oldText, newText string, replaceAll bool, emit func(task.Update)) (map[string]any, error) {
	if oldText == "" {
		return nil, errors.New("oldText 不能为空；创建新文件请使用 write_file")
	}
	data, err := os.ReadFile(target)
	if err != nil {
		return nil, fmt.Errorf("无法读取待编辑文件 %s: %w", rawPath, err)
	}
	if !utf8.Valid(data) {
		return nil, errors.New("目标文件不是 UTF-8 文本，无法使用 edit_file")
	}
	original := string(data)
	count := strings.Count(original, oldText)
	if count == 0 {
		return nil, errors.New("未在文件中找到与 oldText 完全匹配的文本；请先用 read_file 确认最新原文与缩进")
	}
	if count > 1 && !replaceAll {
		return nil, fmt.Errorf("oldText 在文件中匹配到 %d 处，请补充更多前后上下文行使其唯一，或传 replaceAll: true", count)
	}
	var updated string
	if replaceAll {
		updated = strings.ReplaceAll(original, oldText, newText)
	} else {
		updated = strings.Replace(original, oldText, newText, 1)
	}
	change, err := r.writeWithJournalFallback(ctx, input, rawPath, target, updated, emit)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"path":         rawPath,
		"change":       change.Kind,
		"replacements": count,
	}, nil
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
