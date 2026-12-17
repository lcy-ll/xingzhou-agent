// storage.go 统计用户档案目录的磁盘占用，并安全清理过期的日志、缓存与空工作区目录。
package settings

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// StorageInfo 汇总运行环境版本与档案目录下各类数据的磁盘占用和清理字节数。
type StorageInfo struct {
	OS         string `json:"os"`
	Arch       string `json:"arch"`
	Go         string `json:"go"`
	Bytes      int64  `json:"bytes"`
	Workspaces int64  `json:"workspaces"`
	Logs       int64  `json:"logs"`
	Cache      int64  `json:"cache"`
	Expired    int64  `json:"expired"`
	Removed    int64  `json:"removed"`
}

// ProfileDir 返回当前引擎档案的本地根目录路径。
func (s *Store) ProfileDir() string { return s.db.ProfileDir() }

// 诊断包只导出汇总数字和平台，工作区有内容时绝不递归删除。
func (s *Store) Storage(ctx context.Context, clean bool) (StorageInfo, error) {
	info := StorageInfo{OS: runtime.GOOS, Arch: runtime.GOARCH, Go: runtime.Version()}
	root := s.ProfileDir()
	cutoff := time.Now().AddDate(0, 0, -30)
	var empty []string
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		bucket, _, _ := strings.Cut(rel, string(filepath.Separator))
		if entry.IsDir() && path != root && bucket != "workspaces" && bucket != "command-logs" && bucket != "cache" {
			return fs.SkipDir
		}
		stat, err := entry.Info()
		if err != nil {
			return err
		}
		old := stat.ModTime().Before(cutoff)
		if entry.IsDir() {
			if clean && old && bucket == "workspaces" && strings.HasPrefix(entry.Name(), "chat_") && strings.Count(rel, string(filepath.Separator)) == 2 {
				empty = append(empty, path)
			}
			return nil
		}
		size := stat.Size()
		if old && (bucket == "cache" || bucket == "command-logs" && filepath.Ext(path) == ".log") {
			if clean {
				if err := os.Remove(path); err != nil {
					return err
				}
				info.Removed += size
				return nil
			}
			info.Expired += size
		}
		info.Bytes += size
		switch bucket {
		case "workspaces":
			info.Workspaces += size
		case "command-logs":
			info.Logs += size
		case "cache":
			info.Cache += size
		}
		return nil
	})
	for _, dir := range empty {
		_ = os.Remove(dir)
	}
	return info, err
}
