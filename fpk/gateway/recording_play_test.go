package main

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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
	for _, want := range []string{"-c:v libopenh264", "-map 0:a:0?", "-c:a copy", "-i /in/cam_1/20200101-000000.mp4", "-movflags +faststart", "/out/play.mp4"} {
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

// V-05 回归：close() 必须取消转码生命周期 context，并终止已登记的转码进程，
// 避免网关关停时留下孤儿 ffmpeg 与 .play- 临时文件。
func TestCloseCancelsPlayContextAndKillsTranscode(t *testing.T) {
	playCtx, playCancel := context.WithCancel(context.Background())
	svc := &recordingService{
		playCtx:    playCtx,
		playCancel: playCancel,
		playCmds:   map[*exec.Cmd]struct{}{},
	}
	// 用一个长睡的子进程模拟进行中的转码 ffmpeg；跨平台用 sleep / ping。
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.Command("ping", "-n", "30", "127.0.0.1")
	} else {
		cmd = exec.Command("sleep", "30")
	}
	if err := cmd.Start(); err != nil {
		t.Skipf("无法启动辅助进程：%v", err)
	}
	svc.playCmds[cmd] = struct{}{}
	waitDone := make(chan struct{})
	go func() { _ = cmd.Wait(); close(waitDone) }()

	svc.close()

	select {
	case <-playCtx.Done():
	default:
		t.Fatal("close() 必须取消 playCtx")
	}
	select {
	case <-waitDone:
	case <-time.After(5 * time.Second):
		t.Fatal("close() 未终止已登记的转码进程")
	}
	if len(svc.playCmds) != 0 {
		t.Fatalf("close() 后 playCmds 应被清空，实际 %d 条", len(svc.playCmds))
	}
}

func TestEnsurePlayCacheFailureReleasesInflight(t *testing.T) {
	dir := t.TempDir()
	camera, name := "cam_1", "20200101-000000.mp4"
	svc := &recordingService{
		ffmpegAvailable: true,
		ffmpegPath:      filepath.Join(dir, "no-such-ffmpeg-binary"), // 必定失败
		playInflight:    map[string]*playJob{},
	}
	// 造一个源分片
	src := filepath.Join(dir, camera, name)
	if err := os.MkdirAll(filepath.Dir(src), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, []byte("src"), 0o640); err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 2; i++ {
		got, err := svc.ensurePlayCache(dir, camera, name, src)
		if err == nil {
			t.Fatalf("call %d: want error, got cache=%q", i, got)
		}
		if got != "" {
			t.Fatalf("call %d: want empty cache on failure, got %q", i, got)
		}
	}
	if len(svc.playInflight) != 0 {
		t.Fatalf("inflight map must be empty after failures, got %d entries", len(svc.playInflight))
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

	if n := sweepTranscodeCache(dir, nil); n != 2 {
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

func TestSweepTranscodeCacheKeepsArchivedSource(t *testing.T) {
	// 中文目录 + 日期归档：源在 dir/<folder>/<YYYYMMDD>/<name>，
	// 缓存仍在 .transcode/<流名>/<name>。有效缓存必须保留，仅真正无主的才删。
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
	name := "20261221-090000.mp4"
	// 两种布局：中文目录归档 / 流名目录归档
	write(filepath.Join(dir, "主卧", "20261221", name), "src")
	write(filepath.Join(dir, "cam_2", "20261221", name), "src")
	keptCN := write(transcodeCachePath(dir, "cam_1", name), "cache")
	keptFlat := write(transcodeCachePath(dir, "cam_2", name), "cache")
	orphan := write(transcodeCachePath(dir, "cam_3", name), "cache")

	settings := defaultRecordingSettings()
	settings.Cameras = map[string]cameraSetting{
		"cam_1": {Label: "主卧", Folder: "主卧"},
		"cam_2": {Label: "次卧", Folder: "cam_2"},
	}
	sourceExists := func(camera, n string) bool {
		p, err := segmentFilePath(dir, settings.folderFor(camera), n)
		return err == nil && p != ""
	}
	if removed := sweepTranscodeCache(dir, sourceExists); removed != 1 {
		t.Fatalf("sweep removed=%d want 1 (only orphan)", removed)
	}
	for _, p := range []string{keptCN, keptFlat} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("cache with archived source must be kept: %s: %v", p, err)
		}
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan cache must be removed")
	}
}

func TestPruneRemovesTranscodeCacheForDeletedSegments(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, cand := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	camDir := filepath.Join(cand.Path, "cam_1")
	now := time.Now()
	activeName := now.Format("20060102-150405") + ".mp4"
	oldName := now.Add(-48*24*time.Hour).Format("20060102-150405") + ".mp4"
	orphanName := now.Add(-72*24*time.Hour).Format("20060102-150405") + ".mp4"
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

func TestPruneTranscodeCacheBySizeLRU(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, size int) string {
		p := transcodeCachePath(dir, "cam_1", name)
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, make([]byte, size), 0o640); err != nil {
			t.Fatal(err)
		}
		return p
	}
	old := write("20200101-000000.mp4", 100)
	mid := write("20200101-000100.mp4", 100)
	newFile := write("20200101-000200.mp4", 100)
	oldTime := time.Now().Add(-3 * time.Hour)
	midTime := time.Now().Add(-2 * time.Hour)
	newTime := time.Now().Add(-1 * time.Hour)
	_ = os.Chtimes(old, oldTime, oldTime)
	_ = os.Chtimes(mid, midTime, midTime)
	_ = os.Chtimes(newFile, newTime, newTime)

	// 上限 250：总量 300，需淘汰最旧的 1 个（100）
	if removed := pruneTranscodeCacheBySize(dir, 250); removed != 1 {
		t.Fatalf("removed=%d want 1", removed)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatalf("oldest cache should be evicted")
	}
	for _, p := range []string{mid, newFile} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("recent cache should be kept: %s: %v", p, err)
		}
	}
}

