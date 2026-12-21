package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeProc struct {
	mu         sync.Mutex
	pid        int
	exited     chan struct{}
	doneOnce   sync.Once
	err        error
	terminated int
}

func newFakeProc(pid int) *fakeProc {
	return &fakeProc{pid: pid, exited: make(chan struct{})}
}

func (f *fakeProc) Pid() int { return f.pid }

func (f *fakeProc) Wait() error {
	<-f.exited
	return f.err
}

func (f *fakeProc) Terminate(grace time.Duration) error {
	f.mu.Lock()
	f.terminated++
	f.mu.Unlock()
	f.finish(nil)
	return nil
}

func (f *fakeProc) finish(err error) {
	f.doneOnce.Do(func() {
		f.err = err
		close(f.exited)
	})
}

func (f *fakeProc) Terminations() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.terminated
}

type fakeController struct {
	mu         sync.Mutex
	procs      []*fakeProc
	args       [][]string
	startErr   error
	streams    map[string]string
	streamsErr error
	free       atomic.Uint64
}

func newFakeController(streams map[string]string) *fakeController {
	c := &fakeController{streams: streams}
	c.free.Store(10 << 30)
	return c
}

func (c *fakeController) start(args []string) (managedProc, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.startErr != nil {
		return nil, c.startErr
	}
	p := newFakeProc(len(c.procs) + 100)
	c.procs = append(c.procs, p)
	cp := append([]string(nil), args...)
	c.args = append(c.args, cp)
	return p, nil
}

func (c *fakeController) list() (map[string]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.streamsErr != nil {
		return nil, c.streamsErr
	}
	out := make(map[string]string, len(c.streams))
	for k, v := range c.streams {
		out[k] = v
	}
	return out, nil
}

func (c *fakeController) setStreams(m map[string]string) {
	c.mu.Lock()
	c.streams = m
	c.mu.Unlock()
}

func (c *fakeController) setStreamsErr(err error) {
	c.mu.Lock()
	c.streamsErr = err
	c.mu.Unlock()
}

func (c *fakeController) proc(i int) *fakeProc {
	c.mu.Lock()
	defer c.mu.Unlock()
	if i < 0 || i >= len(c.procs) {
		return nil
	}
	return c.procs[i]
}

func (c *fakeController) startCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.procs)
}

func (c *fakeController) argAt(i int) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if i < 0 || i >= len(c.args) {
		return nil
	}
	return c.args[i]
}

func newTestManager(t *testing.T, c *fakeController, settings recordingSettings) (*recordingManager, dirCandidate) {
	t.Helper()
	dir := t.TempDir()
	deps := recorderDeps{
		ffmpegPath:    "ffmpeg",
		rtspBase:      "rtsp://127.0.0.1:8554",
		startProc:     c.start,
		listStreams:   c.list,
		diskFree:      func(string) (uint64, uint64, error) { return c.free.Load(), 100 << 30, nil },
		logf:          func(format string, a ...any) { t.Logf(format, a...) },
		stopGrace:     100 * time.Millisecond,
		backoffDelays: []time.Duration{15 * time.Millisecond, 40 * time.Millisecond, 80 * time.Millisecond},
		streamEvery:   time.Hour,
		pruneEvery:    time.Hour,
		diskEvery:     time.Hour,
	}
	cands := []dirCandidate{{Path: dir, Label: "应用文件 · 录像"}}
	m := newRecordingManager(deps, settings, cands, false, "")
	t.Cleanup(func() { m.close() })
	return m, cands[0]
}

func camStatusOf(cams []cameraStatus, name string) (cameraStatus, bool) {
	for _, c := range cams {
		if c.Name == name {
			return c, true
		}
	}
	return cameraStatus{}, false
}

