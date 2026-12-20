// patch.go 实现 apply_patch 跨文件原子补丁工具及三层渐进容错文本替换算法。
package live

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	maxPatchOperations = 24
	maxPatchReadBytes  = 2 * 1024 * 1024
)

type patchOperation struct {
	Action string         `json:"action"` // create | update | delete
	Path   string         `json:"path"`
	Text   *string        `json:"text,omitempty"`
	Edits  []fileEditHunk `json:"edits,omitempty"`
}

// applyPatchTool 构造 apply_patch 批量文件变更工具的 JSON Schema 声明。
func applyPatchTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "apply_patch",
			Description: "单次工具调用原子性地对多个文件执行创建、局部编辑或删除（跨文件联动重构、改函数签名和同步调用方时优先使用，大幅减少往返轮次）。先在内存中预检全部文件与替换片段，任一处不匹配则整批回滚、不修改磁盘上任何文件。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"operations": map[string]any{
						"type":        "array",
						"description": "待执行的文件变更列表（最多 24 个文件）",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"action": map[string]any{
									"type":        "string",
									"enum":        []string{"create", "update", "delete"},
									"description": "操作类型：create（新建/覆盖）、update（局部编辑）、delete（删除文件）",
								},
								"path": map[string]string{"type": "string", "description": "文件路径"},
								"text": map[string]string{"type": "string", "description": "action=create 时的完整文件内容"},
								"edits": map[string]any{
									"type":        "array",
									"description": "action=update 时的局部替换列表",
									"items": map[string]any{
										"type": "object",
										"properties": map[string]any{
											"oldText":    map[string]string{"type": "string"},
											"newText":    map[string]string{"type": "string"},
											"replaceAll": map[string]any{"type": "boolean"},
										},
										"required":             []string{"oldText", "newText"},
										"additionalProperties": false,
									},
								},
							},
							"required":             []string{"action", "path"},
							"additionalProperties": false,
						},
					},
				},
				"required":             []string{"operations"},
				"additionalProperties": false,
			},
		},
	}
}

// applyHunksToText 对文本内容依次应用多个编辑块，内置三层渐进容错匹配（精确 -> 忽略行尾空白 -> 缩进自适应块匹配），并完整保留原文件 CRLF/LF 换行风格。
func applyHunksToText(original string, hunks []fileEditHunk) (string, int, bool, error) {
	useCRLF := strings.Contains(original, "\r\n")
	updated := strings.ReplaceAll(original, "\r\n", "\n")
	totalReplacements := 0
	fuzzyUsed := false

	for i, hunk := range hunks {
		if hunk.OldText == "" {
			return "", 0, false, fmt.Errorf("第 %d 处编辑的 oldText 不能为空", i+1)
		}
		oldNorm := strings.ReplaceAll(hunk.OldText, "\r\n", "\n")
		newNorm := strings.ReplaceAll(hunk.NewText, "\r\n", "\n")

		// 第一层：精确子串匹配
		if count := strings.Count(updated, oldNorm); count > 0 {
			if count > 1 && !hunk.ReplaceAll {
				return "", 0, false, ambiguousEditError(i+1, len(hunks), count)
			}
			if hunk.ReplaceAll {
				updated = strings.ReplaceAll(updated, oldNorm, newNorm)
			} else {
				updated = strings.Replace(updated, oldNorm, newNorm, 1)
			}
			totalReplacements += count
			continue
		}

		// 第二层：按行忽略行尾空白（space/tab）匹配
		if next, count, matched, err := replaceByNormalizedLines(updated, oldNorm, newNorm, hunk.ReplaceAll, false); err != nil {
			return "", 0, false, err
		} else if matched {
			updated = next
			totalReplacements += count
			fuzzyUsed = true
			continue
		}

		// 第三层：多行块缩进自适应匹配（要求 oldText 至少包含 2 行非空代码且唯一匹配）
		if nonEmptyLineCount(oldNorm) >= 2 {
			if next, count, matched, err := replaceByNormalizedLines(updated, oldNorm, newNorm, hunk.ReplaceAll, true); err != nil {
				return "", 0, false, err
			} else if matched {
				updated = next
				totalReplacements += count
				fuzzyUsed = true
				continue
			}
		}

		hint := closestAnchorHint(updated, oldNorm)
		if len(hunks) == 1 {
			return "", 0, false, fmt.Errorf("未在文件中找到与 oldText 匹配的文本；请先用 read_file 确认最新原文%s", hint)
		}
		return "", 0, false, fmt.Errorf("第 %d 处编辑未在文件中找到匹配文本（整批编辑未落盘）；请用 read_file 核对最新原文%s", i+1, hint)
	}

	if useCRLF {
		updated = strings.ReplaceAll(updated, "\n", "\r\n")
	}
	return updated, totalReplacements, fuzzyUsed, nil
}

