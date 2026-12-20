// 任务状态持久化与恢复：负责从 SQLite 重建内存态、修复异常中断任务、同步/异步写入与优雅停机刷盘。
package task

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

const assistantDeltaPersistInterval = 500 * time.Millisecond

type storedRun struct {
	Record          Record
	ClientMessageID string
	InputHash       [32]byte
	LastSeq         int
	Draft           *ComposerDraft `json:",omitempty"`
	RetryTaskID     string         `json:",omitempty"`
	PlanOnly        bool           `json:",omitempty"`
	Scenario        string         `json:",omitempty"`
	EffectsTracked  bool           `json:",omitempty"`
}

// NewPersistent 创建绑定 SQLite 的任务服务，并从库中恢复项目、会话、任务、事件与协作团队状态。
func NewPersistent(ctx context.Context, runner Runner, db *storage.DB) (*Service, error) {
	s := New(ctx, runner)
	s.db = db
	if err := s.restore(); err != nil {
		return nil, err
	}
	if err := s.restoreGroups(); err != nil {
		return nil, err
	}
	if err := s.restoreTeams(); err != nil {
		return nil, err
	}
	if err := s.restoreWerewolf(); err != nil {
		return nil, err
	}
	return s, nil
}

// loadEntries 从存储读取指定 kind 集合并逐条反序列化为目标类型后交给回调消费。
func loadEntries[T any](db *storage.DB, kind string, consume func(string, T) error) error {
	entries, err := db.Load(kind)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		var item T
		if err := json.Unmarshal(entry.Value, &item); err != nil {
			return fmt.Errorf("%s 记录不可读取: %w", kind, err)
		}
		if err := consume(entry.Key, item); err != nil {
			return err
		}
	}
	return nil
}

