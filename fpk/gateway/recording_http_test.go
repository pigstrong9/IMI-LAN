package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newTestRecordingService(t *testing.T, c *fakeController, settings recordingSettings) (*recordingService, *recordingManager, string, dirCandidate, *http.ServeMux) {
	t.Helper()
	mgr, cand := newTestManager(t, c, settings)
	cfg := filepath.Join(t.TempDir(), "recording.json")
	if err := saveRecordingSettings(cfg, settings); err != nil {
		t.Fatal(err)
	}
	svc := &recordingService{
		mgr:             mgr,
		configPath:      cfg,
		candidates:      []dirCandidate{cand},
		settings:        settings,
		ffmpegAvailable: true,
		ffmpegVersion:   "ffmpeg version test",
	}
	mux := http.NewServeMux()
	svc.register(mux)
	return svc, mgr, cfg, cand, mux
}

func doReq(mux *http.ServeMux, method, target string, body string, headers map[string]string) *httptest.ResponseRecorder {
	var rd *strings.Reader
	if body != "" || method == http.MethodPut {
		rd = strings.NewReader(body)
	} else {
		rd = strings.NewReader("")
	}
	req := httptest.NewRequest(method, target, rd)
	for k, v := range headers {
		if k == "Host" {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestRecordingRoutesMethodNotAllowed(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, _, _, _, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))

	rec := doReq(mux, http.MethodPost, "/recording/status", "", nil)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST status code=%d", rec.Code)
	}
	rec = doReq(mux, http.MethodGet, "/recording/settings", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET settings code=%d body=%s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["segment_secs"].(float64) != 300 {
		t.Fatalf("unexpected settings: %v", body)
	}
	rec = doReq(mux, http.MethodPost, "/recording/settings", "{}", map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST settings code=%d", rec.Code)
	}
}

func TestRecordingSettingsPutValidatesAndPersists(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	svc, mgr, cfg, _, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	before, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatal(err)
	}

	// invalid value -> 400 and config unchanged
	rec := doReq(mux, http.MethodPut, "/recording/settings", `{"segment_secs":10}`, map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid segment code=%d body=%s", rec.Code, rec.Body.String())
	}
	after, _ := os.ReadFile(cfg)
	if !bytes.Equal(before, after) {
		t.Fatal("config changed on invalid PUT")
	}

	// unknown field -> 400
	rec = doReq(mux, http.MethodPut, "/recording/settings", `{"bogus":1}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown field code=%d", rec.Code)
	}
	// trailing JSON -> 400
	rec = doReq(mux, http.MethodPut, "/recording/settings", `{"enabled":true}{"x":1}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("trailing json code=%d", rec.Code)
	}

	// valid partial update with camera as bool
	rec = doReq(mux, http.MethodPut, "/recording/settings", `{"retention_days":14,"cameras":{"cam_1":false,"cam_2":true}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid PUT code=%d body=%s", rec.Code, rec.Body.String())
	}
	saved, err := loadRecordingSettings(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if saved.RetentionDays != 14 || saved.Cameras["cam_1"].Enabled || !saved.Cameras["cam_2"].Enabled {
		t.Fatalf("persisted settings mismatch: %+v", saved)
	}
	// manager applied: cam_1 disabled -> state disabled
	waitCam(t, mgr, "cam_1", func(s cameraStatus) bool { return s.State == stateDisabled })

	// update with object form too
	rec = doReq(mux, http.MethodPut, "/recording/settings", `{"cameras":{"cam_1":{"enabled":true}}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("object camera PUT code=%d body=%s", rec.Code, rec.Body.String())
	}
	waitCam(t, mgr, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	if svc.currentSettings().RetentionDays != 14 {
		t.Fatal("retention should stay 14 after partial update")
	}
}

func TestRecordingSettingsPutPartialCameraUpdate(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	settings := enabledSettings("cam_1")
	settings.Cameras["cam_1"] = cameraSetting{Enabled: true, Label: "入口", Folder: "入口"}
	svc, _, cfg, _, mux := newTestRecordingService(t, c, settings)
	rec := doReq(mux, http.MethodPut, "/recording/settings", `{"cameras":{"cam_1":{"audio":true}}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("audio-only PUT code=%d body=%s", rec.Code, rec.Body.String())
	}
	saved, err := loadRecordingSettings(cfg)
	if err != nil {
		t.Fatal(err)
	}
	cs := saved.Cameras["cam_1"]
	if !cs.Enabled || !cs.Audio || cs.Label != "入口" || cs.Folder != "入口" {
		t.Fatalf("audio-only update clobbered camera settings: %+v", cs)
	}
	// 省略 enabled 的对象形式不得把摄像头关掉
	rec = doReq(mux, http.MethodPut, "/recording/settings", `{"cameras":{"cam_1":{"label":"入口","audio":false}}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("partial object PUT code=%d body=%s", rec.Code, rec.Body.String())
	}
	saved, _ = loadRecordingSettings(cfg)
	cs = saved.Cameras["cam_1"]
	if !cs.Enabled || cs.Audio || cs.Label != "入口" || cs.Folder != "入口" {
		t.Fatalf("omitted enabled must keep camera on: %+v", cs)
	}
	// 旧布尔写法继续兼容
	rec = doReq(mux, http.MethodPut, "/recording/settings", `{"cameras":{"cam_1":true}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("bool PUT code=%d body=%s", rec.Code, rec.Body.String())
	}
	saved, _ = loadRecordingSettings(cfg)
	if !saved.Cameras["cam_1"].Enabled || saved.Cameras["cam_1"].Audio {
		t.Fatalf("bool update mismatch: %+v", saved.Cameras["cam_1"])
	}
	// 状态接口的音频能力位跟随 ffmpeg 可用性
	rec = doReq(mux, http.MethodGet, "/recording/status", "", nil)
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["audio_supported"] != true {
		t.Fatalf("audio_supported=%v want true", body["audio_supported"])
	}
	svc.ffmpegAvailable = false
	rec = doReq(mux, http.MethodGet, "/recording/status", "", nil)
	body = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["audio_supported"] != false {
		t.Fatalf("audio_supported=%v want false when ffmpeg unavailable", body["audio_supported"])
	}
}

func TestRecordingSettingsPutRejectsCrossOrigin(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, _, _, _, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	rec := doReq(mux, http.MethodPut, "/recording/settings", `{"retention_days":3}`, map[string]string{
		"Origin": "http://evil.example",
		"Host":   "192.168.2.2:1984",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin PUT code=%d", rec.Code)
	}
	// same-origin passes
	rec = doReq(mux, http.MethodPut, "/recording/settings", `{"retention_days":3}`, map[string]string{
		"Origin": "http://192.168.2.2:1984",
		"Host":   "192.168.2.2:1984",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("same-origin PUT code=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestRecordingSettingsRejectsDirOutsideCandidates(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	svc, _, cfg, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	before, _ := os.ReadFile(cfg)
	other := t.TempDir()
	body, _ := json.Marshal(map[string]any{"dir": other})
	rec := doReq(mux, http.MethodPut, "/recording/settings", string(body), nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("outside dir code=%d body=%s", rec.Code, rec.Body.String())
	}
	after, _ := os.ReadFile(cfg)
	if !bytes.Equal(before, after) {
		t.Fatal("config changed on rejected dir")
	}
	// valid candidate accepted
	body, _ = json.Marshal(map[string]any{"dir": cand.Path})
	rec = doReq(mux, http.MethodPut, "/recording/settings", string(body), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("candidate dir code=%d body=%s", rec.Code, rec.Body.String())
	}
	if svc.currentSettings().Dir == "" {
		t.Fatal("dir should be saved")
	}
}

// V-04 回归：授权目录被撤销导致当前 dir 失效后，PATCH 不带 dir 的写操作
// （如关闭录像）不应被目录目标校验拦下；manager 会自行处理失效目录。
func TestSettingsPutCanDisableWhenDirInvalid(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	st := enabledSettings("cam_1")
	st.Dir = filepath.Join(t.TempDir(), "revoked") // 不在候选集合中，模拟授权被撤销
	svc, _, _, _, mux := newTestRecordingService(t, c, st)

	body, _ := json.Marshal(map[string]any{"enabled": false})
	rec := doReq(mux, http.MethodPut, "/recording/settings", string(body), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("disable with invalid dir code=%d body=%s", rec.Code, rec.Body.String())
	}
	if svc.currentSettings().Enabled {
		t.Fatal("enabled should be false after disable")
	}
	// 显式携带非法 dir 仍应被拒绝（校验未整体移除）
	body, _ = json.Marshal(map[string]any{"dir": filepath.Join(t.TempDir(), "still-invalid")})
	rec = doReq(mux, http.MethodPut, "/recording/settings", string(body), nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("explicit invalid dir code=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestRecordingFileRangeAndDisposition(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, _, _, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	name := "20261220-230000.mp4"
	data := []byte("0123456789")
	if err := os.MkdirAll(filepath.Join(cand.Path, "cam_1"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cand.Path, "cam_1", name), data, 0o640); err != nil {
		t.Fatal(err)
	}

	rec := doReq(mux, http.MethodGet, "/recording/file?camera=cam_1&name="+name, "", map[string]string{"Range": "bytes=0-3"})
	if rec.Code != http.StatusPartialContent {
		t.Fatalf("range code=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Body.String() != "0123" {
		t.Fatalf("range body=%q", rec.Body.String())
	}
	if cr := rec.Header().Get("Content-Range"); cr != "bytes 0-3/10" {
		t.Fatalf("Content-Range=%q", cr)
	}
	if cd := rec.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment;") {
		t.Fatalf("attachment disposition=%q", cd)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("content-type=%q", ct)
	}

	rec = doReq(mux, http.MethodGet, "/recording/file?camera=cam_1&name="+name+"&inline=1", "", nil)
	if rec.Code != http.StatusOK || !strings.HasPrefix(rec.Header().Get("Content-Disposition"), "inline;") {
		t.Fatalf("inline code=%d cd=%q", rec.Code, rec.Header().Get("Content-Disposition"))
	}
}

func TestRecordingFileTraversalRejected(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, _, _, _, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	cases := []string{
		"/recording/file?camera=cam_1&name=../secret.mp4",
		"/recording/file?camera=..&name=20261220-230000.mp4",
		"/recording/file?camera=cam_1&name=a/b.mp4",
		"/recording/file?camera=.hidden&name=20261220-230000.mp4",
	}
	for _, u := range cases {
		rec := doReq(mux, http.MethodGet, u, "", nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s -> code=%d body=%s", u, rec.Code, rec.Body.String())
		}
	}
	rec := doReq(mux, http.MethodGet, "/recording/file?camera=cam_1&name=20261220-230000.mp4", "", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing file code=%d", rec.Code)
	}
}

func TestRecordingDeleteActiveFileConflict(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, mgr, _, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	waitCam(t, mgr, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	camDir := filepath.Join(cand.Path, "cam_1")
	now := time.Now()
	activeName := now.Format("20060102-150405") + ".mp4"
	oldName := now.Add(-5*time.Minute).Format("20060102-150405") + ".mp4"
	if err := os.WriteFile(filepath.Join(camDir, oldName), []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	time.Sleep(15 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(camDir, activeName), []byte("active"), 0o640); err != nil {
		t.Fatal(err)
	}

	rec := doReq(mux, http.MethodDelete, "/recording/file?camera=cam_1&name="+activeName, "", nil)
	if rec.Code != http.StatusConflict {
		t.Fatalf("active delete code=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(mux, http.MethodDelete, "/recording/file?camera=cam_1&name="+oldName, "", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("old delete code=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(camDir, oldName)); !os.IsNotExist(err) {
		t.Fatalf("old file still exists: %v", err)
	}
	// cross-origin delete rejected
	rec = doReq(mux, http.MethodDelete, "/recording/file?camera=cam_1&name="+activeName, "", map[string]string{"Origin": "http://evil.example", "Host": "nas:1984"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin delete code=%d", rec.Code)
	}
}

func TestRecordingFilesSummaryAndDuration(t *testing.T) {
	c := newFakeController(map[string]string{
		"cam_1": "xiaomi://u:p@192.0.2.1",
		"cam_2": "xiaomi://u:p@192.0.2.2",
	})
	_, _, _, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	camDir := filepath.Join(cand.Path, "cam_1")
	if err := os.MkdirAll(camDir, 0o750); err != nil {
		t.Fatal(err)
	}
	var totalBytes int64
	for name, secs := range map[string]int{
		"20261220-230000.mp4": 300,
		"20261220-230500.mp4": 120, // 与相邻起点差 300 不同，证明时长来自真实 mvhd
		"20261219-100000.mp4": 300,
	} {
		data := buildTestMP4(secs)
		totalBytes += int64(len(data))
		if err := os.WriteFile(filepath.Join(camDir, name), data, 0o640); err != nil {
			t.Fatal(err)
		}
	}
	rec := doReq(mux, http.MethodGet, "/recording/files?camera=cam_1", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("files code=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Camera string              `json:"camera"`
		Files  []recordingFileJSON `json:"files"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Camera != "cam_1" || len(resp.Files) != 3 {
		t.Fatalf("unexpected files: %+v", resp)
	}
	if resp.Files[0].Name != "20261220-230500.mp4" || resp.Files[0].Duration == nil || *resp.Files[0].Duration != 120 {
		t.Fatalf("newest file should carry actual duration 120: %+v", resp.Files[0])
	}
	if resp.Files[1].Name != "20261220-230000.mp4" || resp.Files[1].Duration == nil || *resp.Files[1].Duration != 300 {
		t.Fatalf("older file should carry actual duration 300: %+v", resp.Files[1])
	}
	// date filter
	rec = doReq(mux, http.MethodGet, "/recording/files?camera=cam_1&date=20261219", "", nil)
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if len(resp.Files) != 1 || resp.Files[0].Name != "20261219-100000.mp4" {
		t.Fatalf("date filter failed: %+v", resp.Files)
	}
	rec = doReq(mux, http.MethodGet, "/recording/files?camera=cam_1&date=bad", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad date code=%d", rec.Code)
	}
	// unknown camera -> 404
	rec = doReq(mux, http.MethodGet, "/recording/files?camera=cam_unknown", "", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown camera code=%d", rec.Code)
	}
	// summary
	rec = doReq(mux, http.MethodGet, "/recording/files", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("summary code=%d", rec.Code)
	}
	var sum struct {
		Cameras []struct {
			Name  string `json:"name"`
			Count int    `json:"count"`
			Bytes int64  `json:"bytes"`
		} `json:"cameras"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &sum); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, s := range sum.Cameras {
		if s.Name == "cam_1" {
			found = true
			if s.Count != 3 || s.Bytes != totalBytes {
				t.Fatalf("summary cam_1 mismatch: %+v want bytes=%d", s, totalBytes)
			}
		}
	}
	if !found {
		t.Fatalf("summary missing cam_1: %+v", sum)
	}
}

func TestBuildRecordingFilesUsesActualDuration(t *testing.T) {
	// 分片时长只取实测真实时长（mvhd），不再按相邻起点差 + 当前设置阈值猜测。
	parse := func(s string) time.Time {
		tm, ok := parseSegmentStart(s, time.Local)
		if !ok {
			t.Fatalf("bad name %q", s)
		}
		return tm
	}
	segs := []recordingSegment{
		{Name: "20261221-080000.mp4", Start: parse("20261221-080000.mp4"), DurationSec: 60},
		{Name: "20261220-230500.mp4", Start: parse("20261220-230500.mp4"), DurationSec: 300},
		{Name: "20261220-230000.mp4", Start: parse("20261220-230000.mp4"), DurationSec: 300},
	}
	out := buildRecordingFiles(segs)
	if len(out) != 3 {
		t.Fatalf("want 3 files, got %d", len(out))
	}
	// 最新分片同样输出真实时长
	if out[0].Duration == nil || *out[0].Duration != 60 || out[0].Gap {
		t.Fatalf("newest actual duration mismatch: %+v", out[0])
	}
	// 23:05 段真实 300s，结束后到次日 08:00 有缺口 -> duration 仍为 300 且标记 gap
	if out[1].Duration == nil || *out[1].Duration != 300 || !out[1].Gap {
		t.Fatalf("segment before long gap must keep actual duration and set gap: %+v", out[1])
	}
	// 23:00 段真实 300s，正好接上 23:05 -> 无缺口
	if out[2].Duration == nil || *out[2].Duration != 300 || out[2].Gap {
		t.Fatalf("continuous segment mismatch: %+v", out[2])
	}

	// 60s 分片中途中断 130s：旧实现会把 130s 相邻起点差当 duration；现在应保持真实 60s 并标 gap
	shortGap := []recordingSegment{
		{Name: "20261220-100210.mp4", Start: parse("20261220-100210.mp4"), DurationSec: 60},
		{Name: "20261220-100000.mp4", Start: parse("20261220-100000.mp4"), DurationSec: 60},
	}
	sg := buildRecordingFiles(shortGap)
	if sg[1].Duration == nil || *sg[1].Duration != 60 || !sg[1].Gap {
		t.Fatalf("130s interruption after 60s segment must keep duration=60 with gap: %+v", sg[1])
	}
	if sg[0].Duration == nil || *sg[0].Duration != 60 {
		t.Fatalf("newest segment must keep actual duration 60: %+v", sg[0])
	}

	// 历史不同分片时长（调短/调长设置前录制）各自按真实时长输出，与当前设置无关
	hist := []recordingSegment{
		{Name: "20261220-123000.mp4", Start: parse("20261220-123000.mp4"), DurationSec: 1800},
		{Name: "20261220-120000.mp4", Start: parse("20261220-120000.mp4"), DurationSec: 1800},
	}
	ho := buildRecordingFiles(hist)
	if ho[0].Duration == nil || *ho[0].Duration != 1800 || ho[0].Gap {
		t.Fatalf("historical 1800s segment must keep duration: %+v", ho[0])
	}
	if ho[1].Duration == nil || *ho[1].Duration != 1800 || ho[1].Gap {
		t.Fatalf("historical 1800s segment #2 mismatch: %+v", ho[1])
	}

	// 探测不到时长（活动分片/损坏文件）：不得再用相邻起点差推算 duration
	unknown := []recordingSegment{
		{Name: "20261220-120100.mp4", Start: parse("20261220-120100.mp4")},
		{Name: "20261220-120000.mp4", Start: parse("20261220-120000.mp4")},
	}
	uo := buildRecordingFiles(unknown)
	for _, f := range uo {
		if f.Duration != nil {
			t.Fatalf("unknown duration must not be inferred from neighbor starts: %+v", f)
		}
	}
}

func TestRecordingStatusShape(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, mgr, _, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	waitCam(t, mgr, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	rec := doReq(mux, http.MethodGet, "/recording/status", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status code=%d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"available", "ffmpeg_version", "enabled", "dir", "dirs", "dir_writable", "free_bytes", "total_bytes", "usage_bytes", "disk_low", "cameras"} {
		if _, ok := body[key]; !ok {
			t.Fatalf("status missing %q: %v", key, body)
		}
	}
	if body["enabled"] != true {
		t.Fatalf("enabled=%v", body["enabled"])
	}
	dirs := body["dirs"].([]any)
	if len(dirs) != 1 || dirs[0].(map[string]any)["label"] != "应用文件 · 录像" {
		t.Fatalf("dirs=%v", dirs)
	}
	if !pathEqual(body["dir"].(string), cand.Path) {
		t.Fatalf("dir=%v want %s", body["dir"], cand.Path)
	}
	cams := body["cameras"].([]any)
	if len(cams) != 1 || cams[0].(map[string]any)["state"] != stateRecording {
		t.Fatalf("cameras=%v", cams)
	}
}