func ambiguousEditError(idx, total, count int) error {
	if total == 1 {
		return fmt.Errorf("oldText 在文件中匹配到 %d 处，请补充更多前后上下文行使其唯一，或传 replaceAll: true", count)
	}
	return fmt.Errorf("第 %d 处编辑匹配到 %d 处，请补充上下文使其唯一或传 replaceAll: true（整批编辑未落盘）", idx, count)
}

func nonEmptyLineCount(s string) int {
	n := 0
	for _, line := range strings.Split(s, "\n") {
		if strings.TrimSpace(line) != "" {
			n++
		}
	}
	return n
}

// replaceByNormalizedLines 按行规范化（忽略行尾空白或全部前导缩进）执行匹配与从后向前的安全替换。
func replaceByNormalizedLines(content, oldText, newText string, replaceAll, ignoreIndent bool) (string, int, bool, error) {
	fileLines := strings.Split(content, "\n")
	oldLines := strings.Split(oldText, "\n")
	// 若 oldText 以换行符结尾且最后拆出空元素，避免把多余空行算成待匹配行
	trailingNL := strings.HasSuffix(oldText, "\n")
	if trailingNL && len(oldLines) > 1 && oldLines[len(oldLines)-1] == "" {
		oldLines = oldLines[:len(oldLines)-1]
	}
	if len(oldLines) == 0 || len(oldLines) > len(fileLines) {
		return "", 0, false, nil
	}

	norm := func(line string) string {
		if ignoreIndent {
			return strings.TrimSpace(line)
		}
		return strings.TrimRight(line, " \t")
	}

	normOld := make([]string, len(oldLines))
	for i, l := range oldLines {
		normOld[i] = norm(l)
	}

	var matchStarts []int
	for i := 0; i <= len(fileLines)-len(oldLines); i++ {
		ok := true
		for j := range oldLines {
			if norm(fileLines[i+j]) != normOld[j] {
				ok = false
				break
			}
		}
		if ok {
			matchStarts = append(matchStarts, i)
			i += len(oldLines) - 1
		}
	}
	if len(matchStarts) == 0 {
		return "", 0, false, nil
	}
	if len(matchStarts) > 1 && !replaceAll {
		return "", 0, false, fmt.Errorf("容错匹配到 %d 处相似片段，请补充更多上下文行使其唯一，或传 replaceAll: true", len(matchStarts))
	}

	newLines := strings.Split(newText, "\n")
	if trailingNL && strings.HasSuffix(newText, "\n") && len(newLines) > 1 && newLines[len(newLines)-1] == "" {
		newLines = newLines[:len(newLines)-1]
	}

	// 从后向前替换，避免偏移错位
	result := append([]string(nil), fileLines...)
	for k := len(matchStarts) - 1; k >= 0; k-- {
		start := matchStarts[k]
		end := start + len(oldLines)
		replacement := newLines
		if ignoreIndent {
			replacement = reindentReplacement(fileLines[start:end], oldLines, newLines)
		}
		next := make([]string, 0, len(result)-len(oldLines)+len(replacement))
		next = append(next, result[:start]...)
		next = append(next, replacement...)
		next = append(next, result[end:]...)
		result = next
	}
	return strings.Join(result, "\n"), len(matchStarts), true, nil
}

