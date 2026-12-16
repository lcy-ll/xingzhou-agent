package live

import (
	"errors"
	"os"
	"path/filepath"

	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

func (r *Runner) openLocalWorkspace(path string) (*task.Project, error) {
	if filepath.IsAbs(path) && filepath.Clean(path) == path {
		if err := os.MkdirAll(path, 0700); err != nil {
			return nil, err
		}
		canonical, key, err := workspace.Resolve(path)
		if err == nil && canonical == path {
			return &task.Project{Path: canonical, DirectoryKey: key}, nil
		}
	}
	relative, err := filepath.Rel(r.profile, path)
	if err != nil || relative == "." || !filepath.IsLocal(relative) {
		return nil, errors.New("缺少有效的聊天工作区路径")
	}
	profile, err := filepath.EvalSymlinks(r.profile)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(profile)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err := root.MkdirAll(relative, 0700); err != nil {
		return nil, err
	}
	path = filepath.Join(profile, relative)
	canonical, key, err := workspace.Resolve(path)
	if err != nil || canonical != path {
		return nil, errors.New("聊天工作区目录已变化")
	}
	return &task.Project{Path: canonical, DirectoryKey: key}, nil
}