func waitCam(t *testing.T, m *recordingManager, name string, cond func(cameraStatus) bool) cameraStatus {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		cams, _, _ := m.snapshot()
		cs, ok := camStatusOf(cams, name)
		if ok && cond(cs) {
			return cs
		}
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for camera %s condition; last=%+v (ok=%v)", name, cs, ok)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func enabledSettings(cam string) recordingSettings {
	return recordingSettings{
		Enabled:       true,
		SegmentSecs:   300,
		RetentionDays: 7,
		Cameras:       map[string]cameraSetting{cam: {Enabled: true}},
	}
}

func TestOrganizeRejectsSymlinkedDateDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink test requires Unix")
	}
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	settings := recordingSettings{
		Enabled:       false,
		SegmentSecs:   300,
		RetentionDays: 7,
		Cameras:       map[string]cameraSetting{"cam_1": {Enabled: false}},
	}
	m, cand := newTestManager(t, c, settings)
	camDir := filepath.Join(cand.Path, "cam_1")
	outside := t.TempDir()
	if err := os.MkdirAll(camDir, 0o750); err != nil {
		t.Fatal(err)
	}
	seg := "20261221-090000.mp4"
	if err := os.WriteFile(filepath.Join(camDir, seg), []byte("clip"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(camDir, "20261221")); err != nil {
		t.Fatal(err)
	}
	m.call(func() { m.organizeLocked() })
	if _, err := os.Lstat(filepath.Join(outside, seg)); err == nil {
		t.Fatal("organizeLocked must not move clip through symlinked date dir")
	}
	if _, err := os.Lstat(filepath.Join(camDir, seg)); err != nil {
		t.Fatalf("clip should stay in camera dir when date dir is symlink: %v", err)
	}
}

func TestRecorderStartsAndStops(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1/?did=1"})
	m, cand := newTestManager(t, c, enabledSettings("cam_1"))
	cs := waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	if cs.Enabled != true || cs.Restarts != 0 {
		t.Fatalf("unexpected status: %+v", cs)
	}
	if c.startCount() != 1 {
		t.Fatalf("want 1 start, got %d", c.startCount())
	}
	args := strings.Join(c.argAt(0), " ")
	if !strings.Contains(args, "rtsp://127.0.0.1:8554/cam_1") {
		t.Fatalf("args missing rtsp url: %s", args)
	}
	if !strings.Contains(args, filepath.Join(cand.Path, "cam_1")) {
		t.Fatalf("args missing output dir: %s", args)
	}
	if _, err := os.Stat(filepath.Join(cand.Path, "cam_1")); err != nil {
		t.Fatalf("camera dir not created: %v", err)
	}
	// Disable the camera -> process stopped, state disabled.
	s := enabledSettings("cam_1")
	s.Cameras["cam_1"] = cameraSetting{Enabled: false}
	m.apply(s)
	waitCam(t, m, "cam_1", func(st cameraStatus) bool { return st.State == stateDisabled })
	if c.proc(0).Terminations() == 0 {
		t.Fatal("proc was not terminated on disable")
	}
}

func TestRecorderCrashBackoffAndRedaction(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:topsecret@192.0.2.1/?did=1"})
	m, _ := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })

	c.proc(0).finish(errors.New("decode failed: xiaomi://user:secret-token@192.0.2.1"))
	cs := waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateBackoff })
	if cs.Restarts != 1 || !strings.Contains(cs.LastError, "decode failed") {
		t.Fatalf("unexpected backoff status: %+v", cs)
	}
	if strings.Contains(cs.LastError, "secret-token") || strings.Contains(cs.LastError, "user:") {
		t.Fatalf("credential leaked in last_error: %q", cs.LastError)
	}
	// backoff should restart automatically
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	if c.startCount() != 2 {
		t.Fatalf("want 2 starts after crash, got %d", c.startCount())
	}
}

