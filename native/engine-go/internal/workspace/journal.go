// 工作区文件写日志与撤销管理：通过预写日志（journal）、临时文件原子替换与文件属主链保障崩溃可恢复与安全回滚。
package workspace

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"strings"
	"sync"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/storage"
)

// Change 描述一次文件写入产生的前后内容与变更类型（created/modified/unchanged）。
type Change struct {
	Path   string
	Kind   string
	Before string
	After  string
}

type entry struct {
	Path         string
	Before       Fingerprint
	BeforeText   string
	Expected     Fingerprint
	After        Fingerprint
	State        string
	Restore      Fingerprint
	PreviousTask string
}

type journal struct {
	ProjectKey string
	Entries    []entry
}

type owner struct {
	TaskID string
	After  Fingerprint
}

// Manager 串行管理工作区文件的事务性写入、属主追踪与撤销回滚，内部通过 mu 互斥保护。
type Manager struct {
	mu sync.Mutex
	db *storage.DB
}

// New 创建绑定到 SQLite 存储的工作区日志管理器。
func New(db *storage.DB) *Manager { return &Manager{db: db} }

// read 从存储中读取指定任务或编辑操作的撤销日志记录。
func (m *Manager) read(id string) (journal, error) {
	raw, err := m.db.Read("journal", id)
	if errors.Is(err, sql.ErrNoRows) {
		return journal{}, nil
	}
	if err != nil {
		return journal{}, err
	}
	var record journal
	if err := json.Unmarshal(raw, &record); err != nil {
		return journal{}, err
	}
	return record, nil
}

// save 将日志记录与附加的属主或前序日志变更在同一事务中持久化。
func (m *Manager) save(id string, record journal, extra ...storage.Entry) error {
	encoded, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return m.db.Save(append(extra, storage.Entry{Kind: "journal", Key: id, Value: encoded})...)
}

func ownerKey(project, path string) string { return project + "/" + path }

// owner 查询指定文件当前记录的最近写入者及其目标指纹。
func (m *Manager) owner(key string) (owner, error) {
	encoded, err := m.db.Read("file_owner", key)
	if errors.Is(err, sql.ErrNoRows) {
		return owner{}, nil
	}
	if err != nil {
		return owner{}, err
	}
	var value owner
	if err := json.Unmarshal(encoded, &value); err != nil {
		return owner{}, err
	}
	return value, nil
}

func ownerEntry(key string, value owner) storage.Entry {
	encoded, _ := json.Marshal(value)
	return storage.Entry{Kind: "file_owner", Key: key, Value: encoded}
}

// UndoState 返回指定任务日志的当前撤销可用状态（available、undone 或 unavailable）。
func (m *Manager) UndoState(id string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	record, err := m.read(id)
	if err != nil || len(record.Entries) == 0 {
		return "unavailable", err
	}
	for _, item := range record.Entries {
		if item.State != "undone" {
			return "available", nil
		}
	}
	return "undone", nil
}

// Write 加锁将文本安全写入项目内指定文件并记录可撤销日志（单任务最多 16 个文件）。
func (m *Manager) Write(ctx context.Context, id, rootPath, key, rel, text string) (Change, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.write(ctx, id, rootPath, key, rel, text, "")
}

// Delete 加锁删除项目内指定文件并记录可撤销日志（撤销时恢复原内容，单任务最多 16 个文件）。
func (m *Manager) Delete(ctx context.Context, id, rootPath, key, rel string) (Change, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.delete(ctx, id, rootPath, key, rel)
}

// delete 在持有 m.mu 下先写入删除前的原件日志，再删除文件并更新文件属主记录。
func (m *Manager) delete(ctx context.Context, id, rootPath, key, rel string) (Change, error) {
	if err := ctx.Err(); err != nil {
		return Change{}, err
	}
	root, err := openProject(rootPath, key)
	if err != nil {
		return Change{}, err
	}
	defer root.Close()
	dir, name, err := parent(root, rel)
	if err != nil {
		return Change{}, err
	}
	defer dir.Close()
	before, original, err := current(dir, name)
	if err != nil {
		return Change{}, err
	}
	if before.Identity == "" {
		return Change{}, errors.New("待删除文件不存在")
	}
	record, err := m.read(id)
	if err != nil {
		return Change{}, err
	}
	if record.ProjectKey != "" && record.ProjectKey != key {
		return Change{}, errors.New("撤销记录所属项目不匹配")
	}
	record.ProjectKey = key
	var item *entry
	for i := range record.Entries {
		if record.Entries[i].Path == rel {
			item = &record.Entries[i]
			break
		}
	}
	if item == nil {
		if len(record.Entries) >= 16 {
			return Change{}, errors.New("单次任务的文件改动数量达到上限")
		}
		prior, err := m.owner(ownerKey(key, rel))
		if err != nil {
			return Change{}, err
		}
		previousTask := ""
		if prior.After == before {
			previousTask = prior.TaskID
		}
		record.Entries = append(record.Entries, entry{Path: rel, Before: before, BeforeText: string(original), PreviousTask: previousTask})
		item = &record.Entries[len(record.Entries)-1]
	} else if item.State != "applied" || before != item.After {
		return Change{}, errors.New("文件已变化，先处理当前任务的撤销记录")
	}
	// 删除后的目标状态是“文件不存在”（零值指纹），撤销时按 Before 内容恢复。
	item.Expected, item.After, item.State = before, Fingerprint{}, "prepared"
	if err := m.save(id, record); err != nil {
		return Change{}, err
	}
	if err := replace(dir, "", name, before); err != nil {
		return Change{}, err
	}
	item.State = "applied"
	if err := m.save(id, record, ownerEntry(ownerKey(key, rel), owner{TaskID: id, After: Fingerprint{}})); err != nil {
		return Change{}, err
	}
	return Change{Path: rel, Kind: "deleted", Before: item.BeforeText, After: ""}, nil
}

