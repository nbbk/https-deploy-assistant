package main

import (
	"net/http"
	"os"
	"runtime"
	"strings"
)

// This verifies installed configuration, not the effective state of a running
// journald process. No privileged command or system configuration mutation occurs.
func journalTemplateConfigured(readFile func(string) ([]byte, error)) bool {
	raw, err := readFile("/etc/systemd/journald@https-assistant.conf")
	if err != nil {
		return false
	}
	section := ""
	values := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			section = line
			continue
		}
		if section != "[Journal]" || line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if key, value, ok := strings.Cut(line, "="); ok {
			values[strings.TrimSpace(key)] = strings.TrimSpace(value)
		}
	}
	for key, value := range map[string]string{"Storage": "persistent", "SystemMaxUse": "100M", "SystemKeepFree": "1G", "RuntimeMaxUse": "32M", "MaxRetentionSec": "7day"} {
		if values[key] != value {
			return false
		}
	}
	return true
}

func (a *App) loggingStatus(w http.ResponseWriter, r *http.Request) {
	verified := runtime.GOOS == "linux" && journalTemplateConfigured(os.ReadFile)
	message := "标准安装模板为100MiB、7天；当前环境未核对到该配置，请按运营教程检查系统日志设置。"
	if verified {
		message = "已核对已安装的独立日志配置为100MiB、7天；运行中服务的生效状态请按运营教程检查。"
	}
	respond(w, 200, map[string]any{
		"mode": "selfhost", "systemLogMaxBytes": 104857600,
		"systemLogRetentionDays": 7, "systemLogKeepFreeBytes": 1073741824,
		"runtimeLogMaxBytes": 33554432, "taskLimit": 100,
		"taskCount": len(a.store.Read().Jobs), "detailedPlatformLogs": false,
		"verified": verified, "verificationScope": "installed-config-only",
		"message": message,
	})
}

func (a *App) clearFinishedJobs(w http.ResponseWriter, r *http.Request) {
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	removed := 0
	err := a.store.Update(func(s *State) error {
		kept := make([]Job, 0, len(s.Jobs))
		for _, job := range s.Jobs {
			switch job.State {
			case "succeeded", "failed", "cancelled":
				removed++
			default:
				kept = append(kept, job)
			}
		}
		s.Jobs = kept
		return nil
	})
	if err != nil {
		failure(w, 500, "clear_failed", "任务记录清理失败，请检查磁盘状态")
		return
	}
	respond(w, 200, map[string]any{"ok": true, "removed": removed, "remaining": len(a.store.Read().Jobs)})
}