func TestRecorderCrashLogDoesNotLeakSecret(t *testing.T) {
	var logs []string
	var mu sync.Mutex
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	dir := t.TempDir()
	deps := recorderDeps{
		ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list,
		diskFree:      func(string) (uint64, uint64, error) { return 10 << 30, 100 << 30, nil },
		logf:          func(f string, a ...any) { mu.Lock(); logs = append(logs, f); mu.Unlock() },
		stopGrace:     100 * time.Millisecond,
		backoffDelays: []time.Duration{50 * time.Millisecond},
		streamEvery:   time.Hour, pruneEvery: time.Hour, diskEvery: time.Hour,
	}
	m := newRecordingManager(deps, enabledSettings("cam_1"), []dirCandidate{{Path: dir, Label: "x"}}, false, "")
	defer m.close()
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	c.proc(0).finish(errors.New("x xiaomi://u:secret-token@192.0.2.1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateBackoff })
	mu.Lock()
	joined := strings.Join(logs, " ")
	mu.Unlock()
	if strings.Contains(joined, "secret-token") {
		t.Fatalf("secret leaked into logs: %q", joined)
	}
}

func TestRecorderStableRunResetsBackoff(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	dir := t.TempDir()
	deps := recorderDeps{
		ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list,
		diskFree:      func(string) (uint64, uint64, error) { return 10 << 30, 100 << 30, nil },
		logf:          func(string, ...any) {},
		stopGrace:     100 * time.Millisecond,
		backoffDelays: []time.Duration{15 * time.Millisecond, 5 * time.Second},
		stableAfter:   40 * time.Millisecond,
		streamEvery:   time.Hour, pruneEvery: time.Hour, diskEvery: time.Hour,
	}
	m := newRecordingManager(deps, enabledSettings("cam_1"), []dirCandidate{{Path: dir, Label: "x"}}, false, "")
	defer m.close()
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	time.Sleep(80 * time.Millisecond) // exceed stableAfter
	c.proc(0).finish(errors.New("boom"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateBackoff })
	// With reset backoff the first (15ms) delay applies, not the 5s second slot.
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	if c.startCount() != 2 {
		t.Fatalf("want restart after reset delay, starts=%d", c.startCount())
	}
}

func TestRecorderSourceChangeRestarts(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1?subtype=2"})
	m, _ := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	oldProc := c.proc(0)

	c.setStreams(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1?subtype=3"})
	m.refreshStreams()
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording && s.Restarts == 0 })
	// wait until a second proc has started and old one stopped
	waitStartCount(t, c, 2)
	if oldProc.Terminations() == 0 {
		t.Fatal("old proc should be terminated on source change")
	}
	cs := waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	if cs.Restarts != 0 {
		t.Fatalf("source change restart should not count as crash restart: %+v", cs)
	}
}

func waitStartCount(t *testing.T, c *fakeController, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for c.startCount() < want {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting start count %d (got %d)", want, c.startCount())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestRecorderStreamRemovedStopsToIdle(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, _ := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	c.setStreams(map[string]string{})
	m.refreshStreams()
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateIdle })
	if c.proc(0).Terminations() == 0 {
		t.Fatal("proc should be terminated when stream disappears")
	}
}

func TestRecorderStreamListFailureKeepsRunning(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, _ := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	c.setStreamsErr(errors.New("go2rtc down"))
	m.refreshStreams()
	time.Sleep(40 * time.Millisecond)
	cams, _, _ := m.snapshot()
	cs, _ := camStatusOf(cams, "cam_1")
	if cs.State != stateRecording {
		t.Fatalf("stream list failure must keep recording, got %+v", cs)
	}
	if c.proc(0).Terminations() != 0 {
		t.Fatal("must not terminate on transient /api/streams failure")
	}
}

func TestRecorderStartFailureBackoff(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	c.startErr = errors.New("spawn: no such file")
	m, _ := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool {
		return s.State == stateBackoff && strings.Contains(s.LastError, "启动 ffmpeg 失败")
	})
	c.mu.Lock()
	c.startErr = nil
	c.mu.Unlock()
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
}

