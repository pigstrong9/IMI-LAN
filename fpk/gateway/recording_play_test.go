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

func TestSweepTranscodeCacheRemovesOrphans(t *testing.T) {
	dir := t.TempDir()
	write := func(p, body string) string {
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o640); err != nil {
			t.Fatal(err)
		}
		return p
	}
	write(filepath.Join(dir, "cam_1", "20200101-000000.mp4"), "src")
	keep := write(transcodeCachePath(dir, "cam_1", "20200101-000000.mp4"), "cache")
	orphan := write(transcodeCachePath(dir, "cam_1", "20200101-000100.mp4"), "cache")
	oldTmp := write(filepath.Join(dir, ".transcode", "cam_1", ".play-old.mp4"), "tmp")
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(oldTmp, old, old); err != nil {
		t.Fatal(err)
	}
	freshTmp := write(filepath.Join(dir, ".transcode", "cam_1", ".play-new.mp4"), "tmp")

	if n := sweepTranscodeCache(dir); n != 2 {
		t.Fatalf("sweep removed=%d want 2", n)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("cache with live source must be kept: %v", err)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan cache must be removed")
	}
	if _, err := os.Stat(oldTmp); !os.IsNotExist(err) {
		t.Fatalf("stale tmp must be removed")
	}
	if _, err := os.Stat(freshTmp); err != nil {
		t.Fatalf("fresh tmp must be kept: %v", err)
	}
}

func TestPruneRemovesTranscodeCacheForDeletedSegments(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, cand := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	camDir := filepath.Join(cand.Path, "cam_1")
	now := time.Now()
	activeName := now.Format("20060102-150405") + ".mp4"
	oldName := now.Add(-48 * 24 * time.Hour).Format("20060102-150405") + ".mp4"
	orphanName := now.Add(-72 * 24 * time.Hour).Format("20060102-150405") + ".mp4"
	write := func(p, body string) {
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(camDir, oldName), "old")
	time.Sleep(10 * time.Millisecond)
	write(filepath.Join(camDir, activeName), "active")
	oldCache := transcodeCachePath(cand.Path, "cam_1", oldName)
	activeCache := transcodeCachePath(cand.Path, "cam_1", activeName)
	orphanCache := transcodeCachePath(cand.Path, "cam_1", orphanName)
	write(oldCache, "cache")
	write(activeCache, "cache")
	write(orphanCache, "cache")

	m.pruneNow()
	if _, err := os.Stat(filepath.Join(camDir, oldName)); !os.IsNotExist(err) {
		t.Fatalf("old segment should be pruned")
	}
	if _, err := os.Stat(oldCache); !os.IsNotExist(err) {
		t.Fatalf("transcode cache of pruned segment must be removed")
	}
	if _, err := os.Stat(activeCache); err != nil {
		t.Fatalf("active segment cache must be kept: %v", err)
	}
	if _, err := os.Stat(orphanCache); !os.IsNotExist(err) {
		t.Fatalf("orphan transcode cache must be swept by prune")
	}
}
