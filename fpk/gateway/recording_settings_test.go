package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestDefaultRecordingSettings(t *testing.T) {
	s := defaultRecordingSettings()
	if s.SegmentSecs != 300 || s.RetentionDays != 7 || s.MaxBytes != 0 || s.Enabled {
		t.Fatalf("unexpected defaults: %+v", s)
	}
	if s.Cameras == nil {
		t.Fatal("Cameras must be non-nil")
	}
}

func TestValidateRecordingSettings(t *testing.T) {
	base := defaultRecordingSettings()
	base.Dir = filepath.Join(t.TempDir(), "rec")

	cases := []struct {
		name    string
		mutate  func(*recordingSettings)
		wantErr bool
	}{
		{"valid defaults", func(s *recordingSettings) {}, false},
		{"segment low", func(s *recordingSettings) { s.SegmentSecs = 59 }, true},
		{"segment high", func(s *recordingSettings) { s.SegmentSecs = 3601 }, true},
		{"segment bounds low", func(s *recordingSettings) { s.SegmentSecs = 60 }, false},
		{"segment bounds high", func(s *recordingSettings) { s.SegmentSecs = 3600 }, false},
		{"retention low", func(s *recordingSettings) { s.RetentionDays = 0 }, true},
		{"retention high", func(s *recordingSettings) { s.RetentionDays = 91 }, true},
		{"max bytes negative", func(s *recordingSettings) { s.MaxBytes = -1 }, true},
		{"relative dir", func(s *recordingSettings) { s.Dir = "relative/dir" }, true},
		{"dotdot dir", func(s *recordingSettings) { s.Dir = "/vol1/../etc" }, true},
		{"dotdot dir middle unix", func(s *recordingSettings) { s.Dir = "/a/b/../c" }, true},
		{"dotdot dir middle windows", func(s *recordingSettings) { s.Dir = `C:\a\..\b` }, true},
		{"dotdot dir trailing", func(s *recordingSettings) { s.Dir = "/a/b/.." }, true},
		{"bad camera slash", func(s *recordingSettings) { s.Cameras = map[string]cameraSetting{"a/b": {}} }, true},
		{"bad camera dotdot", func(s *recordingSettings) { s.Cameras = map[string]cameraSetting{"..": {}} }, true},
		{"bad camera hidden", func(s *recordingSettings) { s.Cameras = map[string]cameraSetting{".hidden": {}} }, true},
		{"good camera", func(s *recordingSettings) { s.Cameras = map[string]cameraSetting{"cam_448549397": {}} }, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := base
			s.Cameras = map[string]cameraSetting{}
			tc.mutate(&s)
			err := s.validate()
			if tc.wantErr && err == nil {
				t.Fatalf("want error, got nil")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

func TestLoadMissingReturnsDefaults(t *testing.T) {
	s, err := loadRecordingSettings(filepath.Join(t.TempDir(), "missing.json"))
	if err != nil {
		t.Fatal(err)
	}
	if s.SegmentSecs != 300 || s.RetentionDays != 7 || s.Enabled {
		t.Fatalf("unexpected: %+v", s)
	}
}

func TestLoadCorruptBacksUp(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "recording.json")
	if err := os.WriteFile(p, []byte("{bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := loadRecordingSettings(p)
	if err != nil {
		t.Fatal(err)
	}
	if s.SegmentSecs != 300 || s.RetentionDays != 7 {
		t.Fatalf("want defaults, got %+v", s)
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("corrupt config should be renamed away")
	}
	matches, _ := filepath.Glob(p + ".bad.*")
	if len(matches) != 1 {
		t.Fatalf("want 1 backup file, got %v", matches)
	}
}

func TestSaveLoadRoundTrip(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "sub", "recording.json")
	in := recordingSettings{
		Enabled:       true,
		Dir:           filepath.Join(dir, "cams"),
		SegmentSecs:   600,
		RetentionDays: 14,
		MaxBytes:      1 << 30,
		Cameras:       map[string]cameraSetting{"cam_1": {Enabled: true}},
	}
	if err := saveRecordingSettings(p, in); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"enabled"`, `"dir"`, `"segment_secs"`, `"retention_days"`, `"max_bytes"`, `"cameras"`} {
		if !strings.Contains(string(raw), key) {
			t.Fatalf("json missing key %s: %s", key, raw)
		}
	}
	if runtime.GOOS != "windows" {
		st, err := os.Stat(p)
		if err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("want 0600, got %v err=%v", st.Mode().Perm(), err)
		}
	}
	out, err := loadRecordingSettings(p)
	if err != nil {
		t.Fatal(err)
	}
	if !out.Enabled || out.SegmentSecs != 600 || out.RetentionDays != 14 || out.MaxBytes != 1<<30 {
		t.Fatalf("roundtrip mismatch: %+v", out)
	}
	if !out.Cameras["cam_1"].Enabled {
		t.Fatal("camera setting lost")
	}
}

func TestParseEnvCandidates(t *testing.T) {
	tmp := t.TempDir()
	share1 := filepath.Join(tmp, "share1")
	share2 := filepath.Join(tmp, "share2")
	acc := filepath.Join(tmp, "accessible")
	missing := filepath.Join(tmp, "missing")
	fallback := filepath.Join(tmp, "appdata-rec")
	for _, d := range []string{share1, share2, acc} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	sep := string(os.PathListSeparator)
	cands := parseEnvCandidates(
		share1+sep+missing+sep+share1+sep+share2,
		acc+sep+"relative/path",
		fallback,
	)
	if len(cands) != 3 {
		t.Fatalf("want 3 candidates, got %+v", cands)
	}
	wantLabels := []string{"应用文件 · 录像", "应用文件 · 录像 2", "已授权目录"}
	for i, want := range wantLabels {
		if cands[i].Label != want {
			t.Fatalf("cand[%d] label=%q want %q", i, cands[i].Label, want)
		}
	}
	if !pathEqual(cands[0].Path, share1) || !pathEqual(cands[1].Path, share2) ||
		!pathEqual(cands[2].Path, acc) {
		t.Fatalf("unexpected order: %+v", cands)
	}
	// fallback（应用数据盘）绝不出现在候选中，哪怕它已存在
	for _, c := range cands {
		if pathEqual(c.Path, fallback) {
			t.Fatalf("fallback must not be a candidate: %+v", cands)
		}
	}
	// 没有任何已授权共享目录时，候选为空（由前端引导用户授权）
	if empty := parseEnvCandidates("", "", fallback); len(empty) != 0 {
		t.Fatalf("no authorized dir should yield no candidates, got %+v", empty)
	}
	// 与 share 重复的路径只保留一次
	cands = parseEnvCandidates(share1, "", share1)
	if len(cands) != 1 {
		t.Fatalf("duplicate not deduped: %+v", cands)
	}
}

func TestSettingsDirMustBeCandidate(t *testing.T) {
	tmp := t.TempDir()
	share := filepath.Join(tmp, "share")
	acc := filepath.Join(tmp, "acc")
	outside := filepath.Join(tmp, "outside")
	for _, d := range []string{share, acc, outside} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	cands := []dirCandidate{{Path: share, Label: "应用文件 · 录像"}, {Path: acc, Label: "已授权目录"}}

	// empty dir -> first candidate
	res, err := resolveSettingsDir(recordingSettings{}, cands, false, "")
	if err != nil || !pathEqual(res.Path, share) {
		t.Fatalf("empty dir want share, got %+v err=%v", res, err)
	}
	// explicit candidate accepted
	res, err = resolveSettingsDir(recordingSettings{Dir: acc}, cands, false, "")
	if err != nil || !pathEqual(res.Path, acc) {
		t.Fatalf("explicit candidate rejected: %+v err=%v", res, err)
	}
	// outside candidate rejected
	if _, err := resolveSettingsDir(recordingSettings{Dir: outside}, cands, false, ""); err == nil {
		t.Fatal("outside dir must be rejected")
	}
	if _, err := resolveSettingsDir(recordingSettings{Dir: filepath.Join(share, "sub")}, cands, false, ""); err == nil {
		t.Fatal("subdir outside candidate list must be rejected")
	}
	// symlink escape inside candidate dir (Unix only)
	if runtime.GOOS != "windows" {
		link := filepath.Join(share, "escape")
		if err := os.Symlink(outside, link); err == nil {
			if _, err := resolveSettingsDir(recordingSettings{Dir: link}, cands, false, ""); err == nil {
				t.Fatal("symlink escape must be rejected (resolved target outside candidates)")
			}
		}
	}
	// desktop allowAnyDir accepts temp dir but rejects system dirs
	res, err = resolveSettingsDir(recordingSettings{Dir: outside}, cands, true, "")
	if err != nil || !pathEqual(res.Path, canonicalDir(outside)) {
		t.Fatalf("desktop dir rejected: got=%q want=%q err=%v", res.Path, canonicalDir(outside), err)
	}
	blocked := "/etc/imi-lan-test"
	if runtime.GOOS == "windows" {
		blocked = `C:\Windows\imi-lan-test`
	}
	if _, err := resolveSettingsDir(recordingSettings{Dir: blocked}, cands, true, ""); err == nil {
		t.Fatalf("desktop system dir must be rejected: %s", blocked)
	}
}

func TestResolveSettingsDirDesktopDefaultDir(t *testing.T) {
	// 桌面 allowAny 模式：Dir 为空且无候选时，回退到 defaultDir，不应报飞牛授权错。
	defaultDir := filepath.Join(t.TempDir(), "videos", "IMI-LAN")
	res, err := resolveSettingsDir(recordingSettings{}, nil, true, defaultDir)
	if err != nil {
		t.Fatalf("default dir should be accepted: %v", err)
	}
	// Windows 下 EvalSymlinks 会返回 8.3 短名，两侧都规范化后再比较。
	if !pathEqual(canonicalDir(res.Path), canonicalDir(defaultDir)) {
		t.Fatalf("want default dir %q, got %q", canonicalDir(defaultDir), res.Path)
	}
	if !isDir(defaultDir) {
		t.Fatal("default dir should be created")
	}
	// 无候选 + 非 allowAny 时仍应报飞牛授权错（fnOS 语义不变）
	if _, err := resolveSettingsDir(recordingSettings{}, nil, false, defaultDir); err == nil {
		t.Fatal("fnOS mode with no candidates must still error")
	}
}

func TestWritableProbe(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "newdir")
	if err := validateWritableDir(dir); err != nil {
		t.Fatalf("should create and pass: %v", err)
	}
	if !isDir(dir) {
		t.Fatal("dir not created")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 0 {
		t.Fatalf("probe file left behind: %v", entries)
	}
	if runtime.GOOS != "windows" {
		ro := filepath.Join(t.TempDir(), "ro")
		if err := os.Mkdir(ro, 0o555); err == nil {
			defer os.Chmod(ro, 0o755)
			// root ignores permissions; skip only when running as root
			if os.Geteuid() != 0 {
				if err := validateWritableDir(ro); err == nil {
					t.Fatal("read-only dir should fail")
				}
			}
		}
	}
}
