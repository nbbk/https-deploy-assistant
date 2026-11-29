package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	_ "modernc.org/sqlite"
	"os"
	"path/filepath"
	"sync"
)

type Store struct {
	mu    sync.RWMutex
	db    *sql.DB
	state State
	key   []byte
}

func randomID() string {
	b := make([]byte, 24)
	if _, e := rand.Read(b); e != nil {
		panic(e)
	}
	return hex.EncodeToString(b)
}
func openStore(dir string) (*Store, error) {
	key, e := os.ReadFile(filepath.Join(dir, "master.key"))
	if e != nil {
		return nil, e
	}
	if len(key) != 32 {
		return nil, errors.New("无效主密钥")
	}
	db, e := sql.Open("sqlite", filepath.ToSlash(filepath.Join(dir, "state.db")))
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	if _, e = db.Exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)"); e != nil {
		db.Close()
		return nil, e
	}
	s := &Store{db: db, key: key}
	var raw string
	e = db.QueryRow("SELECT payload FROM state WHERE id=1").Scan(&raw)
	if e != nil {
		db.Close()
		return nil, e
	}
	if e = json.Unmarshal([]byte(raw), &s.state); e != nil {
		db.Close()
		return nil, e
	}
	if s.state.Schema != 1 {
		db.Close()
		return nil, errors.New("不支持的状态版本")
	}
	return s, nil
}
func (s *Store) Close() error { return s.db.Close() }
func cloneState(st State) State {
	b, _ := json.Marshal(st)
	var result State
	_ = json.Unmarshal(b, &result)
	return result
}
func (s *Store) Read() State { s.mu.RLock(); defer s.mu.RUnlock(); return cloneState(s.state) }
func (s *Store) Update(fn func(*State) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := cloneState(s.state)
	if e := fn(&next); e != nil {
		return e
	}
	b, e := json.Marshal(next)
	if e != nil {
		return e
	}
	if _, e = s.db.Exec("UPDATE state SET payload=? WHERE id=1", string(b)); e != nil {
		return e
	}
	s.state = next
	return nil
}
func (s *Store) Encrypt(v map[string]string) (string, error) {
	b, e := json.Marshal(v)
	if e != nil {
		return "", e
	}
	block, e := aes.NewCipher(s.key)
	if e != nil {
		return "", e
	}
	g, e := cipher.NewGCM(block)
	if e != nil {
		return "", e
	}
	nonce := make([]byte, g.NonceSize())
	if _, e = rand.Read(nonce); e != nil {
		return "", e
	}
	return base64.StdEncoding.EncodeToString(g.Seal(nonce, nonce, b, []byte("https-assistant-provider-v1"))), nil
}
func (s *Store) Decrypt(v string) (map[string]string, error) {
	b, e := base64.StdEncoding.DecodeString(v)
	if e != nil {
		return nil, e
	}
	block, e := aes.NewCipher(s.key)
	if e != nil {
		return nil, e
	}
	g, e := cipher.NewGCM(block)
	if e != nil {
		return nil, e
	}
	if len(b) < g.NonceSize() {
		return nil, errors.New("凭据格式损坏")
	}
	raw, e := g.Open(nil, b[:g.NonceSize()], b[g.NonceSize():], []byte("https-assistant-provider-v1"))
	if e != nil {
		return nil, errors.New("凭据无法解密，请核对主密钥")
	}
	var value map[string]string
	e = json.Unmarshal(raw, &value)
	return value, e
}
func atomicFile(path string, b []byte, mode os.FileMode) error {
	f, e := os.CreateTemp(filepath.Dir(path), ".write-*")
	if e != nil {
		return e
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if e = f.Chmod(mode); e == nil {
		_, e = f.Write(b)
	}
	if e == nil {
		e = f.Sync()
	}
	ce := f.Close()
	if e == nil {
		e = ce
	}
	if e != nil {
		return e
	}
	return os.Rename(tmp, path)
}
