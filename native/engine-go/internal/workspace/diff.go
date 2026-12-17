// 文件差异生成：计算文件变更前后的统一 diff 预览（超过 16 KiB 自动裁剪）并统计完整增删行数。
package workspace

import (
	"fmt"
	"strings"

	"github.com/pmezard/go-difflib/difflib"
)

// Diff 保存统一格式差异预览文本及未裁剪的增删行数统计。
type Diff struct {
	Text    string `json:"diff"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}

// DescribeDiff 基于前后文本生成带 3 行上下文的 unified diff，预览超出 16 KiB 时裁剪但统计保持精确。
func DescribeDiff(change Change) Diff {
	before, after := splitDiffLines(change.Before), splitDiffLines(change.After)
	groups := difflib.NewMatcher(before, after).GetGroupedOpCodes(3)
	result := Diff{}
	if len(groups) == 0 {
		return result
	}
	var preview strings.Builder
	beforePath := "a/" + change.Path
	if change.Kind == "created" {
		beforePath = "/dev/null"
	}
	fmt.Fprintf(&preview, "--- %s\n+++ b/%s\n", beforePath, change.Path)
	clipped := false
	write := func(line string) {
		if clipped {
			return
		}
		if preview.Len()+len(line) > 16*1024 {
			preview.WriteString("… 差异预览已裁剪\n")
			clipped = true
			return
		}
		preview.WriteString(line)
	}
	writeLines := func(prefix string, lines []string) {
		for _, line := range lines {
			if clipped {
				break
			}
			write(prefix + line)
			if !strings.HasSuffix(line, "\n") {
				write("\n\\ 文件末尾无换行\n")
			}
		}
	}
	// 预览可以裁剪，增删统计仍使用完整的差异。
	for _, group := range groups {
		first, last := group[0], group[len(group)-1]
		write(fmt.Sprintf("@@ -%s +%s @@\n", diffRange(first.I1, last.I2), diffRange(first.J1, last.J2)))
		for _, step := range group {
			oldLines, newLines := before[step.I1:step.I2], after[step.J1:step.J2]
			if step.Tag == 'e' {
				writeLines(" ", oldLines)
				continue
			}
			result.Removed += len(oldLines)
			result.Added += len(newLines)
			writeLines("-", oldLines)
			writeLines("+", newLines)
		}
	}
	result.Text = preview.String()
	return result
}

// splitDiffLines 按换行符切分文本并保留行尾换行，供 difflib 逐行比对。
func splitDiffLines(text string) []string {
	if text == "" {
		return nil
	}
	lines := strings.SplitAfter(text, "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// diffRange 将 0-based 行号区间格式化为 unified diff 区块头所需的 "起始行,行数"。
func diffRange(start, end int) string {
	if start == end {
		return fmt.Sprintf("%d,0", start)
	}
	return fmt.Sprintf("%d,%d", start+1, end-start)
}
