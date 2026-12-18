// artifacts.go 汇总会话任务产生的可预览产物（网页、文档、表格、图片等），按路径保留最新版本。
package task

import (
	"path/filepath"
	"sort"
	"strings"
)

// artifactKinds 映射可视为「产物」的常见扩展名与展示类别；普通源码文件不进入产物列表。
var artifactKinds = map[string]string{
	".html": "web", ".htm": "web",
	".md": "doc", ".markdown": "doc", ".txt": "doc", ".doc": "doc", ".docx": "doc", ".pdf": "doc",
	".pptx": "slide", ".ppt": "slide", ".key": "slide",
	".xlsx": "sheet", ".xls": "sheet", ".csv": "sheet",
	".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image", ".svg": "image",
	".json": "data", ".yaml": "data", ".yml": "data",
	".canvas": "canvas", ".drawio": "canvas",
}

// artifactKind 根据扩展名判断产物类别；非产物返回空字符串。
func artifactKind(path string) string {
	return artifactKinds[strings.ToLower(filepath.Ext(strings.TrimSpace(path)))]
}

// Artifacts 返回指定会话全部任务产生的产物列表：同一路径保留最新任务版本，按时间倒序。
func (s *Service) Artifacts(chatID string) ([]Artifact, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.chats[chatID] == nil {
		return nil, fail("not_found", "未找到指定聊天。")
	}
	byKey := make(map[string]Artifact)
	for _, run := range s.runs {
		if run.record.ChatID != chatID {
			continue
		}
		projectID := ""
		if run.record.ProjectID != nil {
			projectID = *run.record.ProjectID
		}
		for _, file := range run.result.Files {
			if file.Undone || run.result.Undo == "undone" {
				continue
			}
			kind := artifactKind(file.Path)
			if kind == "" {
				continue
			}
			key := file.AbsolutePath
			if key == "" {
				key = file.Path
			}
			added, removed := 0, 0
			if file.Added != nil {
				added = *file.Added
			}
			if file.Removed != nil {
				removed = *file.Removed
			}
			item := Artifact{
				TaskID: run.record.ID, ChatID: chatID, ProjectID: projectID,
				Path: file.Path, AbsolutePath: file.AbsolutePath, Title: filepath.Base(file.Path),
				Kind: kind, Change: file.Change, Added: added, Removed: removed, CreatedAt: run.record.CreatedAt,
			}
			if prev, ok := byKey[key]; !ok || newerArtifact(item, prev) {
				byKey[key] = item
			}
		}
	}
	list := make([]Artifact, 0, len(byKey))
	for _, item := range byKey {
		list = append(list, item)
	}
	sort.SliceStable(list, func(i, j int) bool {
		if !list[i].CreatedAt.Equal(list[j].CreatedAt) {
			return list[i].CreatedAt.After(list[j].CreatedAt)
		}
		return list[i].Path < list[j].Path
	})
	return list, nil
}

// newerArtifact 比较同一路径的两条产物记录，优先保留任务创建时间更晚的一条。
func newerArtifact(candidate, current Artifact) bool {
	if !candidate.CreatedAt.Equal(current.CreatedAt) {
		return candidate.CreatedAt.After(current.CreatedAt)
	}
	if candidate.TaskID != current.TaskID {
		return candidate.TaskID > current.TaskID
	}
	return candidate.Change == "created" && current.Change != "created"
}
