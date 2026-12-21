package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSanitizeFolderName(t *testing.T) {
	cases := map[string]string{
		"主卧摄像头":         "主卧摄像头",
		"  主卧/摄像头: 2  ": "主卧_摄像头_ 2",
		"CON":            "_CON",
		".hidden":        "_hidden",
		"":               "",
		`a\b*c?d`:        "a_b_c_d",
	}
	for in, want := range cases {
		if got := sanitizeFolderName(in); got != want {
			t.Fatalf("sanitize(%q)=%q want %q", in, got, want)
		}
	}
	if got := sanitizeFolderName(strings.Repeat("长", 60)); len([]rune(got)) != 48 {
		t.Fatalf("long name should truncate to 48 runes, got %d", len([]rune(got)))
	}
}

func TestFolderAssignmentAndOverride(t *testing.T) {
	s := recordingSettings{
		SegmentSecs:   300,
		RetentionDays: 7,
		Cameras: map[string]cameraSetting{
			"cam_1": {Enabled: true, Label: "主卧摄像头"},
			"cam_2": {Enabled: true, Label: "主卧摄像头"},
			"cam_3": {Enabled: true},
			"cam_4": {Enabled: true, Label: "客厅", Folder: "已固定目录"},
		},
	}
	s.normalize()
	if got := s.Cameras["cam_1"].Folder; got != "主卧摄像头" {
		t.Fatalf("cam_1 folder=%q", got)
	}
	if got := s.Cameras["cam_2"].Folder; got != "主卧摄像头 (2)" {
		t.Fatalf("cam_2 folder=%q", got)
	}
	if got := s.Cameras["cam_3"].Folder; got != "" {
		t.Fatalf("camera without label must not be pinned, got %q", got)
	}
	if got := s.folderFor("cam_3"); got != "cam_3" {
		t.Fatalf("cam_3 fallback=%q", got)
	}
	if got := s.folderFor("cam_4"); got != "已固定目录" {
		t.Fatalf("cam_4 fixed folder=%q", got)
	}
	if got := s.folderFor("unknown"); got != "unknown" {
		t.Fatalf("unknown fallback=%q", got)
	}
	// 改米家名字不改变已固定的目录名
	s.Cameras["cam_1"] = cameraSetting{Enabled: true, Label: "新名字", Folder: "主卧摄像头"}
	if got := s.folderFor("cam_1"); got != "主卧摄像头" {
		t.Fatalf("rename must keep pinned folder, got %q", got)
	}
	if err := s.validate(); err != nil {
		t.Fatalf("valid settings rejected: %v", err)
	}
}

func TestListAndFilePathWithDateSubdir(t *testing.T) {
	dir := t.TempDir()
	folder := "主卧摄像头"
	mk := func(rel string) {
		p := filepath.Join(dir, folder, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	mk(filepath.Join("20261221", "20261221-090000.mp4"))
	mk("20261221-091000.mp4")
	mk(filepath.Join("notdate", "20261221-092000.mp4"))

	segs, err := listRecordingSegments(dir, folder, "cam_1")
	if err != nil {
		t.Fatal(err)
	}
	if len(segs) != 2 {
		t.Fatalf("want 2 segments, got %d: %+v", len(segs), segs)
	}
	if segs[0].Name != "20261221-091000.mp4" || segs[1].Name != "20261221-090000.mp4" {
		t.Fatalf("bad order: %+v", segs)
	}
	for _, name := range []string{"20261221-090000.mp4", "20261221-091000.mp4"} {
		p, err := segmentFilePath(dir, folder, name)
		if err != nil {
			t.Fatalf("segmentFilePath(%s): %v", name, err)
		}
		if !strings.HasSuffix(filepath.ToSlash(p), name) {
			t.Fatalf("unexpected path %q", p)
		}
	}
	if _, err := segmentFilePath(dir, "../evil", "20261221-090000.mp4"); err == nil {
		t.Fatal("bad folder must error")
	}
	if _, err := segmentFilePath(dir, folder, "20261221-999999.mp4"); !os.IsNotExist(err) {
		t.Fatalf("missing segment want ErrNotExist, got %v", err)
	}
}

func TestOrganizeMovesCompletedSegmentsToDateDir(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, cand := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })
	camDir := filepath.Join(cand.Path, "cam_1")
	if err := os.MkdirAll(camDir, 0o750); err != nil {
		t.Fatal(err)
	}
	done := filepath.Join(camDir, "20261220-230000.mp4")
	if err := os.WriteFile(done, []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	activeName := time.Now().Format("20060102-150405") + ".mp4"
	active := filepath.Join(camDir, activeName)
	if err := os.WriteFile(active, []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}

	m.call(func() { m.organizeLocked() })

	if _, err := os.Stat(filepath.Join(camDir, "20261220", "20261220-230000.mp4")); err != nil {
		t.Fatalf("completed segment not moved into date dir: %v", err)
	}
	if _, err := os.Stat(active); err != nil {
		t.Fatalf("active segment must stay in place: %v", err)
	}
}

func TestFolderRenameMigratesLegacyDirAndRestarts(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	m, cand := newTestManager(t, c, enabledSettings("cam_1"))
	waitCam(t, m, "cam_1", func(s cameraStatus) bool { return s.State == stateRecording })

	legacy := filepath.Join(cand.Path, "cam_1")
	if err := os.MkdirAll(legacy, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "20200101-000000.mp4"), []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}

	next := enabledSettings("cam_1")
	next.Cameras["cam_1"] = cameraSetting{Enabled: true, Label: "主卧摄像头"}
	m.apply(next)

	moved := filepath.Join(cand.Path, "主卧摄像头", "20200101-000000.mp4")
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(moved); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("legacy segment not migrated to %s", moved)
		}
		time.Sleep(5 * time.Millisecond)
	}
	deadline = time.Now().Add(2 * time.Second)
	for {
		c.mu.Lock()
		found := false
		for _, a := range c.args {
			if strings.Contains(strings.Join(a, " "), "主卧摄像头") {
				found = true
				break
			}
		}
		c.mu.Unlock()
		if found {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("restarted recorder should target the new folder")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// F-05: 摄像头未在录制时，PUT 固定中文目录名也应迁移旧 cam_xxx 目录，
// 否则历史录像在回看页「消失」（之前仅 startProcLocked 会迁移）。
func TestFolderRenameMigratesLegacyDirWhenDisabled(t *testing.T) {
	c := newFakeController(map[string]string{"cam_1": "xiaomi://u:p@192.0.2.1"})
	settings := enabledSettings("cam_1")
	settings.Enabled = false
	settings.Cameras["cam_1"] = cameraSetting{Enabled: false}
	m, cand := newTestManager(t, c, settings)

	legacy := filepath.Join(cand.Path, "cam_1")
	if err := os.MkdirAll(legacy, 0o750); err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(legacy, "20200101-000000.mp4")
	if err := os.WriteFile(old, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}

	next := settings
	next.Cameras["cam_1"] = cameraSetting{Enabled: false, Label: "主卧"}
	m.apply(next)

	moved := filepath.Join(cand.Path, "主卧", "20200101-000000.mp4")
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(moved); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("legacy segment not migrated while camera disabled: %s", moved)
		}
		time.Sleep(5 * time.Millisecond)
	}
}
