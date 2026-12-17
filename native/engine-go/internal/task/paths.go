// 项目文件路径索引：无锁遍历项目目录收集普通文件相对路径列表（跳过常见构建与依赖目录，限 4 MiB）。
package task

import (
	"context"
	"io/fs"
	"path/filepath"
)

// ProjectPaths 返回项目内可用于 @ 引用补全的普通文件相对路径清单，单次结果上限约 4 MiB。
func (s *Service) ProjectPaths(ctx context.Context, id string) ([]string, error) {
	s.mu.Lock()
	p := s.project(&id)
	s.mu.Unlock()
	if p == nil {
		return nil, fail("not_found", "项目不存在")
	}
	paths := []string{}
	size := 0
	err := filepath.WalkDir(p.Path, func(path string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "dist", "vendor", ".venv", "target":
				return filepath.SkipDir
			}
		} else if d.Type().IsRegular() {
			rel, _ := filepath.Rel(p.Path, path)
			size += len(rel) + 3
			if size > 4<<20 {
				return fs.SkipAll
			}
			paths = append(paths, rel)
		}
		return nil
	})
	return paths, err
}
