package live

import (
	"fmt"
	"strings"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

func diff(change workspace.Change) string {
	beforePath := "a/" + change.Path
	if change.Kind == "created" {
		beforePath = "/dev/null"
	}
	var builder strings.Builder
	fmt.Fprintf(&builder, "--- %s\n+++ b/%s\n", beforePath, change.Path)
	before := lines(change.Before)
	after := lines(change.After)
	from, to := 0, 0
	for from < len(before) && from < len(after) && before[from] == after[from] {
		from++
	}
	for to < len(before)-from && to < len(after)-from &&
		before[len(before)-1-to] == after[len(after)-1-to] {
		to++
	}
	removed := before[from : len(before)-to]
	added := after[from : len(after)-to]
	fmt.Fprintf(&builder, "@@ -%d,%d +%d,%d @@\n", lineStart(from, len(removed)), len(removed), lineStart(from, len(added)), len(added))
	for _, line := range removed {
		if !addLine(&builder, "-", line) {
			return builder.String()
		}
	}
	for _, line := range added {
		if !addLine(&builder, "+", line) {
			return builder.String()
		}
	}
	return builder.String()
}

func lineStart(before, changes int) int {
	if changes == 0 {
		return before
	}
	return before + 1
}

func lines(text string) []string {
	if text == "" {
		return nil
	}
	return strings.SplitAfter(text, "\n")[:strings.Count(text, "\n")+trailingLine(text)]
}

func trailingLine(text string) int {
	if strings.HasSuffix(text, "\n") {
		return 0
	}
	return 1
}

func addLine(builder *strings.Builder, prefix, line string) bool {
	if builder.Len()+len(line) > 16*1024 {
		builder.WriteString("… 差异预览已裁剪\n")
		return false
	}
	builder.WriteString(prefix)
	builder.WriteString(line)
	if !strings.HasSuffix(line, "\n") {
		builder.WriteString("\n\\ No newline at end of file\n")
	}
	return true
}