// write 在持有 m.mu 下执行预写日志、临时文件落盘、原子替换并更新文件属主记录。
func (m *Manager) write(ctx context.Context, id, rootPath, key, rel, text, revision string) (Change, error) {
	if err := ctx.Err(); err != nil {
		return Change{}, err
	}
	if len(text) > MaxFileBytes || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return Change{}, errors.New("写入内容必须是最多 256 KiB 的 UTF-8 文本")
	}
	root, err := openProject(rootPath, key)
	if err != nil {
		return Change{}, err
	}
	defer root.Close()
	dir, name, err := parent(root, rel)
	if err != nil {
		return Change{}, err
	}
	defer dir.Close()
	before, original, err := current(dir, name)
	if err != nil {
		return Change{}, err
	}
	if revision != "" && (before.Identity == "" || fileRevision(before) != revision) {
		return Change{}, ErrEditorConflict
	}
	if before.Identity != "" && string(original) == text {
		return Change{Path: rel, Kind: "unchanged"}, nil
	}
	record, err := m.read(id)
	if err != nil {
		return Change{}, err
	}
	if record.ProjectKey != "" && record.ProjectKey != key {
		return Change{}, errors.New("撤销记录所属项目不匹配")
	}
	record.ProjectKey = key
	var item *entry
	for i := range record.Entries {
		if record.Entries[i].Path == rel {
			item = &record.Entries[i]
			break
		}
	}
	if item == nil {
		if len(record.Entries) >= 16 {
			return Change{}, errors.New("单次任务的文件改动数量达到上限")
		}
		prior, err := m.owner(ownerKey(key, rel))
		if err != nil {
			return Change{}, err
		}
		previousTask := ""
		if prior.After == before {
			previousTask = prior.TaskID
		}
		record.Entries = append(record.Entries, entry{Path: rel, Before: before, BeforeText: string(original), PreviousTask: previousTask})
		item = &record.Entries[len(record.Entries)-1]
	} else if item.State != "applied" || before != item.After {
		return Change{}, errors.New("文件已变化，先处理当前任务的撤销记录")
	}
	mode := fs.FileMode(0644)
	if before.Identity != "" {
		mode = before.Mode
	}
	temp, after, err := stage(dir, text, mode)
	if err != nil {
		return Change{}, err
	}
	defer dir.Remove(temp)
	item.Expected, item.After, item.State = before, after, "prepared"
	// 先落盘原件及预期身份，再替换项目文件。崩溃后可按身份分辨写入是否生效。
	if err := m.save(id, record); err != nil {
		return Change{}, err
	}
	if err := replace(dir, temp, name, before); err != nil {
		return Change{}, err
	}
	item.State = "applied"
	if err := m.save(id, record, ownerEntry(ownerKey(key, rel), owner{TaskID: id, After: after})); err != nil {
		return Change{}, err
	}
	kind := "modified"
	if item.Before.Identity == "" {
		kind = "created"
	}
	return Change{Path: rel, Kind: kind, Before: item.BeforeText, After: text}, nil
}

