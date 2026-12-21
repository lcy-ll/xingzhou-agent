// SQLite 键值状态存储：提供文件排他锁保护、WAL 事务与单写者协程异步批量落盘能力。
package storage

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"syscall"

	sqlite "modernc.org/sqlite"
)

// Entry 表示 state 表中的一条 (kind, key) 二进制持久化记录。
type Entry struct {
	Kind  string
	Key   string
	Value []byte
}

// Key 唯一标识 state 表中的一条记录，用于去重合并与删除。
type Key struct {
	Kind string
	Key  string
}

type writeOp struct {
	save        []Entry
	deleteKeys  []Key
	deleteKinds []string
	done        chan error
}

// DB 封装单连接 SQLite 句柄、目录级文件锁以及串行批量写入协程。
type DB struct {
	db         *sql.DB
	lock       *os.File
	dir        string
	writeCh    chan writeOp
	writerDone chan struct{}
	closeOnce  sync.Once
	errMu      sync.Mutex
	fatalErr   error
	mu         sync.RWMutex
	// sqlMu 串行化关系表回调与后台批量写事务，避免两者在单连接池上互相争抢连接。
	sqlMu  sync.Mutex
	closed bool
}

// errClosed 表示存储已关闭，拒绝后续读写而不是向已关闭的写队列发送。
var errClosed = errors.New("存储已关闭")

// Open 对资料目录加非阻塞排他文件锁，打开或初始化 SQLite WAL 库并启动后台单写者协程。
func Open(dir string) (*DB, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(filepath.Join(dir, "engine.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, errors.New("资料目录已由另一个引擎占用")
	}
	path := filepath.Join(dir, "engine.sqlite")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		lock.Close()
		return nil, err
	}
	file.Close()
	dsn := url.URL{Scheme: "file", Path: path}
	handle, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		lock.Close()
		return nil, err
	}
	handle.SetMaxOpenConns(1)
	store := &DB{
		db:         handle,
		lock:       lock,
		dir:        dir,
		writeCh:    make(chan writeOp, 256),
		writerDone: make(chan struct{}),
	}
	if err := store.initialize(); err != nil {
		handle.Close()
		lock.Close()
		return nil, err
	}
	go store.runWriter()
	return store, nil
}

// ProfileDir 返回当前数据库所在的资料目录绝对路径。
func (db *DB) ProfileDir() string { return db.dir }