// restore 按依赖顺序加载持久化表并校验事件序号完整性，对单条损坏/截断任务隔离降级而不阻断整个 Profile 启动，并将残留的 running/queued 任务结算为 interrupted。
func (s *Service) restore() error {
	if err := loadEntries(s.db, "project", func(_ string, project Project) error {
		s.projects = append(s.projects, project)
		s.advanceID(project.ID)
		return nil
	}); err != nil {
		return err
	}
	if err := loadEntries(s.db, "chat", func(_ string, chat Chat) error {
		state := &chatState{chat: chat, sent: make(map[string]*runState)}
		s.chats[chat.ID] = state
		s.chatOrder = append(s.chatOrder, state)
		s.advanceID(chat.ID)
		return nil
	}); err != nil {
		return err
	}
	if err := loadEntries(s.db, "run", func(_ string, saved storedRun) error {
		chat := s.chats[saved.Record.ChatID]
		if chat == nil {
			return errors.New("任务指向不存在的聊天")
		}
		run := &runState{record: saved.Record, result: emptyResult(saved.Record.ID), chat: chat, clientMessageID: saved.ClientMessageID,
			inputHash: saved.InputHash, lastSeq: saved.LastSeq, draft: saved.Draft, retryTaskID: saved.RetryTaskID,
			planOnly: saved.PlanOnly, scenario: saved.Scenario, effectsTracked: saved.EffectsTracked}
		run.record.PlanOnly = saved.PlanOnly
		s.runs[run.record.ID] = run
		chat.sent[run.clientMessageID] = run
		s.advanceID(run.record.ID)
		return nil
	}); err != nil {
		return err
	}
	if err := loadEntries(s.db, "result", func(id string, result Result) error {
		run := s.runs[id]
		if run == nil || result.TaskID != id {
			return errors.New("任务结果引用无效")
		}
		run.result = result
		return nil
	}); err != nil {
		return err
	}
	if err := loadEntries(s.db, "message", func(_ string, message Message) error {
		run := s.runs[message.TaskID]
		if run == nil {
			return errors.New("消息指向不存在的任务")
		}
		switch message.ID {
		case run.record.UserMessageID:
			run.user = &message
		case run.record.AssistantMessageID:
			run.assistant = &message
		default:
			return errors.New("消息和任务记录不匹配")
		}
		run.chat.messages = append(run.chat.messages, &message)
		s.advanceID(message.ID)
		for _, img := range message.Images {
			s.advanceID(img.ID)
			s.images[img.ID] = storedImage{image: img, chatID: run.chat.chat.ID}
		}
		return nil
	}); err != nil {
		return err
	}
	if err := loadEntries(s.db, "event", func(_ string, event Event) error {
		run := s.runs[event.TaskID]
		if run == nil {
			return errors.New("事件指向不存在的任务")
		}
		run.events = append(run.events, event)
		return nil
	}); err != nil {
		return err
	}
	if err := loadEntries(s.db, "setting", func(key string, modelID string) error {
		if key == "model" {
			for _, item := range s.Models() {
				if item.ID == modelID {
					s.model = &modelID
				}
			}
		}
		return nil
	}); err != nil {
		return err
	}
	for id, run := range s.runs {
		if run.user == nil || run.assistant == nil {
			fmt.Fprintf(os.Stderr, "[task.restore] 跳过缺失消息记录的任务 %s\n", id)
			delete(s.runs, id)
			if run.chat != nil {
				delete(run.chat.sent, run.clientMessageID)
			}
			continue
		}
		sort.Slice(run.events, func(i, j int) bool { return run.events[i].Seq < run.events[j].Seq })
		degraded := false
		if len(run.events) != min(MaxEvents, run.lastSeq) {
			degraded = true
		} else {
			for index, event := range run.events {
				if event.Seq != run.firstSeq()+index {
					degraded = true
					break
				}
			}
		}
		if degraded {
			// 断电/强杀/异步写尾差可能导致单个任务事件截断或不连续，仅保留末尾连续段并对齐 lastSeq，避免阻断整个 Profile 启动。
			if len(run.events) > 0 {
				start := len(run.events) - 1
				for start > 0 && run.events[start].Seq == run.events[start-1].Seq+1 {
					start--
				}
				run.events = append([]Event(nil), run.events[start:]...)
				run.lastSeq = run.events[len(run.events)-1].Seq
			} else {
				run.lastSeq = 0
			}
			fmt.Fprintf(os.Stderr, "[task.restore] 任务 %s 事件记录不完整，已降级对齐至 lastSeq=%d（保留 %d 条连续事件）\n", id, run.lastSeq, len(run.events))
		}
		run.restoreActivity()
		if run.record.Status == "running" || run.record.Status == "queued" || (degraded && run.record.Status == "") {
			run.record.Status = "interrupted"
			run.record.Error = &Error{Code: "interrupted", Message: "上次运行中断，任务未重新执行。"}
			run.settleToolSteps(run.record.Status)
			s.appendEvent(run, "task.finished", statusData{Status: run.record.Status, Error: run.record.Error,
				ToolStepCount: run.assistant.ToolStepCount})
		}
	}
	return s.storageFailure
}

// advanceID 从已恢复的 "<prefix>_<num>" 标识中推进自增序号上限，避免重启后 ID 冲突。
func (s *Service) advanceID(id string) {
	_, suffix, ok := strings.Cut(id, "_")
	if ok {
		n, err := strconv.ParseUint(suffix, 10, 64)
		if err == nil {
			s.nextID = max(s.nextID, n)
		}
	}
}

type change struct {
	kind  string
	key   string
	value any
}

// encodeChanges 将内存变更集合编码为 SQLite Entry；若编码失败会熔断后续所有写入。
func (s *Service) encodeChanges(changes []change) ([]storage.Entry, error) {
	entries := make([]storage.Entry, 0, len(changes))
	for _, item := range changes {
		var encoded []byte
		var err error
		if binary, ok := item.value.([]byte); ok {
			encoded = binary
		} else {
			encoded, err = json.Marshal(item.value)
		}
		if err != nil {
			s.storageFailure = &Error{Code: "storage_error", Message: "资料编码失败，已停止引擎写入。"}
			return nil, s.storageFailure
		}
		entries = append(entries, storage.Entry{Kind: item.kind, Key: item.key, Value: encoded})
	}
	return entries, nil
}