// Revert 加锁撤销当前任务在单次批次操作中对单个文件的一次已落盘修改：
// 将磁盘文件恢复到修改前内容，并把对应日志条目回退为批次前状态（或清理无净改动的条目），
// 同时维护前序任务的撤销链与文件属主记录。
func (m *Manager) Revert(ctx context.Context, id, rootPath, key, rel string, beforeExisted bool, beforeText string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	record, err := m.read(id)
	if err != nil {
		return err
	}
	if record.ProjectKey != "" && record.ProjectKey != key {
		return errors.New("撤销记录所属项目不匹配")
	}
	root, err := openProject(rootPath, key)
	if err != nil {
		return err
	}
	defer root.Close()
	dir, name, err := parent(root, rel)
	if err != nil {
		return err
	}
	defer dir.Close()
	actual, _, err := current(dir, name)
	if err != nil {
		return err
	}
	index := -1
	for i := range record.Entries {
		if record.Entries[i].Path == rel {
			index = i
			break
		}
	}
	if index < 0 {
		mode := fs.FileMode(0644)
		if actual.Identity != "" {
			mode = actual.Mode
		}
		return restoreFile(dir, name, beforeExisted, beforeText, actual, mode)
	}
	item := &record.Entries[index]
	if item.State != "applied" || actual != item.After {
		return errors.New("文件在操作期间发生变化")
	}
	mode := fs.FileMode(0644)
	if actual.Identity != "" {
		mode = actual.Mode
	} else if item.Before.Identity != "" {
		mode = item.Before.Mode
	}
	if err := restoreFile(dir, name, beforeExisted, beforeText, actual, mode); err != nil {
		return err
	}
	restored, _, err := current(dir, name)
	if err != nil {
		return err
	}
	// 回退后与本任务首次修改前完全一致时，删除该日志条目并把属主与前序撤销链交还。
	netNone := beforeExisted == (item.Before.Identity != "") && beforeText == item.BeforeText
	if netNone {
		previousTask := item.PreviousTask
		before := item.Before
		record.Entries = append(record.Entries[:index], record.Entries[index+1:]...)
		var extra []storage.Entry
		previous := owner{}
		if previousTask != "" {
			predecessor, err := m.read(previousTask)
			if err != nil {
				return err
			}
			if predecessor.ProjectKey == record.ProjectKey {
				for i := range predecessor.Entries {
					prior := &predecessor.Entries[i]
					if prior.Path == rel && prior.State == "applied" && prior.After == before {
						prior.After = restored
						previous = owner{TaskID: previousTask, After: restored}
						encoded, err := json.Marshal(predecessor)
						if err != nil {
							return err
						}
						extra = append(extra, storage.Entry{Kind: "journal", Key: previousTask, Value: encoded})
						break
					}
				}
			}
		}
		extra = append(extra, ownerEntry(ownerKey(key, rel), previous))
		return m.save(id, record, extra...)
	}
	item.After = restored
	item.Expected = Fingerprint{}
	item.Restore = Fingerprint{}
	item.State = "applied"
	return m.save(id, record, ownerEntry(ownerKey(key, rel), owner{TaskID: id, After: restored}))
}

// restoreFile 将目标文件恢复到指定修改前状态：存在则写回内容，不存在则删除，并在替换前校验当前指纹。
func restoreFile(dir *os.Root, name string, beforeExisted bool, beforeText string, actual Fingerprint, mode fs.FileMode) error {
	if !beforeExisted {
		if actual.Identity == "" {
			return nil
		}
		return replace(dir, "", name, actual)
	}
	temp, _, err := stage(dir, beforeText, mode)
	if err != nil {
		return err
	}
	defer dir.Remove(temp)
	return replace(dir, temp, name, actual)
}

// Undo 加锁撤销指定任务日志下的全部文件修改。
func (m *Manager) Undo(id, rootPath, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.undo(id, rootPath, key)
}

// undo 在持有 m.mu 下执行整任务撤销。
func (m *Manager) undo(id, rootPath, key string) error {
	return m.undoPath(id, rootPath, key, "")
}

// UndoFile 加锁仅撤销指定任务日志中的单个文件路径修改。
func (m *Manager) UndoFile(id, rootPath, key, path string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.undoPath(id, rootPath, key, path)
}

// undoPath 先全局核验目标文件指纹无外部冲突，再逆序逐个回滚文件并保存日志状态。
func (m *Manager) undoPath(id, rootPath, key, path string) error {
	record, err := m.read(id)
	if err != nil {
		return err
	}
	if record.ProjectKey != key || len(record.Entries) == 0 {
		return errors.New("没有属于此项目的撤销记录")
	}
	root, err := openProject(rootPath, key)
	if err != nil {
		return err
	}
	defer root.Close()
	// 先核对所有目标，避免遇到明显冲突时已经恢复其他文件。
	matched := false
	for i := range record.Entries {
		if path != "" && record.Entries[i].Path != path {
			continue
		}
		matched = true
		if err := checkUndo(root, &record.Entries[i]); err != nil {
			return err
		}
	}
	if !matched {
		return errors.New("缺少文件撤销记录")
	}
	for i := len(record.Entries) - 1; i >= 0; i-- {
		item := &record.Entries[i]
		if item.State == "undone" || (path != "" && item.Path != path) {
			continue
		}
		if err := m.undoOne(root, id, record, item); err != nil {
			return err
		}
	}
	return m.save(id, record)
}

