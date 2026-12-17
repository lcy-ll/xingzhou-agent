// local_files.go 提供本地路径解析、目录列表、文本读取与文件落盘等基础文件操作。
package live

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// resolveLocalPath 将相对路径、~ 路径或绝对路径统一解析为干净的本地绝对路径。
func resolveLocalPath(project *task.Project, raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		p = "."
	}
	if p == "~" || strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", errors.New("无法获取用户主目录")
		}
		if p == "~" {
			return home, nil
		}
		return filepath.Clean(filepath.Join(home, p[2:])), nil
	}
	if filepath.IsAbs(p) {
		return filepath.Clean(p), nil
	}
	if project == nil || project.Path == "" {
		return "", errors.New("无法解析相对路径")
	}
	return filepath.Clean(filepath.Join(project.Path, p)), nil
}

// listLocalDir 读取目录项（上限 500 条），按“目录优先、名称不区分大小写”排序返回。
func listLocalDir(target string) ([]workspace.DirEntry, error) {
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil, fmt.Errorf("无法列出目录 %s: %w", target, err)
	}
	limit := min(len(entries), 500)
	result := make([]workspace.DirEntry, 0, limit)
	for _, entry := range entries[:limit] {
		kind := "file"
		if entry.IsDir() {
			kind = "directory"
		}
		result = append(result, workspace.DirEntry{Name: entry.Name(), Kind: kind})
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Kind != result[j].Kind {
			return result[i].Kind == "directory"
		}
		return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name)
	})
	return result, nil
}

// readLocalFile 读取 UTF-8 文本文件，超限时仅返回前 256 KiB 并标记截断。
func readLocalFile(target string) (string, bool, error) {
	data, err := os.ReadFile(target)
	if err != nil {
		return "", false, fmt.Errorf("无法读取文件 %s: %w", target, err)
	}
	if !utf8.Valid(data) {
		return "", false, errors.New("目标不是 UTF-8 文本文件（如需处理二进制文件请使用 run_command）")
	}
	if len(data) > directReadMaxBytes {
		clipped := strings.ToValidUTF8(string(data[:256*1024]), "")
		return fmt.Sprintf("%s\n…[文件共 %d 字节，已返回前 256 KiB，可用 run_command 按需查看其余部分]", clipped, len(data)), true, nil
	}
	return string(data), false, nil
}

// writeLocalFile 自动创建父目录并写入文件，同时返回 created/modified/unchanged 变更信息。
func writeLocalFile(target, displayPath, text string) (workspace.Change, error) {
	var before string
	kind := "modified"
	existing, err := os.ReadFile(target)
	if errors.Is(err, os.ErrNotExist) {
		kind = "created"
	} else if err == nil {
		before = string(existing)
		if before == text {
			return workspace.Change{Path: displayPath, Kind: "unchanged", Before: before, After: text}, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return workspace.Change{}, fmt.Errorf("创建父目录失败: %w", err)
	}
	if err := os.WriteFile(target, []byte(text), 0644); err != nil {
		return workspace.Change{}, fmt.Errorf("写入文件失败: %w", err)
	}
	return workspace.Change{Path: displayPath, Kind: kind, Before: before, After: text}, nil
}
