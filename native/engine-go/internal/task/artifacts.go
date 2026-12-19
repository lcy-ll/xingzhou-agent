// artifacts.go 汇总会话任务产生的可预览产物（网页、文档、表格、图片等），按路径保留最新版本。
package task

import (
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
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

// artifactScanEntryLimit 限制单次命令产物扫描的目录项数量，避免在大型仓库中长时间遍历。
const artifactScanEntryLimit = 30000

// artifactScanMaxDepth 限制扫描深度，跳过过深的依赖或构建目录。
const artifactScanMaxDepth = 12

// artifactScanSlack 容忍文件系统时间戳与任务起止时间的少量偏差。
const artifactScanSlack = 2 * time.Second

// artifactSkipDirs 跳过常见的依赖、缓存与虚拟环境目录，避免把噪声文件当成交付产物。
var artifactSkipDirs = map[string]bool{
	"node_modules": true, "vendor": true, "__pycache__": true,
	".venv": true, "venv": true, "coverage": true, "target": true,
}

// artifactSkipFiles 跳过常见工程配置文件，它们在任务期间变动通常不代表用户产物。
var artifactSkipFiles = map[string]bool{
	"package.json": true, "package-lock.json": true, "tsconfig.json": true, "jsconfig.json": true,
}

// artifactScanWindow 表示一条任务的时间窗，用于把命令生成的文件归属到对应任务。
type artifactScanWindow struct {
	taskID    string
	projectID string
	start     time.Time
	end       time.Time
}

// contains 判断文件修改时间是否落在该任务时间窗（含少量时间戳容差）内。
func (w artifactScanWindow) contains(at time.Time) bool {
	return !at.Before(w.start.Add(-artifactScanSlack)) && !at.After(w.end.Add(artifactScanSlack))
}

// runFinishedAt 计算任务结束时间；尚未结束的任务不参与命令产物归属。
func runFinishedAt(run *runState) (time.Time, bool) {
	if run.record.Status == "running" || run.record.Status == "queued" {
		return time.Time{}, false
	}
	if run.assistant != nil && run.assistant.DurationMS != nil {
		return run.record.CreatedAt.Add(time.Duration(*run.assistant.DurationMS) * time.Millisecond), true
	}
	if n := len(run.events); n > 0 {
		return run.events[n-1].At, true
	}
	return time.Time{}, false
}

// Artifacts 返回指定会话全部任务产生的产物列表：同时汇总文件编辑工具直接记录的文件，
// 以及任务执行期间由命令行脚本生成或修改的网页/文档/表格/图片等产物；同一路径保留最新版本，按时间倒序。
func (s *Service) Artifacts(chatID string) ([]Artifact, error) {
	s.mu.Lock()
	if s.chats[chatID] == nil {
		s.mu.Unlock()
		return nil, fail("not_found", "未找到指定聊天。")
	}
	projectPaths := make(map[string]string, len(s.projects))
	for _, project := range s.projects {
		projectPaths[project.ID] = project.Path
	}
	byKey := make(map[string]Artifact)
	excluded := make(map[string]bool)
	scanRoots := make(map[string][]artifactScanWindow)
	for _, run := range s.runs {
		if run.record.ChatID != chatID {
			continue
		}
		projectID := ""
		if run.record.ProjectID != nil {
			projectID = *run.record.ProjectID
		}
		root := projectPaths[projectID]
		for _, file := range run.result.Files {
			abs := file.AbsolutePath
			if abs == "" && root != "" {
				abs = filepath.Join(root, filepath.FromSlash(file.Path))
			}
			if abs != "" {
				excluded[filepath.Clean(abs)] = true
			}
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
		if root != "" {
			if end, ok := runFinishedAt(run); ok {
				scanRoots[root] = append(scanRoots[root], artifactScanWindow{
					taskID: run.record.ID, projectID: projectID, start: run.record.CreatedAt, end: end,
				})
			}
		}
	}
	s.mu.Unlock()

	for root, windows := range scanRoots {
		for key, item := range scanCommandArtifacts(chatID, root, windows, excluded) {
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

// scanCommandArtifacts 遍历项目目录，找出修改时间落在某条任务时间窗内的可预览产物。
// 编辑工具已记录或已撤销的路径由 excluded 排除，避免重复列出或被撤销文件重新出现。
func scanCommandArtifacts(chatID, root string, windows []artifactScanWindow, excluded map[string]bool) map[string]Artifact {
	found := make(map[string]Artifact)
	if len(windows) == 0 {
		return found
	}
	visited := 0
	_ = filepath.WalkDir(root, func(current string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		visited++
		if visited > artifactScanEntryLimit {
			return fs.SkipAll
		}
		rel, relErr := filepath.Rel(root, current)
		if relErr != nil || rel == "." {
			return nil
		}
		if entry.IsDir() {
			name := entry.Name()
			if strings.HasPrefix(name, ".") || artifactSkipDirs[strings.ToLower(name)] {
				return filepath.SkipDir
			}
			if strings.Count(filepath.ToSlash(rel), "/") >= artifactScanMaxDepth {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		abs := filepath.Clean(current)
		if excluded[abs] || artifactSkipFiles[strings.ToLower(entry.Name())] {
			return nil
		}
		kind := artifactKind(current)
		if kind == "" {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		modified := info.ModTime()
		var matched *artifactScanWindow
		for i := range windows {
			if windows[i].contains(modified) && (matched == nil || windows[i].start.After(matched.start)) {
				matched = &windows[i]
			}
		}
		if matched == nil {
			return nil
		}
		relPath := filepath.ToSlash(rel)
		found[abs] = Artifact{
			TaskID: matched.taskID, ChatID: chatID, ProjectID: matched.projectID,
			Path: relPath, AbsolutePath: abs, Title: filepath.Base(relPath),
			Kind: kind, Change: "modified", CreatedAt: modified,
		}
		return nil
	})
	return found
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