func leadingWhitespace(s string) string {
	i := 0
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	return s[:i]
}

// reindentReplacement 根据文件真实首行缩进与传入片段缩进的差值，自动重排替换块缩进。
func reindentReplacement(actualOld, givenOld, givenNew []string) []string {
	var targetBase, givenBase string
	for i := range givenOld {
		if strings.TrimSpace(givenOld[i]) != "" {
			givenBase = leadingWhitespace(givenOld[i])
			if i < len(actualOld) {
				targetBase = leadingWhitespace(actualOld[i])
			}
			break
		}
	}
	if targetBase == givenBase {
		return givenNew
	}
	out := make([]string, len(givenNew))
	for i, line := range givenNew {
		if strings.TrimSpace(line) == "" {
			out[i] = ""
			continue
		}
		if strings.HasPrefix(line, givenBase) {
			out[i] = targetBase + strings.TrimPrefix(line, givenBase)
		} else {
			out[i] = targetBase + strings.TrimLeft(line, " \t")
		}
	}
	return out
}

// closestAnchorHint 在替换失败时查找 oldText 首个有效行在原文中的相近行号，引导模型重新核对。
func closestAnchorHint(content, oldText string) string {
	anchor := ""
	for _, line := range strings.Split(oldText, "\n") {
		trimmed := strings.TrimSpace(line)
		if len(trimmed) >= 6 {
			anchor = trimmed
			break
		}
	}
	if anchor == "" {
		return ""
	}
	for idx, line := range strings.Split(content, "\n") {
		if strings.Contains(line, anchor) {
			return fmt.Sprintf("（提示：相近首行出现在第 %d 行附近，可用 read_file startLine=%d 核对）", idx+1, max(1, idx-4))
		}
	}
	return ""
}

type preparedPatchOp struct {
	op            patchOperation
	target        string
	newContent    string
	beforeExisted bool
	beforeContent string
	hunks         int
	fuzzy         bool
}