// save 同步将变更提交至 SQLite，失败时记录 storageFailure 熔断后续写入（调用方需持有 s.mu）。
func (s *Service) save(changes ...change) error {
	if s.db == nil || s.storageFailure != nil {
		return s.storageFailure
	}
	entries, err := s.encodeChanges(changes)
	if err != nil {
		return err
	}
	if err := s.db.Save(entries...); err != nil {
		s.storageFailure = &Error{Code: "storage_error", Message: "SQLite 写入失败，已停止引擎写入。"}
	}
	return s.storageFailure
}

// saveAsync 将高频流式变更提交到异步批量写队列，失败时熔断后续写入（调用方需持有 s.mu）。
func (s *Service) saveAsync(changes ...change) error {
	if s.db == nil || s.storageFailure != nil {
		return s.storageFailure
	}
	entries, err := s.encodeChanges(changes)
	if err != nil {
		return err
	}
	if err := s.db.SaveAsync(entries...); err != nil {
		s.storageFailure = &Error{Code: "storage_error", Message: "SQLite 写入失败，已停止引擎写入。"}
	}
	return s.storageFailure
}

// FlushPersistence 在不持有服务内存锁的情况下等待异步写队列提交到 WAL。
func (s *Service) FlushPersistence() error {
	if s.db == nil {
		return nil
	}
	if err := s.db.Flush(); err != nil {
		s.mu.Lock()
		if s.storageFailure == nil {
			s.storageFailure = &Error{Code: "storage_error", Message: "SQLite 写入失败，已停止引擎写入。"}
		}
		failure := s.storageFailure
		s.mu.Unlock()
		return failure
	}
	return nil
}

// remove 同步删除指定的一组持久化键（调用方需持有 s.mu）。
func (s *Service) remove(keys ...storage.Key) error {
	return s.removeRecords(keys, nil)
}

// removeRecords 同步删除指定键和整类集合，失败时熔断后续写入（调用方需持有 s.mu）。
func (s *Service) removeRecords(keys []storage.Key, collections []string) error {
	if s.db == nil || s.storageFailure != nil {
		return s.storageFailure
	}
	if err := s.db.DeleteRecords(keys, collections); err != nil {
		s.storageFailure = &Error{Code: "storage_error", Message: "SQLite 删除失败，已停止引擎写入。"}
	}
	return s.storageFailure
}

// persistEvent 按事件类型持久化任务快照、环形槽位事件与关联结果；纯增量流式事件走异步落盘并节流完整消息快照。
func (s *Service) persistEvent(run *runState, event Event, extra []change) error {
	if s.db == nil {
		return nil
	}
	state := storedRun{Record: run.record, LastSeq: run.lastSeq,
		ClientMessageID: run.clientMessageID, InputHash: run.inputHash, Draft: run.draft,
		RetryTaskID: run.retryTaskID, PlanOnly: run.planOnly, Scenario: run.scenario, EffectsTracked: run.effectsTracked}
	changes := append(extra, change{"run", run.record.ID, state},
		change{"event", fmt.Sprintf("%s/%03d", run.record.ID, event.Seq%MaxEvents), event})
	switch event.Type {
	case "message.delta":
		now := event.At
		if run.lastAssistantPersist.IsZero() || now.Sub(run.lastAssistantPersist) >= assistantDeltaPersistInterval {
			changes = append(changes, change{"message", run.assistant.ID, *run.assistant})
			run.lastAssistantPersist = now
		}
		if len(extra) == 0 {
			return s.saveAsync(changes...)
		}
	case "task.activity":
		if len(extra) == 0 {
			return s.saveAsync(changes...)
		}
	case "task.finished":
		run.lastAssistantPersist = event.At
		changes = append(changes, change{"message", run.assistant.ID, *run.assistant},
			change{"chat", run.chat.chat.ID, run.chat.chat}, change{"result", run.record.ID, run.result})
	case "file.preview", "search.source", "task.undo", "task.usage", "command.result", "tool.status":
		changes = append(changes, change{"result", run.record.ID, run.result})
	}
	return s.save(changes...)
}

// StorageError 加锁返回当前是否存在不可恢复的持久化熔断错误。
func (s *Service) StorageError() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.storageFailure
}

// Wait 等待所有运行中的任务工作协程退出，并刷新 SQLite 异步写队列。
func (s *Service) Wait() {
	s.workers.Wait()
	if s.db != nil {
		_ = s.db.Flush()
	}
}
