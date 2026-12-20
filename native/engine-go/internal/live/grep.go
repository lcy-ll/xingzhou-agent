// grep.go 实现 grep_search 的并发批量文件扫描、二进制跳过与上下文行合并输出。
package live

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"io/fs"
	"os"
	"regexp"
	"strings"
	"sync"
)

const grepParallelism = 6

type grepHits struct {
	lines []string
	count int
}
type grepFile struct{ path, display string }

// 小批并行读，按遍历顺序合并，保证命中顺序和截断位置可复现。
func scanBatch(ctx context.Context, batch []grepFile, re *regexp.Regexp, lines int, total *grepHits) error {
	return scanBatchInRoot(ctx, nil, batch, re, lines, total)
}

// scanBatchInRoot 在可选 os.Root 边界内并行扫描一批文件，消除遍历与读取之间的 TOCTOU 窗口。
func scanBatchInRoot(ctx context.Context, root *os.Root, batch []grepFile, re *regexp.Regexp, lines int, total *grepHits) error {
	results := make([]grepHits, len(batch))
	var wg sync.WaitGroup
	for i, f := range batch {
		wg.Go(func() {
			if ctx.Err() == nil {
				results[i] = scanLimitedInRoot(root, f.path, f.display, re, lines, maxGrepMatches)
			}
		})
	}
	wg.Wait()
	for i, part := range results {
		if total.count+part.count > maxGrepMatches {
			part = scanLimitedInRoot(root, batch[i].path, batch[i].display, re, lines, maxGrepMatches-total.count)
		}
		total.count += part.count
		total.lines = append(total.lines, part.lines...)
		if total.count >= maxGrepMatches {
			return fs.SkipAll
		}
	}
	return ctx.Err()
}

// scanMatches 以全局默认上限扫描单个文件中的正则命中行。
func scanMatches(path, name string, re *regexp.Regexp, lines int) grepHits {
	return scanLimitedInRoot(nil, path, name, re, lines, maxGrepMatches)
}

// scanLimited 跳过超大文件与二进制文件，按指定上限收集正则命中行及其可选前后上下文。
func scanLimited(filePath, displayPath string, re *regexp.Regexp, contextLines, limit int) grepHits {
	return scanLimitedInRoot(nil, filePath, displayPath, re, contextLines, limit)
}

// scanLimitedInRoot 在可选 os.Root 约束下读取并扫描单个普通文本文件，跳过符号链接越界、超大文件与二进制文件。
func scanLimitedInRoot(root *os.Root, filePath, displayPath string, re *regexp.Regexp, contextLines, limit int) grepHits {
	var hits grepHits
	clipLine := func(s string) string {
		trimmed := strings.TrimRight(s, "\r\n")
		runes := []rune(trimmed)
		if len(runes) > 220 {
			return string(runes[:220]) + "…"
		}
		return trimmed
	}

	const maxScanBytes = 2 * 1024 * 1024
	var f *os.File
	var err error
	if root != nil {
		f, err = root.Open(displayPath)
	} else {
		f, err = os.Open(filePath)
	}
	if err != nil {
		return hits
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > maxScanBytes {
		return hits
	}
	data, err := io.ReadAll(io.LimitReader(f, maxScanBytes+1))
	if err != nil || len(data) > maxScanBytes || bytes.IndexByte(data[:min(len(data), 4096)], 0) >= 0 {
		return hits // 跳过二进制或超限文件
	}
	lines := strings.Split(string(data), "\n")
	var hitIdx []int
	for i, line := range lines {
		if re.MatchString(line) {
			hitIdx = append(hitIdx, i)
			if len(hitIdx) >= limit {
				break
			}
		}
	}
	if len(hitIdx) == 0 {
		return hits
	}
	if contextLines == 0 {
		for _, idx := range hitIdx {
			hits.lines = append(hits.lines, fmt.Sprintf("%s:%d: %s", displayPath, idx+1, clipLine(strings.TrimSpace(lines[idx]))))
			hits.count++
			if hits.count >= limit {

				return hits
			}
		}
		return hits
	}
	// 带前后上下文行时合并重叠区段，命中行用 ':'，上下文行用 '-'，与 rg 输出风格一致。
	hitSet := make(map[int]bool, len(hitIdx))
	for _, idx := range hitIdx {
		hitSet[idx] = true
	}
	emitted := make(map[int]bool)
	for _, idx := range hitIdx {
		start := max(0, idx-contextLines)
		end := min(len(lines)-1, idx+contextLines)
		for j := start; j <= end; j++ {
			if emitted[j] {
				continue
			}
			emitted[j] = true
			sep := "-"
			if hitSet[j] {
				sep = ":"
			}
			hits.lines = append(hits.lines, fmt.Sprintf("%s:%d%s %s", displayPath, j+1, sep, clipLine(lines[j])))
		}
		hits.count++
		if hits.count >= limit {

			return hits
		}
	}
	return hits
}