// initialize 检查库结构版本、启用 WAL/NORMAL 模式，并在新库/旧库中增量迁移关系表（保留既有 state 表不变）。
func (db *DB) initialize() error {
	var version int
	if err := db.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version < 0 || version > 4 {
		return fmt.Errorf("不支持的资料版本 %d", version)
	}
	// WAL 模式下 synchronous=NORMAL 兼顾崩溃一致性与高吞吐，避免流式输出时每批都触发同步 fsync 阻塞。
	for _, statement := range []string{
		"PRAGMA busy_timeout = 3000",
		"PRAGMA journal_mode = WAL",
		"PRAGMA synchronous = NORMAL",
		"PRAGMA foreign_keys = ON",
	} {
		if _, err := db.db.Exec(statement); err != nil {
			return err
		}
	}
	if version == 4 {
		return nil
	}
	tx, err := db.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if version == 0 {
		if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS state (
			kind TEXT NOT NULL,
			key TEXT NOT NULL,
			value BLOB NOT NULL,
			PRIMARY KEY (kind, key)
		)`); err != nil {
			return err
		}
	}
	// 第一阶段最终版关系表结构：全部使用 IF NOT EXISTS，保留既有 state 表与旧数据不动。
	for _, ddl := range schemaV2Statements {
		if _, err := tx.Exec(ddl); err != nil {
			return fmt.Errorf("初始化关系表失败: %w", err)
		}
	}
	// 第五阶段：sessions 保存外部 Agent 会话标识，旧库通过增量加列补齐。
	if err := ensureColumn(tx, "sessions", "external_session_id", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("迁移会话外部标识列失败: %w", err)
	}
	if err := ensureColumn(tx, "sessions", "external_agent_id", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("迁移会话外部 Agent 列失败: %w", err)
	}
	// Bot 对话支持单独指定模型（空值表示跟随 Bot 默认模型）。
	if err := ensureColumn(tx, "bot_chats", "model", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("迁移 Bot 对话模型列失败: %w", err)
	}
	// 把旧版以 model:<模型ID> 记录 agent_id 的 Bot 迁移到规范 Agent 标识（Gemini.app 单独成为独立 Agent）。
	if _, err := tx.Exec(`UPDATE bots SET agent_id='gemini-app' WHERE model='gemini-app' AND (agent_id='' OR agent_id='gemini' OR agent_id LIKE 'model:%')`); err != nil {
		return fmt.Errorf("迁移 Gemini.app Bot 标识失败: %w", err)
	}
	if _, err := tx.Exec(`UPDATE bots SET agent_id='native' WHERE agent_id LIKE 'model:%'`); err != nil {
		return fmt.Errorf("迁移 native Bot 标识失败: %w", err)
	}
	if _, err := tx.Exec("PRAGMA user_version = 4"); err != nil {
		return err
	}
	return tx.Commit()
}

// ensureColumn 在目标表缺少指定列时执行 ALTER TABLE ADD COLUMN，用于幂等的增量结构迁移。
func ensureColumn(tx *sql.Tx, table, column, ddl string) error {
	rows, err := tx.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return err
	}
	var cid, notNull, pk int
	var name, columnType string
	var defaultValue sql.NullString
	found := false
	for rows.Next() {
		if err := rows.Scan(&cid, &name, &columnType, &notNull, &defaultValue, &pk); err != nil {
			rows.Close()
			return err
		}
		if name == column {
			found = true
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if found {
		return nil
	}
	_, err = tx.Exec(`ALTER TABLE ` + table + ` ADD COLUMN ` + column + ` ` + ddl)
	return err
}

// WithSQL 先刷新异步写队列，再在 sqlMu 串行保护下执行关系表读写回调（避免与后台写事务争抢单连接）。
// 回调内不得再调用 DB.Save/SaveAsync/Flush 等会等待写协程的方法，否则会与 runWriter 互相等待。
func (db *DB) WithSQL(fn func(*sql.DB) error) error {
	db.mu.RLock()
	defer db.mu.RUnlock()
	if err := db.flushLocked(); err != nil {
		return err
	}
	db.sqlMu.Lock()
	defer db.sqlMu.Unlock()
	return fn(db.db)
}

// runWriter 作为唯一写者循环消费 writeCh，将连续写操作批量合并提交并记录首个异步写错误。
func (db *DB) runWriter() {
	defer close(db.writerDone)
	for first := range db.writeCh {
		batch := []writeOp{first}
		// 贪婪合并当前队列里已就绪的连续写入，将多次高频更新合并为单个 SQLite 事务提交。
	drain:
		for len(batch) < 64 {
			select {
			case next, ok := <-db.writeCh:
				if !ok {
					break drain
				}
				batch = append(batch, next)
			default:
				break drain
			}
		}
		err := db.commitBatch(batch)
		if err != nil && fatalStorageError(err) {
			// 仅在磁盘/库损坏等不可恢复错误时进入只读故障态；瞬时错误只回传给对应调用方，不污染全局句柄。
			db.errMu.Lock()
			if db.fatalErr == nil {
				db.fatalErr = err
			}
			db.errMu.Unlock()
		}
		for _, op := range batch {
			if op.done != nil {
				op.done <- err
			}
		}
	}
}

// fatalStorageError 判断错误是否属于不可恢复的库损坏、只读文件系统或磁盘 I/O 错误。
func fatalStorageError(err error) bool {
	var sqliteErr *sqlite.Error
	if !errors.As(err, &sqliteErr) {
		return false
	}
	switch sqliteErr.Code() & 0xff {
	case 8, 10, 11, 26: // SQLITE_READONLY / SQLITE_IOERR / SQLITE_CORRUPT / SQLITE_NOTADB
		return true
	default:
		return false
	}
}

// commitBatch 在单个事务中提交一批写删操作；纯写入批次按 (kind, key) 去重以减少写放大。
func (db *DB) commitBatch(batch []writeOp) error {
	db.sqlMu.Lock()
	defer db.sqlMu.Unlock()
	// 若本批全部是纯 save（最常见的流式场景），按 (kind, key) 去重只保留最新值，消除 O(n^2) 重复写盘。
	hasDelete := false
	hasSave := false
	for _, op := range batch {
		if len(op.deleteKeys) > 0 || len(op.deleteKinds) > 0 {
			hasDelete = true
		}
		if len(op.save) > 0 {
			hasSave = true
		}
	}
	if !hasSave && !hasDelete {
		return nil
	}

	tx, err := db.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if !hasDelete {
		dedup := make(map[Key]int, 16)
		ordered := make([]Entry, 0, 16)
		for _, op := range batch {
			for _, e := range op.save {
				k := Key{Kind: e.Kind, Key: e.Key}
				if idx, ok := dedup[k]; ok {
					ordered[idx] = e
				} else {
					dedup[k] = len(ordered)
					ordered = append(ordered, e)
				}
			}
		}
		for _, entry := range ordered {
			if _, err := tx.Exec(`INSERT INTO state(kind,key,value) VALUES(?,?,?)
				ON CONFLICT(kind,key) DO UPDATE SET value=excluded.value`, entry.Kind, entry.Key, entry.Value); err != nil {
				return err
			}
		}
		return tx.Commit()
	}

	// 含删除操作时严格按入队顺序执行，确保先写后删或先删后写语义准确。
	for _, op := range batch {
		for _, entry := range op.save {
			if _, err := tx.Exec(`INSERT INTO state(kind,key,value) VALUES(?,?,?)
				ON CONFLICT(kind,key) DO UPDATE SET value=excluded.value`, entry.Kind, entry.Key, entry.Value); err != nil {
				return err
			}
		}
		for _, item := range op.deleteKeys {
			if _, err := tx.Exec("DELETE FROM state WHERE kind=? AND key=?", item.Kind, item.Key); err != nil {
				return err
			}
		}
		for _, kind := range op.deleteKinds {
			if _, err := tx.Exec("DELETE FROM state WHERE kind=?", kind); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

// lastError 并发安全地读取后台写协程记录的不可恢复错误。
func (db *DB) lastError() error {
	db.errMu.Lock()
	defer db.errMu.Unlock()
	return db.fatalErr
}

// Close 幂等关闭写队列、等待未完成落盘结束，并释放 SQLite 句柄与目录文件锁。
func (db *DB) Close() error {
	var closeErr error
	db.closeOnce.Do(func() {
		// 先取写锁等待所有在途读写结束，再关闭写队列，避免并发 Save 向已关闭通道发送。
		db.mu.Lock()
		db.closed = true
		close(db.writeCh)
		<-db.writerDone
		closeErr = errors.Join(db.db.Close(), db.lock.Close())
		db.mu.Unlock()
	})
	return closeErr
}

// send 在关闭互斥保护下向单写者队列提交操作，并在同步操作时等待提交结果。
func (db *DB) send(op writeOp) error {
	if err := db.lastError(); err != nil {
		return err
	}
	db.mu.RLock()
	defer db.mu.RUnlock()
	if db.closed {
		return errClosed
	}
	db.writeCh <- op
	if op.done == nil {
		return nil
	}
	return <-op.done
}

// flushLocked 在已持有读锁时检查关闭状态并等待此前写入全部提交。
func (db *DB) flushLocked() error {
	if err := db.lastError(); err != nil {
		return err
	}
	if db.closed {
		return errClosed
	}
	done := make(chan error, 1)
	db.writeCh <- writeOp{done: done}
	return <-done
}

// Save 同步按序提交变更（先刷完此前所有异步写入），适用于关键状态落盘与持久化校验。
func (db *DB) Save(entries ...Entry) error {
	if len(entries) == 0 {
		return nil
	}
	done := make(chan error, 1)
	return db.send(writeOp{save: entries, done: done})
}

// SaveAsync 将高频增量变更（如流式 message.delta）交由单写者协程异步合并落盘，不阻塞调用方内存锁。
func (db *DB) SaveAsync(entries ...Entry) error {
	if len(entries) == 0 {
		return nil
	}
	return db.send(writeOp{save: entries})
}

// Flush 等待此前所有异步写入全部提交至 SQLite WAL，确保读操作或外部可见事件具备严格一致性。
func (db *DB) Flush() error {
	db.mu.RLock()
	defer db.mu.RUnlock()
	return db.flushLocked()
}

// Load 先刷盘同步待写队列，再按插入顺序加载指定分类 kind 下的全部记录。
func (db *DB) Load(kind string) ([]Entry, error) {
	db.mu.RLock()
	defer db.mu.RUnlock()
	if err := db.flushLocked(); err != nil {
		return nil, err
	}
	db.sqlMu.Lock()
	defer db.sqlMu.Unlock()
	rows, err := db.db.Query("SELECT key,value FROM state WHERE kind=? ORDER BY rowid", kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []Entry
	for rows.Next() {
		entry := Entry{Kind: kind}
		if err := rows.Scan(&entry.Key, &entry.Value); err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	return entries, rows.Err()
}

// Read 先刷盘同步待写队列，再按 (kind, key) 精确读取单条二进制记录。
func (db *DB) Read(kind, key string) ([]byte, error) {
	db.mu.RLock()
	defer db.mu.RUnlock()
	if err := db.flushLocked(); err != nil {
		return nil, err
	}
	db.sqlMu.Lock()
	defer db.sqlMu.Unlock()
	var data []byte
	err := db.db.QueryRow("SELECT value FROM state WHERE kind=? AND key=?", kind, key).Scan(&data)
	return data, err
}

// Delete 同步删除指定的一组 (kind, key) 记录。
func (db *DB) Delete(keys ...Key) error {
	return db.DeleteRecords(keys, nil)
}

// DeleteRecords 通过单写者队列同步删除指定单条键和整类 kind 集合。
func (db *DB) DeleteRecords(keys []Key, collections []string) error {
	if len(keys) == 0 && len(collections) == 0 {
		return nil
	}
	done := make(chan error, 1)
	return db.send(writeOp{deleteKeys: keys, deleteKinds: collections, done: done})
}