// runApplyPatch 先在内存中预演全部增删改操作，全部通过后再依次落盘、记录撤销基线并触发诊断。
func (r *Runner) runApplyPatch(
	ctx context.Context,
	input task.RunInput,
	ops []patchOperation,
	baselines map[string]localFileBaseline,
	baseMu *sync.Mutex,
	emit func(task.Update),
) (map[string]any, error) {
	if len(ops) == 0 {
		return nil, errors.New("operations 不能为空")
	}
	if len(ops) > maxPatchOperations {
		return nil, fmt.Errorf("单次 apply_patch 最多包含 %d 个文件操作", maxPatchOperations)
	}

	// 阶段 1：全量内存预检（任一文件出错则整批回滚，不写磁盘）
	prepared := make([]preparedPatchOp, 0, len(ops))
	virtualContent := make(map[string]string)
	virtualDeleted := make(map[string]bool)

	for i, op := range ops {
		if strings.TrimSpace(op.Path) == "" {
			return nil, fmt.Errorf("第 %d 项操作缺少 path（整批未落盘）", i+1)
		}
		target, err := resolveLocalPath(input.Project, op.Path)
		if err != nil {
			return nil, fmt.Errorf("第 %d 项操作路径无效 (%s): %w", i+1, op.Path, err)
		}
		if input.Project != nil && input.Project.DirectoryKey != "" && isInsideDir(input.Project.Path, target) {
			rel, rErr := filepath.Rel(input.Project.Path, target)
			if rErr != nil || rel == "." {
				return nil, fmt.Errorf("第 %d 项操作 (%s) 路径无效（整批未落盘）", i+1, op.Path)
			}
			if rErr := workspace.ValidateRelative(rel); rErr != nil {
				return nil, fmt.Errorf("第 %d 项操作 (%s) 无法执行：%w（整批未落盘）", i+1, op.Path, rErr)
			}
		}
		switch op.Action {
		case "create":
			if op.Text == nil {
				return nil, fmt.Errorf("第 %d 项操作 (%s) action=create 缺少 text（整批未落盘）", i+1, op.Path)
			}
			beforeText, existed := virtualContent[target]
			if !existed && !virtualDeleted[target] {
				st, sErr := os.Stat(target)
				if sErr == nil {
					if st.IsDir() {
						return nil, fmt.Errorf("第 %d 项操作不能覆盖目录 (%s)（整批未落盘）", i+1, op.Path)
					}
					data, totalSize, truncatedByCap, rErr := readFileCapped(target, maxPatchReadBytes)
					if rErr != nil {
						return nil, fmt.Errorf("第 %d 项操作无法读取已有文件 %s: %w（整批未落盘）", i+1, op.Path, rErr)
					}
					if truncatedByCap {
						return nil, fmt.Errorf("第 %d 项操作已有文件超过 2 MiB 上限 (%s, %d 字节)（整批未落盘）", i+1, op.Path, totalSize)
					}
					existed = true
					beforeText = string(data)
				} else if !errors.Is(sErr, os.ErrNotExist) {
					return nil, fmt.Errorf("第 %d 项操作无法访问 %s: %w（整批未落盘）", i+1, op.Path, sErr)
				}
			}
			virtualContent[target] = *op.Text
			virtualDeleted[target] = false
			prepared = append(prepared, preparedPatchOp{
				op: op, target: target, newContent: *op.Text,
				beforeExisted: existed, beforeContent: beforeText,
			})
		case "update":
			if len(op.Edits) == 0 {
				return nil, fmt.Errorf("第 %d 项操作 (%s) action=update 缺少 edits（整批未落盘）", i+1, op.Path)
			}
			if virtualDeleted[target] {
				return nil, fmt.Errorf("第 %d 项操作 (%s) 目标已在同批中被删除（整批未落盘）", i+1, op.Path)
			}
			currentText, ok := virtualContent[target]
			if !ok {
				data, totalSize, truncatedByCap, rErr := readFileCapped(target, maxPatchReadBytes)
				if rErr != nil {
					return nil, fmt.Errorf("第 %d 项操作无法读取 %s: %w（整批未落盘）", i+1, op.Path, rErr)
				}
				if truncatedByCap {
					return nil, fmt.Errorf("第 %d 项操作目标文件超过 2 MiB 上限 (%s, %d 字节)（整批未落盘）", i+1, op.Path, totalSize)
				}
				if !utf8.Valid(data) {
					return nil, fmt.Errorf("第 %d 项操作 %s 不是 UTF-8 文本（整批未落盘）", i+1, op.Path)
				}
				currentText = string(data)
			}
			updated, _, fuzzy, err := applyHunksToText(currentText, op.Edits)
			if err != nil {
				return nil, fmt.Errorf("第 %d 项操作 (%s) 失败：%w（整批未落盘）", i+1, op.Path, err)
			}
			virtualContent[target] = updated
			prepared = append(prepared, preparedPatchOp{
				op: op, target: target, newContent: updated,
				beforeExisted: true, beforeContent: currentText,
				hunks: len(op.Edits), fuzzy: fuzzy,
			})
		case "delete":
			if virtualDeleted[target] {
				return nil, fmt.Errorf("第 %d 项操作 (%s) 目标已在同批中被删除（整批未落盘）", i+1, op.Path)
			}
			beforeText, existed := virtualContent[target]
			if !existed {
				st, sErr := os.Stat(target)
				if sErr != nil {
					return nil, fmt.Errorf("第 %d 项操作待删除文件不存在 (%s): %w（整批未落盘）", i+1, op.Path, sErr)
				}
				if st.IsDir() {
					return nil, fmt.Errorf("第 %d 项操作不能删除目录 (%s)（整批未落盘）", i+1, op.Path)
				}
				data, totalSize, truncatedByCap, rErr := readFileCapped(target, maxPatchReadBytes)
				if rErr != nil {
					return nil, fmt.Errorf("第 %d 项操作无法读取待删除文件 %s: %w（整批未落盘）", i+1, op.Path, rErr)
				}
				if truncatedByCap {
					return nil, fmt.Errorf("第 %d 项操作待删除文件超过 2 MiB 上限 (%s, %d 字节)（整批未落盘）", i+1, op.Path, totalSize)
				}
				beforeText = string(data)
				existed = true
			}
			delete(virtualContent, target)
			virtualDeleted[target] = true
			prepared = append(prepared, preparedPatchOp{
				op: op, target: target,
				beforeExisted: existed, beforeContent: beforeText,
			})
		default:
			return nil, fmt.Errorf("第 %d 项操作 action 无效：%q（支持 create/update/delete）", i+1, op.Action)
		}
	}

	// 阶段 2：按顺序落盘并记录撤销日志；文件变更事件先缓冲，整批成功后再统一上报，
	// 避免中途失败回滚后任务结果仍残留已撤回的文件。
	results := make([]map[string]any, 0, len(prepared))
	applied := make([]preparedPatchOp, 0, len(prepared))
	pending := make([]task.Update, 0, len(prepared))
	stageEmit := func(update task.Update) { pending = append(pending, update) }
	totalAdded, totalRemoved := 0, 0
	for _, p := range prepared {
		if p.op.Action == "delete" {
			change, err := r.deleteWithJournalFallback(ctx, input, p.op.Path, p.target, stageEmit)
			if err != nil {
				r.rollbackPatch(input, applied)
				return nil, fmt.Errorf("删除文件 %s 失败: %w", p.op.Path, err)
			}
			removed := workspace.DescribeDiff(change).Removed
			totalRemoved += removed
			results = append(results, map[string]any{
				"path":    change.Path,
				"action":  "deleted",
				"added":   0,
				"removed": removed,
			})
			applied = append(applied, p)
			continue
		}
		change, stepFile, err := r.writeWithJournalFallback(ctx, input, p.op.Path, p.target, p.newContent, baselines, baseMu, stageEmit)
		if err != nil {
			r.rollbackPatch(input, applied)
			return nil, fmt.Errorf("写入文件 %s 失败: %w", p.op.Path, err)
		}
		added, removed := 0, 0
		if stepFile != nil && stepFile.Added != nil && stepFile.Removed != nil {
			added, removed = *stepFile.Added, *stepFile.Removed
		} else {
			diff := workspace.DescribeDiff(change)
			added, removed = diff.Added, diff.Removed
		}
		totalAdded += added
		totalRemoved += removed
		item := map[string]any{
			"path":    change.Path,
			"action":  change.Kind,
			"added":   added,
			"removed": removed,
		}
		if p.fuzzy {
			item["fuzzyMatched"] = true
		}
		results = append(results, item)
		// 按本步是否实际改写磁盘判断是否纳入回滚，避免非项目文件回写到任务基线时因累计 Kind=="unchanged" 漏回滚。
		if stepFile != nil {
			applied = append(applied, p)
		}
	}
	for _, update := range pending {
		emit(update)
	}

	diagnosePatch(ctx, input.Project, results)
	return map[string]any{
		"applied":      len(results),
		"totalAdded":   totalAdded,
		"totalRemoved": totalRemoved,
		"files":        results,
	}, nil
}

// rollbackPatch 在本批后续操作失败时逆序恢复已落盘文件到本批执行前状态：
// 项目内文件通过撤销日志回退条目并恢复属主链，项目外或未绑定项目的文件直接本地恢复；
// 同任务更早轮次的改动保持不变。
func (r *Runner) rollbackPatch(input task.RunInput, applied []preparedPatchOp) {
	for i := len(applied) - 1; i >= 0; i-- {
		item := applied[i]
		if input.Project != nil && input.Project.DirectoryKey != "" && isInsideDir(input.Project.Path, item.target) {
			rel, err := filepath.Rel(input.Project.Path, item.target)
			if err != nil || rel == "." {
				continue
			}
			_ = r.files.Revert(context.Background(), input.ID, input.Project.Path, input.Project.DirectoryKey, rel, item.beforeExisted, item.beforeContent)
			continue
		}
		if item.beforeExisted {
			_, _ = writeLocalFile(item.target, item.op.Path, item.beforeContent)
		} else {
			_ = os.Remove(item.target)
		}
	}
}