// checkUndo 比对磁盘文件当前指纹与日志预期，兼容崩溃中断的 prepared/undoing 中间态。
func checkUndo(root *os.Root, item *entry) error {
	if item.State == "undone" {
		return nil
	}
	dir, name, err := parent(root, item.Path)
	if err != nil {
		return err
	}
	defer dir.Close()
	actual, _, err := current(dir, name)
	if err != nil {
		return err
	}
	if (item.State == "undoing" || item.State == "restored") && actual == item.Restore {
		item.State = "restored"
		return nil
	}
	if item.State == "prepared" && actual == item.Expected && item.Expected == item.Before {
		item.State = "undone"
		return nil
	}
	if item.State == "prepared" && actual == item.Expected {
		item.After = item.Expected
	}
	if actual != item.After {
		return errors.New("文件内容或身份已改变，撤销存在冲突")
	}
	return nil
}

// undoOne 将单个文件恢复到变更前的内容（或删除新建文件），并持久化中间 undoing 状态。
func (m *Manager) undoOne(root *os.Root, id string, record journal, item *entry) error {
	if item.State == "restored" {
		return m.finishUndo(id, record, item)
	}
	dir, name, err := parent(root, item.Path)
	if err != nil {
		return err
	}
	defer dir.Close()
	var temp string
	if item.Before.Identity != "" {
		temp, item.Restore, err = stage(dir, item.BeforeText, item.Before.Mode)
		if err != nil {
			return err
		}
		defer dir.Remove(temp)
	}
	// 若本任务先新建又删除同一文件（变更前与当前均不存在），无需再删磁盘文件，直接收尾撤销状态。
	if temp == "" && item.After.Identity == "" {
		return m.finishUndo(id, record, item)
	}
	item.State = "undoing"
	if err := m.save(id, record); err != nil {
		return err
	}
	if err := replace(dir, temp, name, item.After); err != nil {
		return err
	}
	return m.finishUndo(id, record, item)
}

// finishUndo 在文件恢复后标记 undone，并将新 inode 指纹回写给前序任务以维持连续撤销链。
func (m *Manager) finishUndo(id string, record journal, item *entry) error {
	var previous owner
	var also []storage.Entry
	if item.PreviousTask != "" {
		predecessor, err := m.read(item.PreviousTask)
		if err != nil {
			return err
		}
		if predecessor.ProjectKey == record.ProjectKey {
			for i := range predecessor.Entries {
				prior := &predecessor.Entries[i]
				if prior.Path == item.Path && prior.State == "applied" && prior.After == item.Before {
					// 恢复会替换 inode，只把新身份交给原本匹配的上一条改动。
					prior.After = item.Restore
					previous = owner{TaskID: item.PreviousTask, After: item.Restore}
					encoded, err := json.Marshal(predecessor)
					if err != nil {
						return err
					}
					also = append(also, storage.Entry{Kind: "journal", Key: item.PreviousTask, Value: encoded})
					break
				}
			}
		}
	}
	item.State = "undone"
	also = append(also, ownerEntry(ownerKey(record.ProjectKey, item.Path), previous))
	return m.save(id, record, also...)
}

// stage 在目标目录内创建随机 .xingzhou-* 临时文件，写入、同步并返回临时文件名与指纹。
func stage(dir *os.Root, text string, mode fs.FileMode) (string, Fingerprint, error) {
	var tag [12]byte
	if _, err := rand.Read(tag[:]); err != nil {
		return "", Fingerprint{}, err
	}
	name := ".xingzhou-" + hex.EncodeToString(tag[:])
	file, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", Fingerprint{}, err
	}
	_, writeErr := file.WriteString(text)
	err = errors.Join(writeErr, file.Chmod(mode), file.Sync(), file.Close())
	if err != nil {
		dir.Remove(name)
		return "", Fingerprint{}, err
	}
	fingerprint, _, err := current(dir, name)
	if err != nil {
		dir.Remove(name)
		return "", Fingerprint{}, err
	}
	return name, fingerprint, nil
}

// replace 二次核验目标指纹后执行删除、排他新建重命名或原子覆盖，并同步父目录元数据。
func replace(dir *os.Root, temp, name string, expected Fingerprint) error {
	actual, _, err := current(dir, name)
	if err != nil || actual != expected {
		return errors.New("文件在操作期间发生变化")
	}
	switch {
	case temp == "":
		err = dir.Remove(name)
	case expected.Identity == "":
		// 排他重命名可原子发布新文件，并保全其他进程刚创建的同名文件。
		err = renameExclusive(dir, temp, name)
	default:
		err = dir.Rename(temp, name)
	}
	if err != nil {
		return err
	}
	handle, err := dir.Open(".")
	if err != nil {
		return err
	}
	defer handle.Close()
	return handle.Sync()
}
