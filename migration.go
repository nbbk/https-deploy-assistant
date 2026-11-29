package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
)

type DNSMigration struct {
	SourceMode   string          `json:"sourceMode,omitempty"`
	Foreign      json.RawMessage `json:"foreign,omitempty"`
	Token        string          `json:"token"`
	State        string          `json:"state"`
	SiteVersion  string          `json:"siteVersion"`
	CreatedAt    string          `json:"createdAt"`
	Before       []DNSRecord     `json:"before"`
	Items        []MigrationItem `json:"items,omitempty"`
	OriginalRefs []RecordRef     `json:"originalRefs,omitempty"`
}
type MigrationItem struct {
	Before []DNSRecord `json:"before"`
	After  []DNSRecord `json:"after"`
	Done   bool        `json:"done"`
	Undone bool        `json:"undone"`
}

func selectMetadata(m map[string]any, keys ...string) map[string]any {
	out := map[string]any{}
	for _, k := range keys {
		if v, ok := m[k]; ok {
			out[k] = v
		}
	}
	return out
}
func metadataTTL(m map[string]any) int {
	v := m["ttl"]
	if v == nil {
		v = m["TTL"]
	}
	n, _ := strconv.Atoi(ds(v))
	return n
}
func migrationMetadata(kind string, m map[string]any) map[string]any {
	switch kind {
	case "hetzner":
		return selectMetadata(m, "protection")
	case "porkbun":
		return selectMetadata(m, "notes")
	case "dnspod":
		return selectMetadata(m, "Line", "LineId", "Status", "Weight", "Remark")
	case "huaweicloud":
		return selectMetadata(m, "description", "line", "weight", "status", "default")
	case "volcengine":
		return selectMetadata(m, "Line", "Weight", "Remark", "Enable", "Status")
	default:
		return nil
	}
}
func normalizedRecords(in []DNSRecord) []DNSRecord {
	out := append([]DNSRecord{}, in...)
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		return a.Name+"|"+a.Type+"|"+a.ID+"|"+a.Content < b.Name+"|"+b.Type+"|"+b.ID+"|"+b.Content
	})
	return out
}
func sameDNS(a, b []DNSRecord) bool { return sameJSON(normalizedRecords(a), normalizedRecords(b)) }
func trafficRecords(in []DNSRecord) []DNSRecord {
	out := []DNSRecord{}
	for _, r := range in {
		if r.Type == "A" || r.Type == "AAAA" || r.Type == "CNAME" {
			out = append(out, r)
		}
	}
	return normalizedRecords(out)
}
func siteMigrationVersion(s Site) string {
	s.Migration = nil
	s.Certificates = nil
	s.TLSStatus = ""
	s.Status = ""
	s.LastError = ""
	s.Records = nil
	return fmt.Sprintf("%s/%s", s.UpdatedAt, configHash(mustJSON(s)))
}
func (a *App) migrationContext(ctx context.Context, s Site) (Provider, map[string]string, []DNSRecord, error) {
	p, ok := a.store.Read().Providers[s.ProviderID]
	if !ok {
		return p, nil, nil, errors.New("请先选择DNS连接并保存草稿")
	}
	c, e := a.store.Decrypt(p.Encrypted)
	if e != nil {
		return p, nil, nil, e
	}
	p, e = a.dns.ResolveZone(ctx, p, c)
	if e != nil {
		return p, c, nil, e
	}
	all := []DNSRecord{}
	for _, domain := range s.Domains {
		rs, e := a.dns.List(ctx, p, c, domain)
		if e != nil {
			return p, c, nil, e
		}
		for _, r := range rs {
			if r.Name != domain {
				return p, c, nil, errors.New("DNS响应域名不匹配")
			}
		}
		all = append(all, rs...)
	}
	return p, c, trafficRecords(all), nil
}
func migrationItems(s Site, records []DNSRecord) ([]MigrationItem, error) {
	groups := map[string][]DNSRecord{}
	keys := []string{}
	for _, r := range records {
		if r.Type == "CNAME" {
			return nil, errors.New("该域名存在CNAME；请在DNS控制台完成A/AAAA切换后再接入，本操作不会删除CNAME")
		}
		if r.ID == "" || r.TTL < 1 {
			return nil, errors.New("DNS没有返回完整记录编号或TTL，无法保留原值")
		}
		if r.Meta != nil {
			for _, key := range []string{"Line", "line"} {
				v := ds(r.Meta[key])
				if v != "" && v != "default" && v != "默认" {
					return nil, errors.New("地域/运营商线路记录请在DNS控制台迁移")
				}
			}
			for _, key := range []string{"Weight", "weight"} {
				v := ds(r.Meta[key])
				if v != "" && v != "0" && v != "1" {
					return nil, errors.New("加权记录请在DNS控制台迁移")
				}
			}
			for _, key := range []string{"Status", "status"} {
				v := strings.ToLower(ds(r.Meta[key]))
				if v != "" && v != "enable" && v != "enabled" && v != "active" && v != "normal" {
					return nil, errors.New("停用或异常状态的记录请先在DNS控制台处理")
				}
			}
		}
		key := r.Name + "|" + r.Type
		if _, ok := groups[key]; !ok {
			keys = append(keys, key)
		}
		groups[key] = append(groups[key], r)
	}
	for _, domain := range s.Domains {
		if s.IPv4 != "" && len(groups[domain+"|A"]) == 0 {
			return nil, errors.New("该域名没有已有A记录；迁入时仅填写原记录对应IP类型，新增类型请在撤回需求结束后另外配置")
		}
		if s.IPv6 != "" && len(groups[domain+"|AAAA"]) == 0 {
			return nil, errors.New("该域名没有已有AAAA记录；迁入时仅填写原记录对应IP类型")
		}
	}
	sort.Strings(keys)
	items := []MigrationItem{}
	for _, key := range keys {
		before := groups[key]
		first := before[0]
		for _, r := range before {
			if r.ID != first.ID {
				return nil, errors.New("同类型包含多个独立记录，请先在DNS控制台合并；多值RRset可直接迁入")
			}
		}
		after := first
		after.Proxied = false
		after.Content = s.IPv4
		if after.Type == "AAAA" {
			after.Content = s.IPv6
		}
		if after.Content == "" {
			return nil, errors.New("已有A/AAAA记录对应的目标IP不能为空")
		}
		items = append(items, MigrationItem{Before: before, After: []DNSRecord{after}})
	}
	if len(items) == 0 {
		return nil, errors.New("没有可迁入的已有A/AAAA记录，可直接应用站点")
	}
	return items, nil
}
func (a *App) migrationRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/sites/{id}/migration/preview", a.auth(a.previewMigration))
	m.HandleFunc("POST /api/sites/{id}/migration/confirm", a.auth(a.confirmMigration))
	m.HandleFunc("POST /api/sites/{id}/migration/undo", a.auth(a.undoMigration))
}
func (a *App) previewMigration(w http.ResponseWriter, r *http.Request) {
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	s, ok := a.store.Read().Sites[r.PathValue("id")]
	if !ok {
		failure(w, 404, "not_found", "站点不存在")
		return
	}
	if s.Migration != nil && s.Migration.State != "preview" && s.Migration.State != "undone" && s.Migration.State != "archived" {
		failure(w, 409, "migration_exists", "已有迁入记录，请继续应用或先撤回迁入")
		return
	}
	_, _, records, e := a.migrationContext(r.Context(), s)
	if e != nil {
		failure(w, 400, "dns_failed", e.Error())
		return
	}
	items, e := migrationItems(s, records)
	if e != nil {
		respond(w, 200, map[string]any{"records": records, "canMigrate": false, "message": e.Error()})
		return
	}
	migration := &DNSMigration{Token: randomID(), State: "preview", SiteVersion: siteMigrationVersion(s), CreatedAt: now(), Before: records, Items: items, OriginalRefs: s.Records}
	s.Migration = migration
	if e = a.store.Update(func(st *State) error { st.Sites[s.ID] = s; return nil }); e != nil {
		failure(w, 500, "save_failed", "预览保存失败")
		return
	}
	respond(w, 200, map[string]any{"records": records, "canMigrate": true, "message": "确认后替换以上A/AAAA为本站点IP，保留原记录用于撤回；其他记录保持不变", "token": migration.Token})
}
func (a *App) confirmMigration(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token   string `json:"token"`
		Confirm bool   `json:"confirm"`
	}
	if !body(w, r, &in) {
		return
	}
	if !in.Confirm {
		failure(w, 400, "confirm", "请确认替换已有DNS记录")
		return
	}
	if !a.lockOperation(w) {
		return
	}
	s, ok := a.store.Read().Sites[r.PathValue("id")]
	if !ok || s.Migration == nil || s.Migration.Token != in.Token {
		a.opMu.Unlock()
		failure(w, 409, "preview", "请重新预览迁入记录")
		return
	}
	p, c, current, e := a.migrationContext(r.Context(), s)
	if e == nil && s.Migration.State == "preview" {
		if s.Migration.SiteVersion != siteMigrationVersion(s) || !sameDNS(current, s.Migration.Before) {
			e = errors.New("站点或DNS记录已变化，请重新预览确认")
		} else {
			s.Migration.State = "migrating"
			e = a.persistMigration(s)
		}
	}
	if e == nil && s.Migration.State != "migrating" && s.Migration.State != "migrated" {
		e = errors.New("当前迁入已撤回或正在撤回，请重新预览")
	}
	if e == nil {
		e = a.executeMigration(r.Context(), &s, p, c, false)
	}
	if e != nil {
		a.opMu.Unlock()
		failure(w, 409, "migration_failed", e.Error())
		return
	}
	// Apply the same saved draft using the existing job path, never report TLS ready here.
	a.enqueueSiteJob(w, s, false)
}
func (a *App) persistMigration(s Site) error {
	return a.store.Update(func(st *State) error {
		cur := st.Sites[s.ID]
		cur.Migration = s.Migration
		cur.Records = s.Records
		st.Sites[s.ID] = cur
		return nil
	})
}
func (a *App) executeMigration(ctx context.Context, s *Site, p Provider, c map[string]string, undo bool) error {
	for i := range s.Migration.Items {
		item := &s.Migration.Items[i]
		want, old := item.After, item.Before
		if undo {
			want, old = item.Before, item.After
		}
		records, e := a.dns.List(ctx, p, c, want[0].Name)
		if e != nil {
			return e
		}
		actual := []DNSRecord{}
		for _, rec := range records {
			if rec.Type == want[0].Type {
				actual = append(actual, rec)
			}
		}
		if !sameDNS(actual, want) {
			if !sameDNS(actual, old) {
				return errors.New("DNS已被其他操作更改，停止覆盖；请核对云控制台")
			}
			if e = a.dns.replaceMigrationRecords(ctx, p, c, want); e != nil {
				return fmt.Errorf("DNS写入结果待核对，可重新点击继续：%w", e)
			}
		}
		// Read back also handles lost HTTP response on the next retry without duplicate writes.
		records, e = a.dns.List(ctx, p, c, want[0].Name)
		if e != nil {
			return e
		}
		actual = nil
		for _, rec := range records {
			if rec.Type == want[0].Type {
				actual = append(actual, rec)
			}
		}
		if !sameDNS(actual, want) {
			return errors.New("DNS写入后读回与目标不一致，请核对控制台后重试")
		}
		if undo {
			item.Undone = true
		} else {
			item.Done = true
			s.Records = filterRefs(s.Records, want[0].Name, want[0].Type)
			for _, rec := range want {
				s.Records = append(s.Records, RecordRef{ID: rec.ID, ProviderID: p.ID, Domain: rec.Name, Type: rec.Type, Value: rec.Content})
			}
		}
		if e = a.persistMigration(*s); e != nil {
			return e
		}
	}
	if undo {
		s.Migration.State = "undone"
		s.Records = s.Migration.OriginalRefs
	} else {
		s.Migration.State = "migrated"
	}
	return a.persistMigration(*s)
}
func (a *App) undoMigration(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Confirm bool `json:"confirm"`
	}
	if !body(w, r, &in) {
		return
	}
	if !in.Confirm {
		failure(w, 400, "confirm", "请确认撤回DNS迁入")
		return
	}
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	s, ok := a.store.Read().Sites[r.PathValue("id")]
	if !ok || s.Migration == nil || (s.Migration.State == "preview" || s.Migration.State == "archived") {
		failure(w, 400, "missing", "没有已执行的迁入可撤回")
		return
	}
	p, c, _, e := a.migrationContext(r.Context(), s)
	if e == nil {
		s.Migration.State = "undoing"
		e = a.persistMigration(s)
	}
	if e == nil {
		e = a.executeMigration(r.Context(), &s, p, c, true)
	}
	if e != nil {
		failure(w, 409, "undo_failed", e.Error())
		return
	}
	respond(w, 200, map[string]any{"ok": true, "message": "原DNS记录已恢复；网关配置保留，流量随DNS传播切回原地址"})
}
func (d *DNSClient) replaceMigrationRecords(ctx context.Context, p Provider, c map[string]string, records []DNSRecord) error {
	if len(records) == 0 {
		return errors.New("缺少DNS记录")
	}
	r := records[0]
	rr := relativeDNS(r.Name, p.Zone)
	values := []string{}
	for _, v := range records {
		values = append(values, v.Content)
	}
	if p.Type == "route53" {
		return d.awsChange(ctx, p, c, "UPSERT", awsRR{Name: r.Name + ".", Type: r.Type, TTL: r.TTL, Values: values})
	}
	if p.Type == "cloudflare" {
		payload := selectMetadata(r.Meta, "comment", "tags", "settings")
		payload["type"] = r.Type
		payload["name"] = r.Name
		payload["content"] = r.Content
		payload["ttl"] = r.TTL
		payload["proxied"] = r.Proxied
		return d.cf(ctx, "PUT", "/zones/"+url.PathEscape(p.ZoneID)+"/dns_records/"+url.PathEscape(r.ID), c["apiToken"], payload, nil)
	}
	if p.Type == "alidns" {
		params := map[string]string{"RecordId": r.ID, "RR": rr, "Type": r.Type, "Value": r.Content, "TTL": strconv.Itoa(r.TTL)}
		if line := ds(r.Meta["Line"]); line != "" {
			params["Line"] = line
		}
		return d.ali(ctx, "UpdateDomainRecord", c, params, nil)
	}
	method, path := "PUT", ""
	var payload any
	switch p.Type {
	case "digitalocean":
		path = "/domains/" + url.PathEscape(p.Zone) + "/records/" + url.PathEscape(r.ID)
		payload = map[string]any{"name": rr, "type": r.Type, "data": r.Content, "ttl": r.TTL}
	case "godaddy":
		path = "/domains/" + url.PathEscape(p.Zone) + "/records/" + r.Type + "/" + url.PathEscape(rr)
		list := []any{}
		for _, v := range records {
			list = append(list, map[string]any{"data": v.Content, "ttl": v.TTL})
		}
		payload = list
	case "porkbun":
		method = "POST"
		path = "/dns/edit/" + url.PathEscape(p.Zone) + "/" + url.PathEscape(r.ID)
		if rr == "@" {
			rr = ""
		}
		payload = map[string]any{"name": rr, "type": r.Type, "content": r.Content, "ttl": strconv.Itoa(r.TTL)}
		if notes, ok := r.Meta["notes"]; ok {
			dm(payload)["notes"] = notes
		}
	case "hetzner":
		method = "POST"
		path = "/zones/" + url.PathEscape(p.ZoneID) + "/rrsets/" + url.PathEscape(rr) + "/" + r.Type + "/actions/set_records"
		list := []any{}
		for _, v := range records {
			record := map[string]any{"value": v.Content}
			if comment, ok := v.Meta["comment"]; ok {
				record["comment"] = comment
			}
			list = append(list, record)
		}
		payload = map[string]any{"records": list}
	case "huaweicloud":
		path = "/v2/zones/" + url.PathEscape(p.ZoneID) + "/recordsets/" + url.PathEscape(r.ID)
		payload = map[string]any{"name": r.Name + ".", "type": r.Type, "ttl": r.TTL, "records": values}
		if v, ok := r.Meta["description"]; ok {
			dm(payload)["description"] = v
		}
	case "dnspod":
		method = "POST"
		path = "/ModifyRecord"
		id, _ := strconv.ParseUint(r.ID, 10, 64)
		payload = map[string]any{"Domain": p.Zone, "SubDomain": rr, "RecordId": id, "RecordType": r.Type, "RecordLine": ds(r.Meta["Line"]), "Value": r.Content, "TTL": r.TTL}
		if ds(r.Meta["Line"]) == "" {
			dm(payload)["RecordLine"] = "默认"
		}
		if v, ok := r.Meta["LineId"]; ok {
			dm(payload)["RecordLineId"] = v
		}
		if v, ok := r.Meta["Weight"]; ok {
			dm(payload)["Weight"] = v
		}
	case "volcengine":
		method = "POST"
		path = "/?Action=UpdateRecord&Version=2018-08-01"
		z, _ := strconv.ParseInt(p.ZoneID, 10, 64)
		payload = map[string]any{"ZID": z, "RecordID": r.ID, "Host": rr, "Type": r.Type, "Value": r.Content, "TTL": r.TTL}
		for _, key := range []string{"Line", "Weight", "Remark"} {
			if v, ok := r.Meta[key]; ok {
				dm(payload)[key] = v
			}
		}
	default:
		return errors.New("此服务商暂不支持迁入")
	}
	out, e := d.extraRequest(ctx, p, c, method, path, payload)
	if e == nil && p.Type == "hetzner" {
		e = d.waitHetznerAction(ctx, p, c, dm(dm(out)["action"]))
	}
	return e
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }
