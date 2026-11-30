package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const maxBackupBytes int64 = 256 << 20
const maxEntryBytes int64 = 16 << 20

type BackupEntry struct {
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}
type BackupManifest struct {
	Format          string                 `json:"format"`
	Version         string                 `json:"version"`
	CreatedAt       string                 `json:"createdAt"`
	SiteCount       int                    `json:"siteCount"`
	ProviderCount   int                    `json:"providerCount"`
	IncludesSecrets bool                   `json:"includesSecrets"`
	Files           map[string]BackupEntry `json:"files"`
}
type inspectedBackup struct {
	Manifest BackupManifest
	State    State
	Config   Config
	Key      []byte
}

func (a *App) makeBackup() (string, error) {
	tmpDir := filepath.Join(a.dir, "tmp")
	if e := os.MkdirAll(tmpDir, 0700); e != nil {
		return "", e
	}
	f, e := os.CreateTemp(tmpDir, "backup-*.zip")
	if e != nil {
		return "", e
	}
	filename := f.Name()
	ok := false
	defer func() {
		f.Close()
		if !ok {
			os.Remove(filename)
		}
	}()
	_ = f.Chmod(0600)
	zw := zip.NewWriter(f)
	st := a.store.Read()
	manifest := BackupManifest{Format: backupFormat, Version: Version, CreatedAt: now(), SiteCount: len(st.Sites), ProviderCount: len(st.Providers), IncludesSecrets: true, Files: map[string]BackupEntry{}}
	total := int64(0)
	add := func(name string, b []byte) error {
		total += int64(len(b))
		if total > maxBackupBytes || len(manifest.Files) >= 4096 || int64(len(b)) > maxEntryBytes {
			return errors.New("网关备份超过大小限制，请清理旧证书或检查数据目录")
		}
		h := sha256.Sum256(b)
		header := &zip.FileHeader{Name: name, Method: zip.Deflate}
		header.SetMode(0600)
		w, e := zw.CreateHeader(header)
		if e != nil {
			return e
		}
		if _, e = w.Write(b); e != nil {
			return e
		}
		manifest.Files[name] = BackupEntry{Size: int64(len(b)), SHA256: hex.EncodeToString(h[:])}
		return nil
	}
	b, _ := json.Marshal(st)
	if e = add("state.json", b); e != nil {
		return "", e
	}
	b, _ = json.Marshal(a.runtimeConfig())
	if e = add("config.json", b); e != nil {
		return "", e
	}
	if e = add("master.key", a.store.key); e != nil {
		return "", e
	}
	e = filepath.WalkDir(a.runtimeConfig().CaddyData, func(current string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return errors.New("证书目录含链接，备份已停止")
		}
		if entry.IsDir() {
			return nil
		}
		info, e := entry.Info()
		if e != nil {
			return e
		}
		if !info.Mode().IsRegular() {
			return errors.New("证书目录含非常规文件")
		}
		if info.Size() > maxEntryBytes {
			return errors.New("证书文件超过限制")
		}
		rel, e := filepath.Rel(a.runtimeConfig().CaddyData, current)
		if e != nil {
			return e
		} // Runtime locks are not portable and are never restored.
		if strings.HasPrefix(filepath.ToSlash(rel), "locks/") {
			return nil
		}
		b, e := os.ReadFile(current)
		if e != nil {
			return e
		}
		return add("caddy/"+filepath.ToSlash(rel), b)
	})
	if e != nil {
		return "", e
	}
	b, _ = json.Marshal(manifest)
	w, e := zw.Create("manifest.json")
	if e != nil {
		return "", e
	}
	if _, e = w.Write(b); e != nil {
		return "", e
	}
	if e = zw.Close(); e != nil {
		return "", e
	}
	if e = f.Sync(); e != nil {
		return "", e
	}
	if e = f.Close(); e != nil {
		return "", e
	}
	if _, e = inspectArchive(filename); e != nil {
		return "", e
	}
	ok = true
	return filename, nil
}
func (a *App) backup(w http.ResponseWriter, r *http.Request) {
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	file, e := a.makeBackup()
	if e != nil {
		failure(w, 500, "backup_failed", e.Error())
		return
	}
	defer os.Remove(file)
	w.Header().Set("Content-Disposition", `attachment; filename="https-assistant-backup.zip"`)
	w.Header().Set("Content-Type", "application/zip")
	http.ServeFile(w, r, file)
}
func validArchivePath(name string) bool {
	if name == "" || strings.ContainsAny(name, "\\:\x00") || strings.HasPrefix(name, "/") || path.Clean(name) != name || name == ".." || strings.HasPrefix(name, "../") {
		return false
	}
	return name == "manifest.json" || name == "state.json" || name == "config.json" || name == "master.key" || strings.HasPrefix(name, "caddy/")
}
func inspectArchive(filename string) (inspectedBackup, error) {
	var out inspectedBackup
	reader, e := zip.OpenReader(filename)
	if e != nil {
		return out, errors.New("无法读取网关备份ZIP")
	}
	defer reader.Close()
	return inspectZip(&reader.Reader)
}
func inspectZip(reader *zip.Reader) (inspectedBackup, error) {
	var out inspectedBackup
	var e error
	if len(reader.File) > 4097 {
		return out, errors.New("备份文件项过多")
	}
	seen := map[string]bool{}
	actual := map[string]BackupEntry{}
	small := map[string][]byte{}
	pairs := map[string][]byte{}
	var total int64
	for _, f := range reader.File {
		if !validArchivePath(f.Name) || seen[f.Name] || f.Mode()&os.ModeSymlink != 0 || !f.Mode().IsRegular() {
			return out, errors.New("备份含不安全路径、重复项或链接")
		}
		seen[f.Name] = true
		if f.UncompressedSize64 > uint64(maxEntryBytes) {
			return out, errors.New("备份单文件超过限制")
		}
		total += int64(f.UncompressedSize64)
		if total > maxBackupBytes {
			return out, errors.New("备份解压总量超过256MiB")
		}
		r, e := f.Open()
		if e != nil {
			return out, e
		}
		h := sha256.New()
		var target io.Writer = h
		buf := bytes.Buffer{}
		if !strings.HasPrefix(f.Name, "caddy/") || strings.HasSuffix(f.Name, ".crt") || strings.HasSuffix(f.Name, ".key") {
			target = io.MultiWriter(h, &buf)
		}
		n, e := io.Copy(target, io.LimitReader(r, maxEntryBytes+1))
		ce := r.Close()
		if e != nil || ce != nil || n > maxEntryBytes || n != int64(f.UncompressedSize64) {
			return out, errors.New("备份文件损坏或长度不一致")
		}
		actual[f.Name] = BackupEntry{Size: n, SHA256: hex.EncodeToString(h.Sum(nil))}
		if !strings.HasPrefix(f.Name, "caddy/") {
			small[f.Name] = buf.Bytes()
		} else if strings.HasSuffix(f.Name, ".crt") || strings.HasSuffix(f.Name, ".key") {
			pairs[f.Name] = buf.Bytes()
		}
	}
	for name, cert := range pairs {
		if strings.HasSuffix(name, ".crt") {
			key, ok := pairs[strings.TrimSuffix(name, ".crt")+".key"]
			if !ok {
				return out, errors.New("证书备份缺少配对私钥，请重试备份")
			}
			if _, err := tls.X509KeyPair(cert, key); err != nil {
				return out, errors.New("证书与私钥不匹配，可能正逢续期，请重试备份")
			}
		}
	}
	if e = json.Unmarshal(small["manifest.json"], &out.Manifest); e != nil || out.Manifest.Format != backupFormat || !out.Manifest.IncludesSecrets {
		return out, errors.New("不是受支持的网关备份格式")
	}
	delete(actual, "manifest.json")
	if len(out.Manifest.Files) != len(actual) {
		return out, errors.New("备份清单不完整")
	}
	for name, value := range actual {
		if expected, ok := out.Manifest.Files[name]; !ok || expected != value {
			return out, errors.New("备份校验失败，文件可能损坏")
		}
	}
	if e = json.Unmarshal(small["state.json"], &out.State); e != nil || out.State.Schema != 1 || out.State.Username == "" || out.State.PasswordHash == "" || out.State.Sites == nil || out.State.Providers == nil || out.State.Applied == nil {
		return out, errors.New("备份状态数据无效")
	}
	if e = json.Unmarshal(small["config.json"], &out.Config); e != nil {
		return out, errors.New("备份配置无效")
	} // Path semantics are validated after remapping on the target OS.
	out.Key = small["master.key"]
	if len(out.Key) != 32 {
		return out, errors.New("备份缺少主密钥")
	}
	tempStore := &Store{key: out.Key}
	for _, p := range out.State.Providers {
		creds, e := tempStore.Decrypt(p.Encrypted)
		if e != nil || validateCredentials(p.Type, creds) != nil || validDomain(p.Zone, false) != nil {
			return out, errors.New("备份DNS凭据无效")
		}
	}
	for id, t := range out.State.Storage {
		if !safeID(id) || t.ID != id || validateStorage(t) != nil {
			return out, errors.New("备份存储配置无效")
		}
		if t.Type != "local" {
			cred, e := tempStore.Decrypt(t.Encrypted)
			if e != nil || cred["accessKeyId"] == "" || cred["secretAccessKey"] == "" {
				return out, errors.New("备份存储凭据无效")
			}
		}
	}
	if out.Manifest.SiteCount != len(out.State.Sites) || out.Manifest.ProviderCount != len(out.State.Providers) {
		return out, errors.New("备份摘要与实际内容不一致")
	}
	return out, nil
}
func (a *App) inspectBackup(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBackupBytes+1<<20)
	reader, e := r.MultipartReader()
	if e != nil {
		failure(w, 400, "invalid_upload", "请上传网关备份ZIP文件")
		return
	}
	part, e := reader.NextPart()
	if e != nil || part.FormName() != "file" {
		failure(w, 400, "invalid_upload", "缺少备份文件")
		return
	}
	defer part.Close()
	tmpDir := filepath.Join(a.dir, "tmp")
	if e = os.MkdirAll(tmpDir, 0700); e != nil {
		failure(w, 500, "upload_failed", "无法创建上传目录")
		return
	}
	f, e := os.CreateTemp(tmpDir, "inspect-*.zip")
	if e != nil {
		failure(w, 500, "upload_failed", "无法保存上传文件")
		return
	}
	defer os.Remove(f.Name())
	_ = f.Chmod(0600)
	n, e := io.Copy(f, io.LimitReader(part, maxBackupBytes+1))
	ce := f.Close()
	if e != nil || ce != nil || n > maxBackupBytes {
		failure(w, 400, "upload_failed", "上传不完整或超过256MiB限制")
		return
	}
	out, e := inspectArchive(f.Name())
	if e != nil {
		failure(w, 400, "invalid_backup", e.Error())
		return
	}
	respond(w, 200, map[string]any{"format": out.Manifest.Format, "version": out.Manifest.Version, "createdAt": out.Manifest.CreatedAt, "siteCount": out.Manifest.SiteCount, "providerCount": out.Manifest.ProviderCount, "includesSecrets": true, "message": "校验通过。包含网关DNS凭据及证书私钥；不含被代理业务数据。使用CLI恢复到新目录，不会直接覆盖当前服务。"})
}
func restoreBackup(filename, target string) error {
	abs, e := filepath.Abs(target)
	if e != nil {
		return e
	}
	if _, e = os.Lstat(abs); e == nil {
		return errors.New("恢复目标必须是不存在的新目录，当前服务不会覆盖")
	} else if !os.IsNotExist(e) {
		return e
	}
	reader, e := zip.OpenReader(filename)
	if e != nil {
		return e
	}
	defer reader.Close()
	out, e := inspectZip(&reader.Reader)
	if e != nil {
		return e
	}
	parent := filepath.Dir(abs)
	if e = os.MkdirAll(parent, 0700); e != nil {
		return e
	}
	stage, e := os.MkdirTemp(parent, ".https-restore-*")
	if e != nil {
		return e
	}
	done := false
	defer func() {
		if !done {
			os.RemoveAll(stage)
		}
	}()
	if e = os.Chmod(stage, 0700); e != nil {
		return e
	}
	for _, f := range reader.File {
		if !strings.HasPrefix(f.Name, "caddy/") {
			continue
		}
		dest := filepath.Join(stage, filepath.FromSlash(f.Name))
		if e = os.MkdirAll(filepath.Dir(dest), 0700); e != nil {
			return e
		}
		src, e := f.Open()
		if e != nil {
			return e
		}
		destFile, e := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			src.Close()
			return e
		}
		hash := sha256.New()
		n, copyErr := io.Copy(io.MultiWriter(destFile, hash), io.LimitReader(src, maxEntryBytes+1))
		e = copyErr
		expected := out.Manifest.Files[f.Name]
		if e == nil && (n != expected.Size || hex.EncodeToString(hash.Sum(nil)) != expected.SHA256) {
			e = errors.New("提取时备份内容发生变化，恢复已取消")
		}
		src.Close()
		closeErr := destFile.Close()
		if e != nil {
			return e
		}
		if closeErr != nil {
			return closeErr
		}
	}
	out.Config.CaddyData = filepath.Join(abs, "caddy")
	out.State.CaddyData = out.Config.CaddyData
	if e = validateConfig(out.Config); e != nil {
		return fmt.Errorf("还原配置不适用当前系统：%w", e)
	}
	if e = os.MkdirAll(filepath.Join(stage, "caddy"), 0700); e != nil {
		return e
	}
	for _, s := range out.State.Sites {
		if e = validateSite(s, out.Config, out.State); e != nil {
			return fmt.Errorf("备份站点配置无效：%w", e)
		}
	}
	for _, s := range out.State.Applied {
		if e = validateSite(s, out.Config, out.State); e != nil {
			return fmt.Errorf("备份已应用站点无效：%w", e)
		}
	}
	out.State.Journal = nil
	out.State.ManagementJournal = nil
	out.State.AppliedHash = ""
	for i := range out.State.Jobs {
		if out.State.Jobs[i].State == "running" || out.State.Jobs[i].State == "queued" {
			out.State.Jobs[i].State = "failed"
			out.State.Jobs[i].Message = "备份恢复后原任务不重放"
			out.State.Jobs[i].FinishedAt = now()
		}
	}
	b, _ := json.MarshalIndent(out.Config, "", "  ")
	if e = atomicFile(filepath.Join(stage, "config.json"), b, 0600); e != nil {
		return e
	}
	if e = atomicFile(filepath.Join(stage, "master.key"), out.Key, 0600); e != nil {
		return e
	}
	db, e := sql.Open("sqlite", filepath.ToSlash(filepath.Join(stage, "state.db")))
	if e != nil {
		return e
	}
	_, e = db.Exec("CREATE TABLE state(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)")
	if e == nil {
		b, _ = json.Marshal(out.State)
		_, e = db.Exec("INSERT INTO state VALUES(1,?)", string(b))
	}
	closeErr := db.Close()
	if e != nil {
		return e
	}
	if closeErr != nil {
		return closeErr
	}
	if e = os.Chmod(filepath.Join(stage, "state.db"), 0600); e != nil {
		return e
	}
	if e = os.Rename(stage, abs); e != nil {
		return e
	}
	done = true
	fmt.Fprintln(os.Stderr, "恢复已写入新目录:", abs, "。尚未更改DNS或启动/替换服务；请按恢复教程检查配置并切换服务。")
	return nil
}
