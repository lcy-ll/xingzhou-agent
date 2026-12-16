package storage

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"syscall"

	_ "modernc.org/sqlite"
)

type Entry struct {
	Kind  string
	Key   string
	Value []byte
}

type Key struct {
	Kind string
	Key  string
}

type DB struct {
	db   *sql.DB
	lock *os.File
	dir  string
}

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
	store := &DB{db: handle, lock: lock, dir: dir}
	if err := store.initialize(); err != nil {
		store.Close()
		return nil, err
	}
	return store, nil
}

func (db *DB) ProfileDir() string { return db.dir }

func (db *DB) initialize() error {
	var version int
	if err := db.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version != 0 && version != 1 {
		return fmt.Errorf("不支持的资料版本 %d", version)
	}
	for _, statement := range []string{
		"PRAGMA busy_timeout = 3000",
		"PRAGMA journal_mode = WAL",
		"PRAGMA synchronous = FULL",
	} {
		if _, err := db.db.Exec(statement); err != nil {
			return err
		}
	}
	if version == 1 {
		return nil
	}
	tx, err := db.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`CREATE TABLE state (
		kind TEXT NOT NULL,
		key TEXT NOT NULL,
		value BLOB NOT NULL,
		PRIMARY KEY (kind, key)
	)`); err != nil {
		return err
	}
	if _, err := tx.Exec("PRAGMA user_version = 1"); err != nil {
		return err
	}
	return tx.Commit()
}

func (db *DB) Close() error {
	return errors.Join(db.db.Close(), db.lock.Close())
}

func (db *DB) Save(entries ...Entry) error {
	tx, err := db.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, entry := range entries {
		if _, err := tx.Exec(`INSERT INTO state(kind,key,value) VALUES(?,?,?)
			ON CONFLICT(kind,key) DO UPDATE SET value=excluded.value`, entry.Kind, entry.Key, entry.Value); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (db *DB) Load(kind string) ([]Entry, error) {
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

func (db *DB) Read(kind, key string) ([]byte, error) {
	var data []byte
	err := db.db.QueryRow("SELECT value FROM state WHERE kind=? AND key=?", kind, key).Scan(&data)
	return data, err
}

func (db *DB) Delete(keys ...Key) error {
	return db.DeleteRecords(keys, nil)
}

func (db *DB) DeleteRecords(keys []Key, collections []string) error {
	if len(keys) == 0 && len(collections) == 0 {
		return nil
	}
	tx, err := db.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, item := range keys {
		if _, err := tx.Exec("DELETE FROM state WHERE kind=? AND key=?", item.Kind, item.Key); err != nil {
			return err
		}
	}
	for _, kind := range collections {
		if _, err := tx.Exec("DELETE FROM state WHERE kind=?", kind); err != nil {
			return err
		}
	}
	return tx.Commit()
}
