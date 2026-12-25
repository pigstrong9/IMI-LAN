package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func newTestUIPreferences(t *testing.T) (*uiPreferencesService, *http.ServeMux, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ui-settings.json")
	svc := newUIPreferencesService(path)
	mux := http.NewServeMux()
	svc.register(mux)
	return svc, mux, path
}

func doUIPrefReq(mux *http.ServeMux, method, body, origin string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "/ui/preferences", strings.NewReader(body))
	req.Host = "nas:1984"
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func decodeUIPref(t *testing.T, rec *httptest.ResponseRecorder) uiPreferencesResponse {
	t.Helper()
	var got uiPreferencesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode %q: %v", rec.Body.String(), err)
	}
	return got
}

func TestUIPreferencesUnconfiguredThenPut(t *testing.T) {
	_, mux, path := newTestUIPreferences(t)

	rec := doUIPrefReq(mux, http.MethodGet, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d", rec.Code)
	}
	got := decodeUIPref(t, rec)
	if got.Configured || len(got.CameraOrder) != 0 {
		t.Fatalf("initial GET = %+v, want configured=false and empty order", got)
	}

	order := []string{"cam_2002", "cam_1001", "cam_3003"}
	body, _ := json.Marshal(map[string]any{"camera_order": order})
	rec = doUIPrefReq(mux, http.MethodPut, string(body), "http://nas:1984")
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d, body = %s", rec.Code, rec.Body.String())
	}
	got = decodeUIPref(t, rec)
	if !got.Configured || !reflect.DeepEqual(got.CameraOrder, order) {
		t.Fatalf("PUT response = %+v, want configured=true order=%v", got, order)
	}

	// 落盘且重启服务后仍然是同一份顺序（模拟另一台设备/网关重启）。
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("preferences file missing: %v", err)
	}
	reloaded := newUIPreferencesService(path)
	rec = doUIPrefReq(reloaded.newMux(), http.MethodGet, "", "")
	if got := decodeUIPref(t, rec); !got.Configured || !reflect.DeepEqual(got.CameraOrder, order) {
		t.Fatalf("reloaded GET = %+v, want configured=true order=%v", got, order)
	}
}

func (s *uiPreferencesService) newMux() *http.ServeMux {
	mux := http.NewServeMux()
	s.register(mux)
	return mux
}

func TestUIPreferencesRejectsInvalidPut(t *testing.T) {
	_, mux, path := newTestUIPreferences(t)
	cases := []struct {
		name, body, origin string
		want               int
	}{
		{"cross origin", `{"camera_order":["cam_1"]}`, "http://evil.example", http.StatusForbidden},
		{"empty body", ``, "", http.StatusBadRequest},
		{"missing field", `{}`, "", http.StatusBadRequest},
		{"unknown field", `{"camera_order":[],"extra":1}`, "", http.StatusBadRequest},
		{"bad json", `{"camera_order":}`, "", http.StatusBadRequest},
		{"two objects", `{"camera_order":[]}{"x":1}`, "", http.StatusBadRequest},
		{"illegal stream name", `{"camera_order":["../etc/passwd"]}`, "", http.StatusBadRequest},
		{"hidden stream name", `{"camera_order":[".hidden"]}`, "", http.StatusBadRequest},
		{"duplicate name", `{"camera_order":["cam_1","cam_1"]}`, "", http.StatusBadRequest},
		{"wrong type", `{"camera_order":"cam_1"}`, "", http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doUIPrefReq(mux, http.MethodPut, tc.body, tc.origin)
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d (body=%s)", rec.Code, tc.want, rec.Body.String())
			}
		})
	}
	// 所有非法写入都不应创建配置文件。
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("preferences file should not exist after invalid PUTs, err=%v", err)
	}
}

func TestUIPreferencesExplicitEmptyAndMethods(t *testing.T) {
	_, mux, _ := newTestUIPreferences(t)
	rec := doUIPrefReq(mux, http.MethodPut, `{"camera_order":["cam_1"]}`, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("first PUT = %d", rec.Code)
	}
	rec = doUIPrefReq(mux, http.MethodPut, `{"camera_order":[]}`, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("clear PUT = %d", rec.Code)
	}
	got := decodeUIPref(t, rec)
	if !got.Configured || len(got.CameraOrder) != 0 {
		t.Fatalf("clear response = %+v, want configured=true and empty order", got)
	}
	rec = doUIPrefReq(mux, http.MethodDelete, "", "")
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("DELETE status = %d, want 405", rec.Code)
	}
}