func TestRecorderDirChangeRestarts(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, cand := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	second := t.TempDir()
	m.candidates = append(m.candidates, dirCandidate{Path: second, Label: "已授权目录"})
	s := enabledSettings("cam_1")
	s.Dir = second
	m.apply(s)
	waitStartCount(t, c, 2)
	waitCam(t, m, "cam_1", func(st cameraStatus) bool { return st.State == stateRecording })
	args := strings.Join(c.argAt(1), " ")
	if !strings.Contains(args, filepath.Join(second, "cam_1")) {
		t.Fatalf("new proc not using new dir: %s", args)
	}
	// invalid dir -> stops and reports error
	bad := enabledSettings("cam_1")
	bad.Dir = filepath.Join(t.TempDir(), "not-candidate")
	m.apply(bad)
	waitCam(t, m, "cam_1", func(st cameraStatus) bool { return st.State == stateError })
	_ = cand
}

func TestRecorderDiskLowStopsAndRecovers(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, _ := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })

	c.free.Store(512 << 20) // 512MiB < 1GiB
	m.diskCheckNow()
	cs := waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateError })
	if !strings.Contains(cs.LastError, "空间不足") {
		t.Fatalf("unexpected error: %+v", cs)
	}
	_, _, low := m.snapshot()
	if !low {
		t.Fatal("diskLow should be true")
	}
	if c.proc(0).Terminations() == 0 {
		t.Fatal("proc should stop on low disk")
	}
	c.free.Store(3 << 30) // > 2GiB recovery threshold
	m.diskCheckNow()
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	_, _, low = m.snapshot()
	if low {
		t.Fatal("diskLow should recover")
	}
}

func TestRecorderPruneKeepsActiveDeletesOld(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, cand := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	camDir := filepath.Join(cand.Path, "cam_1")
	now := time.Now()
	activeName := now.Format("20060102-150405") + ".mp4"
	oldName := now.Add(-48*24*time.Hour).Format("20060102-150405") + ".mp4"
	if err := os.WriteFile(filepath.Join(camDir, oldName), []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	time.Sleep(10 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(camDir, activeName), []byte("active"), 0o640); err != nil {
		t.Fatal(err)
	}
	_ = now
	m.pruneNow()
	if _, err := os.Stat(filepath.Join(camDir, oldName)); !os.IsNotExist(err) {
		t.Fatalf("old segment should be deleted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(camDir, activeName)); err != nil {
		t.Fatalf("active segment must be kept: %v", err)
	}
}

func TestRecorderCloseTerminatesAll(t *testing.T) {
	c := newFakeController(map[string]string{
		"cam_1": "xiaomi://u:p@192.0.2.1",
		"cam_2": "xiaomi://u:p@192.0.2.2",
	})
	s := enabledSettings("cam_1")
	s.Cameras["cam_2"] = cameraSetting{Enabled: true}
	m, _ := newTestManager(t, c, s)
	waitCam(t, m, "cam_1", func(st cameraStatus) bool { return st.State == stateRecording })
	waitCam(t, m, "cam_2", func(st cameraStatus) bool { return st.State == stateRecording })
	m.close()
	m.close() // idempotent
	for i := 0; i < c.startCount(); i++ {
		if c.proc(i).Terminations() == 0 {
			t.Fatalf("proc %d not terminated on close", i)
		}
	}
}

func TestStreamSourceHash(t *testing.T) {
	h1 := streamSourceHash("xiaomi://u:p@192.0.2.1?subtype=2")
	if h1 == "" || len(h1) != 16 {
		t.Fatalf("unexpected hash: %q", h1)
	}
	if streamSourceHash("xiaomi://u:p@192.0.2.1?subtype=3") == h1 {
		t.Fatal("different sources must hash differently")
	}
	if streamSourceHash("") != "" {
		t.Fatal("empty source hash must be empty")
	}
	if h1 == "xiaomi://u:p@192.0.2.1?subtype=2" {
		t.Fatal("hash must not be raw source")
	}
}
