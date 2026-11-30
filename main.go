package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/gofrs/flock"
	"golang.org/x/crypto/bcrypt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func main() {
	if e := run(os.Args[1:]); e != nil {
		fmt.Fprintln(os.Stderr, "错误:", e)
		os.Exit(1)
	}
}
func run(args []string) error {
	if len(args) == 0 {
		return errors.New("用法: https-assistant init|serve|render|restore|management-domain|version [选项]")
	}
	if args[0] == "version" {
		fmt.Println(Version)
		return nil
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	dir := fs.String("data-dir", "/var/lib/https-assistant/data", "本工具数据目录")
	if args[0] == "init" {
		user := fs.String("username", "admin", "管理员名")
		stdin := fs.Bool("password-stdin", false, "从标准输入读取管理员密码")
		listen := fs.String("listen", "127.0.0.1:9080", "本地管理监听")
		domain := fs.String("management-domain", "", "HTTPS 管理域名")
		admin := fs.String("caddy-admin", "unix//run/https-assistant/caddy-admin.sock", "独占 Caddy 管理接口")
		data := fs.String("caddy-data", "/var/lib/https-assistant/caddy", "Caddy证书数据目录")
		email := fs.String("acme-email", "", "证书联系邮箱")
		hp := fs.Int("http-port", 80, "HTTP端口")
		sp := fs.Int("https-port", 443, "HTTPS端口")
		local := fs.Bool("internal-tls", false, "仅隔离测试，使用不受公开信任的本地CA")
		if e := fs.Parse(args[1:]); e != nil {
			return e
		}
		if !*stdin {
			return errors.New("请使用 --password-stdin，从标准输入提供密码（不放命令行参数）")
		}
		reader := bufio.NewReader(os.Stdin)
		pass, e := reader.ReadString('\n')
		if e != nil && len(pass) == 0 {
			return e
		}
		pass = strings.TrimSuffix(strings.TrimSuffix(pass, "\n"), "\r")
		return initialize(*dir, *user, pass, Config{Listen: *listen, ManagementDomain: *domain, CaddyAdmin: *admin, CaddyData: *data, ACMEEmail: *email, HTTPPort: *hp, HTTPSPort: *sp, InternalTLS: *local})
	}
	if args[0] == "restore" {
		archive := fs.String("backup", "", "备份zip文件")
		if e := fs.Parse(args[1:]); e != nil {
			return e
		}
		if *archive == "" {
			return errors.New("需要 --backup 文件")
		}
		return restoreBackup(*archive, *dir)
	}
	if e := fs.Parse(args[1:]); e != nil {
		return e
	}
	var processLock *flock.Flock
	if args[0] == "serve" || args[0] == "management-domain" {
		processLock = flock.New(filepath.Join(*dir, ".serve.lock"))
		locked, lockErr := processLock.TryLock()
		if lockErr != nil {
			return lockErr
		}
		if !locked {
			return errors.New("此数据目录已有管理进程运行")
		}
		defer processLock.Unlock()
	}
	cfg, e := readConfig(*dir)
	if e != nil {
		return e
	}
	store, e := openStore(*dir)
	if e != nil {
		return e
	}
	defer store.Close()
	if args[0] == "render" {
		if store.Read().CaddyData != "" {
			cfg.CaddyData = store.Read().CaddyData
		}
		b, e := renderConfig(cfg, store.Read().Applied)
		if e != nil {
			return e
		}
		_, e = os.Stdout.Write(b)
		return e
	}
	if args[0] == "management-domain" {
		app, err := newApp(*dir, cfg, store)
		if err != nil {
			return err
		}
		defer app.Close()
		return app.managementDomain(os.Stdin, os.Stdout)
	}
	if args[0] != "serve" {
		return errors.New("未知命令")
	}
	app, e := newApp(*dir, cfg, store)
	if e != nil {
		return e
	}
	defer app.Close()
	server := &http.Server{Addr: cfg.Listen, Handler: app.Handler(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 60 * time.Second, WriteTimeout: 120 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10}
	stop, done := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer done()
	go app.scheduleLoop(stop)
	go func() {
		<-stop.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}()
	fmt.Fprintln(os.Stderr, "HTTPS Assistant", Version, "管理监听", cfg.Listen)
	e = server.ListenAndServe()
	if e == http.ErrServerClosed {
		return nil
	}
	return e
}
func initialize(dir, user, password string, cfg Config) error {
	if e := validateConfig(cfg); e != nil {
		return e
	}
	if len(user) < 1 || len(user) > 64 || strings.TrimSpace(user) != user {
		return errors.New("管理员名无效")
	}
	if len(password) < 12 || len(password) > 72 {
		return errors.New("密码长度应为12至72字节")
	}
	if info, e := os.Stat(dir); e == nil {
		if !info.IsDir() {
			return errors.New("数据路径不是目录")
		}
		entries, e := os.ReadDir(dir)
		if e != nil {
			return e
		}
		if len(entries) > 0 {
			return errors.New("初始化需要空数据目录，现有数据不会覆盖")
		}
	} else if !os.IsNotExist(e) {
		return e
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return e
	}
	if e := os.Chmod(dir, 0700); e != nil {
		return e
	}
	if e := os.MkdirAll(cfg.CaddyData, 0700); e != nil {
		return e
	}
	key := make([]byte, 32)
	if _, e := rand.Read(key); e != nil {
		return e
	}
	if e := atomicFile(filepath.Join(dir, "master.key"), key, 0600); e != nil {
		return e
	}
	b, _ := json.MarshalIndent(cfg, "", "  ")
	if e := atomicFile(filepath.Join(dir, "config.json"), b, 0600); e != nil {
		return e
	}
	hash, e := bcrypt.GenerateFromPassword([]byte(password), 12)
	if e != nil {
		return e
	}
	state := State{Schema: 1, Username: user, PasswordHash: string(hash), Providers: map[string]Provider{}, Sites: map[string]Site{}, Applied: map[string]Site{}, Jobs: []Job{}}
	db, e := sql.Open("sqlite", filepath.ToSlash(filepath.Join(dir, "state.db")))
	if e != nil {
		return e
	}
	defer db.Close()
	if _, e = db.Exec("CREATE TABLE state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)"); e != nil {
		return e
	}
	b, _ = json.Marshal(state)
	if _, e = db.Exec("INSERT INTO state(id,payload) VALUES(1,?)", string(b)); e != nil {
		return e
	}
	if e = os.Chmod(filepath.Join(dir, "state.db"), 0600); e != nil {
		return e
	}
	fmt.Fprintln(os.Stderr, "初始化完成。管理员:", user, "；密码未输出。数据目录:", dir)
	return nil
}
