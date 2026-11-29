package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

func (c *CaddyClient) renewCapability(ctx context.Context) bool {
	req, e := http.NewRequestWithContext(ctx, "GET", c.endpoint+"/https-assistant/renew", nil)
	if e != nil {
		return false
	}
	res, e := c.client.Do(req)
	if e != nil {
		return false
	}
	defer res.Body.Close()
	var v struct {
		Version    int  `json:"version"`
		ForceRenew bool `json:"forceRenew"`
	}
	return res.StatusCode == 200 && json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&v) == nil && v.Version == 1 && v.ForceRenew
}
func (c *CaddyClient) renew(ctx context.Context, domain string) error {
	req, e := http.NewRequestWithContext(ctx, "POST", c.endpoint+"/https-assistant/renew", bytes.NewReader(mustJSON(map[string]string{"domain": domain})))
	if e != nil {
		return e
	}
	req.Header.Set("Content-Type", "application/json")
	client := *c.client
	client.Timeout = 190 * time.Second
	res, e := client.Do(req)
	if e != nil {
		return errors.New("续期结果未确认，请刷新证书检查；当前缓存证书未主动删除")
	}
	defer res.Body.Close()
	var result struct {
		OK        bool   `json:"ok"`
		Domain    string `json:"domain"`
		Serial    string `json:"serial"`
		ExpiresAt string `json:"expiresAt"`
	}
	if res.StatusCode == 404 {
		return errors.New("当前Caddy没有手动续期接口，请升级增强版；自动续期保持不变")
	}
	if res.StatusCode != 200 {
		return fmt.Errorf("提前续期未完成（HTTP %d），旧证书仍保留；请查看Caddy证书日志后重试", res.StatusCode)
	}
	if json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&result) != nil || !result.OK || result.Domain != domain || result.Serial == "" {
		return errors.New("续期响应不完整，请刷新检查实际证书")
	}
	expires, e := time.Parse(time.RFC3339, result.ExpiresAt)
	if e != nil || !expires.After(time.Now()) {
		return errors.New("续期响应有效期无效，请检查实际证书")
	}
	return nil
}
func (a *App) renewCertificate(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SiteID string `json:"siteId"`
		Domain string `json:"domain"`
	}
	if !body(w, r, &in) {
		return
	}
	if !a.lockOperation(w) {
		return
	}
	s, ok := a.store.Read().Applied[in.SiteID]
	contains := false
	for _, d := range s.Domains {
		if d == in.Domain {
			contains = true
		}
	}
	if !ok || !s.Enabled || !contains {
		a.opMu.Unlock()
		failure(w, 400, "not_active", "请选择当前已应用并启用的站点域名")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	capable := a.caddy.renewCapability(ctx)
	cancel()
	if !capable {
		a.opMu.Unlock()
		failure(w, 409, "not_supported", "当前Caddy不支持手动提前续期，请升级增强版；自动续期不受影响")
		return
	}
	job := Job{ID: randomID(), SiteID: s.ID, State: "queued", Stage: "renew", Message: "正在准备提前续期；现有证书继续服务", CreatedAt: now()}
	if e := a.store.Update(func(st *State) error {
		st.Jobs = append(st.Jobs, job)
		if len(st.Jobs) > 100 {
			st.Jobs = st.Jobs[len(st.Jobs)-100:]
		}
		return nil
	}); e != nil {
		a.opMu.Unlock()
		failure(w, 500, "save_failed", "续期任务创建失败")
		return
	}
	go func() {
		defer a.opMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 195*time.Second)
		defer cancel()
		a.updateJob(job.ID, "running", "renew", "正在向证书机构申请新证书，原证书继续服务")
		e := a.reconcile(ctx)
		if e == nil {
			e = a.caddy.renew(ctx, in.Domain)
		}
		if e != nil {
			a.updateJob(job.ID, "failed", "renew", e.Error())
			return
		}
		a.updateJob(job.ID, "running", "check", "新证书已加载，正在刷新域名证书检查")
		s.Status = "applied"
		a.checkSiteResult(ctx, s)
		a.updateJob(job.ID, "succeeded", "done", "新证书已签发并加载，自动续期保持开启；公网检查结果可在证书列表查看")
	}()
	respond(w, 202, job)
}