func TestUIPreferencesCorruptFileBacksUp(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ui-settings.json")
	if err := os.WriteFile(path, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	svc := newUIPreferencesService(path)
	got := decodeUIPref(t, doUIPrefReq(svc.newMux(), http.MethodGet, "", ""))
	if got.Configured || len(got.CameraOrder) != 0 {
		t.Fatalf("corrupt file GET = %+v, want unconfigured default", got)
	}
	matches, _ := filepath.Glob(path + ".bad.*")
	if len(matches) != 1 {
		t.Fatalf("expected corrupt backup, got %v", matches)
	}
}

func TestUIPreferencesNormalize(t *testing.T) {
	in := []string{"cam_1", "cam_1", "bad/name", "cam_2", "", ".hidden", "门口 摄像头", "a\x01b"}
	got := normalizeCameraOrder(in)
	want := []string{"cam_1", "cam_2", "门口 摄像头"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("normalize = %v, want %v", got, want)
	}
}

func TestUIPreferencesAllowsCustomStreamNames(t *testing.T) {
	_, mux, _ := newTestUIPreferences(t)
	order := []string{"门口 摄像头", "cam_1001", "客厅-2"}
	body, _ := json.Marshal(map[string]any{"camera_order": order})
	rec := doUIPrefReq(mux, http.MethodPut, string(body), "")
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeUIPref(t, rec); !reflect.DeepEqual(got.CameraOrder, order) {
		t.Fatalf("custom names roundtrip = %+v, want %v", got, order)
	}
}

func TestUIPreferencesOnlyIfUnconfiguredFirstWriterWins(t *testing.T) {
	_, mux, path := newTestUIPreferences(t)

	// 端 A 首次上报：服务端未配置 → 生效并返回 A 的顺序。
	recA := doUIPrefReq(mux, http.MethodPut,
		`{"camera_order":["cam_2","cam_1"],"only_if_unconfigured":true}`, "")
	if recA.Code != http.StatusOK {
		t.Fatalf("first conditional PUT = %d", recA.Code)
	}
	if got := decodeUIPref(t, recA); !got.Configured || !reflect.DeepEqual(got.CameraOrder, []string{"cam_2", "cam_1"}) {
		t.Fatalf("first conditional PUT response = %+v", got)
	}

	// 端 B 稍后也以为自己未配置：不得覆盖已生效顺序，而是拿到服务端顺序。
	recB := doUIPrefReq(mux, http.MethodPut,
		`{"camera_order":["cam_9"],"only_if_unconfigured":true}`, "")
	if recB.Code != http.StatusOK {
		t.Fatalf("second conditional PUT = %d", recB.Code)
	}
	if got := decodeUIPref(t, recB); !got.Configured || !reflect.DeepEqual(got.CameraOrder, []string{"cam_2", "cam_1"}) {
		t.Fatalf("second conditional PUT response = %+v, want server order", got)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read persisted: %v", err)
	}
	var disk uiPreferences
	if err := json.Unmarshal(raw, &disk); err != nil || !reflect.DeepEqual(disk.CameraOrder, []string{"cam_2", "cam_1"}) {
		t.Fatalf("persisted order changed by conditional PUT: %s (err=%v)", raw, err)
	}

	// 普通 PUT 仍可显式覆盖（用户后来在任一设备上重新排序）。
	recC := doUIPrefReq(mux, http.MethodPut, `{"camera_order":["cam_9"]}`, "")
	if recC.Code != http.StatusOK {
		t.Fatalf("normal PUT after conditional = %d", recC.Code)
	}
	if got := decodeUIPref(t, recC); !reflect.DeepEqual(got.CameraOrder, []string{"cam_9"}) {
		t.Fatalf("normal PUT response = %+v", got)
	}
}

func TestUIPreferencesConcurrentPutStaysConsistent(t *testing.T) {
	_, mux, path := newTestUIPreferences(t)

	const writers = 16
	orders := make([][]string, writers)
	for i := range orders {
		orders[i] = []string{"cam_" + string(rune('a'+i))}
	}
	var wg sync.WaitGroup
	codes := make([]int, writers)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			body, _ := json.Marshal(map[string]any{"camera_order": orders[i]})
			codes[i] = doUIPrefReq(mux, http.MethodPut, string(body), "").Code
		}(i)
	}
	wg.Wait()
	for i, code := range codes {
		if code != http.StatusOK {
			t.Fatalf("writer %d status = %d, want 200", i, code)
		}
	}
	// 落盘必须是可解析的完整 JSON，且与内存中的最终顺序一致。
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read persisted: %v", err)
	}
	var disk uiPreferences
	if err := json.Unmarshal(raw, &disk); err != nil {
		t.Fatalf("persisted JSON corrupted: %v (%q)", err, raw)
	}
	got := decodeUIPref(t, doUIPrefReq(mux, http.MethodGet, "", ""))
	if !got.Configured || !reflect.DeepEqual(got.CameraOrder, disk.CameraOrder) {
		t.Fatalf("memory/disk diverged: GET=%v disk=%v", got.CameraOrder, disk.CameraOrder)
	}
	if len(disk.CameraOrder) != 1 || len(disk.CameraOrder[0]) == 0 {
		t.Fatalf("persisted order = %v, want exactly one writer's order", disk.CameraOrder)
	}
	if matches, _ := filepath.Glob(path + ".bad.*"); len(matches) != 0 {
		t.Fatalf("unexpected corrupt backups: %v", matches)
	}
}