func TestTranscodeCacheRejectsSymlinkedDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink test requires Unix")
	}
	name := "20200101-000000.mp4"
	// 场景一：.transcode 本身是指向外部目录的符号链接
	root := t.TempDir()
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(outside, 0o750); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outside, name)
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, transcodeDirName)); err != nil {
		t.Fatal(err)
	}
	if _, err := realSubdir(root, transcodeDirName, "cam_1"); err == nil {
		t.Fatal("realSubdir must reject symlinked .transcode")
	}
	removeTranscodeCache(root, "cam_1", name)
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("removeTranscodeCache must not delete outside file: %v", err)
	}
	if removed := sweepTranscodeCache(root, func(string, string) bool { return false }); removed != 0 {
		t.Fatalf("sweepTranscodeCache must skip symlinked root, removed=%d", removed)
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("sweepTranscodeCache must not delete outside file: %v", err)
	}
	svc := &recordingService{}
	if _, err := svc.runTranscode(transcodeCachePath(root, "cam_1", name), "input.mp4"); err == nil || !strings.Contains(err.Error(), "转码缓存目录不可用") {
		t.Fatalf("runTranscode must reject symlinked cache dir, got %v", err)
	}

	// 场景二：.transcode 真实，但 <camera> 子目录为符号链接
	root2 := t.TempDir()
	outside2 := filepath.Join(root2, "outside2")
	if err := os.MkdirAll(filepath.Join(root2, transcodeDirName), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside2, 0o750); err != nil {
		t.Fatal(err)
	}
	outsideFile2 := filepath.Join(outside2, name)
	if err := os.WriteFile(outsideFile2, []byte("secret"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside2, filepath.Join(root2, transcodeDirName, "cam_1")); err != nil {
		t.Fatal(err)
	}
	svc2 := &recordingService{ffmpegAvailable: true, ffmpegPath: "ffmpeg"}
	if _, err := svc2.ensurePlayCache(root2, "cam_1", name, "input.mp4"); err == nil || !strings.Contains(err.Error(), "转码缓存目录不可用") {
		t.Fatalf("ensurePlayCache must reject symlinked camera cache dir, got %v", err)
	}
	removeTranscodeCache(root2, "cam_1", name)
	if _, err := os.Stat(outsideFile2); err != nil {
		t.Fatalf("removeTranscodeCache must not delete file under symlinked camera dir: %v", err)
	}
}
