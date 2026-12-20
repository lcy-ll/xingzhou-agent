// local_files.go 提供本地路径解析、目录列表、文本读取与文件落盘等基础文件操作。
package live

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// projectRelativePath 在不对目标执行 EvalSymlinks 的前提下，按词法判断 target 是否落在项目根目录内，
// 并返回用于 os.OpenRoot 的基准目录及项目内规范相对路径，避免检查与打开之间的 TOCTOU 窗口。
func projectRelativePath(project *task.Project, target string) (string, string, bool) {
	if project == nil || strings.TrimSpace(project.Path) == "" {
		return "", "", false
	}
	cleanTarget := filepath.Clean(target)
	cleanBase := filepath.Clean(project.Path)
	if rel, err := filepath.Rel(cleanBase, cleanTarget); err == nil && filepath.IsLocal(rel) {
		return cleanBase, rel, true
	}
	realBase := resolveRealPath(cleanBase)
	if realBase != cleanBase {
		if rel, err := filepath.Rel(realBase, cleanTarget); err == nil && filepath.IsLocal(rel) {
			return realBase, rel, true
		}
	}
	return "", "", false
}

// openFileForRead 在目标位于项目目录内时通过 os.Root 原子打开，防符号链接越界与 TOCTOU 竞争；
// 项目外已审批路径则直接打开。
func openFileForRead(project *task.Project, target string) (*os.File, func(), error) {
	if base, rel, inside := projectRelativePath(project, target); inside {
		root, err := os.OpenRoot(base)
		if err != nil {
			return nil, nil, err
		}
		f, err := root.Open(rel)
		if err != nil {
			_ = root.Close()
			return nil, nil, err
		}
		return f, func() {
			_ = f.Close()
			_ = root.Close()
		}, nil
	}
	f, err := os.Open(target)
	if err != nil {
		return nil, nil, err
	}
	return f, func() { _ = f.Close() }, nil
}

// readFileCapped 打开普通文件并在不超过 maxBytes+1 的前提下读取内容，避免超大文件导致 OOM。
func readFileCapped(target string, maxBytes int64) ([]byte, int64, bool, error) {
	return readFileCappedInProject(nil, target, maxBytes)
}

// readFileCappedInProject 在项目边界内通过 os.Root 原子打开并限额读取普通文件。
func readFileCappedInProject(project *task.Project, target string, maxBytes int64) ([]byte, int64, bool, error) {
	f, closeFn, err := openFileForRead(project, target)
	if err != nil {
		return nil, 0, false, err
	}
	defer closeFn()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, false, err
	}
	if !info.Mode().IsRegular() {
		return nil, info.Size(), false, errors.New("目标不是普通文件（拒绝读取目录、FIFO 或设备文件）")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, info.Size(), false, err
	}
	truncated := int64(len(data)) > maxBytes
	if truncated {
		data = data[:maxBytes]
	}
	return data, info.Size(), truncated, nil
}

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
	return listProjectDir(nil, target)
}

// listProjectDir 在项目目录内通过 os.Root 原子打开并列出目录项（上限 500 条），防符号链接越界与 TOCTOU。
func listProjectDir(project *task.Project, target string) ([]workspace.DirEntry, error) {
	var entries []os.DirEntry
	var err error
	if base, rel, inside := projectRelativePath(project, target); inside {
		root, openErr := os.OpenRoot(base)
		if openErr != nil {
			return nil, fmt.Errorf("无法列出目录 %s: %w", target, openErr)
		}
		defer root.Close()
		f, openErr := root.Open(rel)
		if openErr != nil {
			return nil, fmt.Errorf("无法列出目录 %s: %w", target, openErr)
		}
		defer f.Close()
		entries, err = f.ReadDir(-1)
	} else {
		entries, err = os.ReadDir(target)
	}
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
	return readLocalFileInProject(nil, target)
}

// readLocalFileInProject 在项目边界内通过 os.Root 原子读取 UTF-8 文本文件，超限时仅返回前 256 KiB 并标记截断。
func readLocalFileInProject(project *task.Project, target string) (string, bool, error) {
	data, totalSize, truncated, err := readFileCappedInProject(project, target, directReadMaxBytes)
	if err != nil {
		return "", false, fmt.Errorf("无法读取文件 %s: %w", target, err)
	}
	if !utf8.Valid(data) {
		if truncated {
			// 在上限边界处可能刚好截断了多字节 UTF-8 字符，尝试裁剪尾部最多 3 字节再校验。
			trimmed := data
			for range 3 {
				if len(trimmed) == 0 || utf8.Valid(trimmed) {
					break
				}
				trimmed = trimmed[:len(trimmed)-1]
			}
			if !utf8.Valid(trimmed) {
				return "", false, errors.New("目标不是 UTF-8 文本文件（如需处理二进制文件请使用 run_command）")
			}
		} else {
			return "", false, errors.New("目标不是 UTF-8 文本文件（如需处理二进制文件请使用 run_command）")
		}
	}
	if truncated {
		clipped := strings.ToValidUTF8(string(data[:min(len(data), 256*1024)]), "")
		return fmt.Sprintf("%s\n…[文件共 %d 字节，已返回前 256 KiB，可用 run_command 按需查看其余部分]", clipped, totalSize), true, nil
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
