package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func ageFile(t *testing.T, p string) {
	t.Helper()
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(p, old, old); err != nil {
		t.Fatal(err)
	}
}

func TestBuildPlayArgsForcesH264(t *testing.T) {
	args := buildPlayArgs("/in/cam_1/20200101-000000.mp4", "/out/play.mp4")
	joined := strings.Join(args, " ")
	for _, want := range []string{"-c:v libopenh264", "-an", "-i /in/cam_1/20200101-000000.mp4", "-movflags +faststart", "/out/play.mp4"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("args missing %q: %s", want, joined)
		}
	}
}

func TestTranscodeCachePath(t *testing.T) {
	got := transcodeCachePath("/data/rec", "cam_1", "20200101-000000.mp4")
	want := filepath.Join("/data/rec", ".transcode", "cam_1", "20200101-000000.mp4")
	if filepath.ToSlash(got) != filepath.ToSlash(want) {
		t.Fatalf("cache path=%q want=%q", got, want)
	}
}

func TestPlayValidatesName(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, _, _, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))

	rec := doReq(mux, http.MethodGet, "/recording/play?camera=cam_1&name=../x.mp4", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad name code=%d", rec.Code)
	}
	rec = doReq(mux, http.MethodGet, "/recording/play?camera=cam_1&name=20200101-000000.mp4", "", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing file code=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(mux, http.MethodPost, "/recording/play?camera=cam_1&name=20200101-000000.mp4", "", nil)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST code=%d", rec.Code)
	}
	if _, err := os.Stat(filepath.Join(cand.Path, "cam_1")); err == nil {
		// 只读请求不应凭空创建录像目录内容（.transcode 更不应出现）
		if _, err := os.Stat(filepath.Join(cand.Path, ".transcode")); err == nil {
			t.Fatalf("play request must not create .transcode on validation error")
		}
	}
}

func TestPlayUnavailableWithoutFFmpeg(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	svc, _, _, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	svc.ffmpegPath = ""
	dir := filepath.Join(cand.Path, "cam_1")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "20200101-000000.mp4"), []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
	ageFile(t, filepath.Join(dir, "20200101-000000.mp4"))
	rec := doReq(mux, http.MethodGet, "/recording/play?camera=cam_1&name=20200101-000000.mp4", "", nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("no ffmpeg code=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestPlayServesCacheWithRange(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	_, _, _, cand, mux := newTestRecordingService(t, c, enabledSettings("cam_1"))
	src := filepath.Join(cand.Path, "cam_1", "20200101-000000.mp4")
	if err := os.MkdirAll(filepath.Dir(src), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, []byte("HEVC"), 0o640); err != nil {
		t.Fatal(err)
	}
	ageFile(t, src)
	cache := transcodeCachePath(cand.Path, "cam_1", "20200101-000000.mp4")
	if err := os.MkdirAll(filepath.Dir(cache), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cache, []byte("H264CACHE"), 0o640); err != nil {
		t.Fatal(err)
	}

	rec := doReq(mux, http.MethodGet, "/recording/play?camera=cam_1&name=20200101-000000.mp4", "", nil)
	if rec.Code != http.StatusOK || rec.Body.String() != "H264CACHE" {
		t.Fatalf("cache hit code=%d body=%q", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("content-type=%q", ct)
	}
	rec = doReq(mux, http.MethodGet, "/recording/play?camera=cam_1&name=20200101-000000.mp4", "", map[string]string{"Range": "bytes=0-3"})
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "H264" {
		t.Fatalf("range code=%d body=%q", rec.Code, rec.Body.String())
	}
}
