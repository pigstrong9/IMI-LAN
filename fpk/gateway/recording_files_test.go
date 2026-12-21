package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func writeSegment(t *testing.T, dir, camera, name string, size int) recordingSegment {
	t.Helper()
	camDir := filepath.Join(dir, camera)
	if err := os.MkdirAll(camDir, 0o750); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, size)
	if err := os.WriteFile(filepath.Join(camDir, name), data, 0o640); err != nil {
		t.Fatal(err)
	}
	start, ok := parseSegmentStart(name, time.Local)
	if !ok {
		t.Fatalf("bad test segment name %q", name)
	}
	return recordingSegment{Camera: camera, Name: name, Start: start, Size: int64(size)}
}

func TestParseAndListRecordingSegments(t *testing.T) {
	dir := t.TempDir()
	cam := "cam_1"
	if err := os.MkdirAll(filepath.Join(dir, cam, "subdir"), 0o750); err != nil {
		t.Fatal(err)
	}
	writeSegment(t, dir, cam, "20261220-230000.mp4", 10)
	writeSegment(t, dir, cam, "20261220-230500.mp4", 20)
	if err := os.WriteFile(filepath.Join(dir, cam, "junk.mp4"), []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, cam, "20261220-230100.mp4.bak"), []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, cam, "20261340-999999.mp4"), []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
	segs, err := listRecordingSegments(dir, cam, cam)
	if err != nil {
		t.Fatal(err)
	}
	if len(segs) != 2 {
		t.Fatalf("want 2 segments, got %+v", segs)
	}
	if segs[0].Name != "20261220-230500.mp4" || segs[1].Name != "20261220-230000.mp4" {
		t.Fatalf("not sorted newest first: %+v", segs)
	}
	if segs[0].Size != 20 || segs[0].Camera != cam {
		t.Fatalf("bad segment fields: %+v", segs[0])
	}
	if segs, err := listRecordingSegments(dir, "missing_cam", "missing_cam"); err != nil || len(segs) != 0 {
		t.Fatalf("missing camera dir should be empty: %v %v", segs, err)
	}
	if _, err := listRecordingSegments(dir, "../evil", "../evil"); err == nil {
		t.Fatal("bad camera name should error")
	}
}

func seg(name string, ageDays int, size int64, now time.Time) recordingSegment {
	start, _ := parseSegmentStart(name, time.Local)
	return recordingSegment{Name: name, Start: start, Size: size}
}

func TestPruneRetentionDays(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.Local)
	segs := []recordingSegment{
		seg("20261220-100000.mp4", 0, 50, now),
		seg("20261215-100000.mp4", 5, 50, now),
		seg("20261211-100000.mp4", 9, 50, now),
		seg("20261210-100000.mp4", 10, 50, now),
	}
	// now baseline sanity: Start fields generated from names
	if !segs[0].Start.Equal(time.Date(2026, 12, 20, 10, 0, 0, 0, time.Local)) {
		t.Fatal("bad test fixture")
	}
	rm := prunableSegments(segs, now, 7, 0, "")
	if len(rm) != 2 {
		t.Fatalf("want 2 pruned, got %+v", rm)
	}
	if rm[0].Name != "20261210-100000.mp4" || rm[1].Name != "20261211-100000.mp4" {
		t.Fatalf("want oldest-first order, got %+v", rm)
	}
	// 6 days ago stays; active never removed even if old
	segs[2].Name = "20261211-100000.mp4"
	if rm := prunableSegments(segs, now, 7, 0, "20261210-100000.mp4"); len(rm) != 1 || rm[0].Name != "20261211-100000.mp4" {
		t.Fatalf("active should be protected: %+v", rm)
	}
}

func TestPruneMaxBytes(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.Local)
	segs := []recordingSegment{
		seg("20261220-110000.mp4", 0, 100, now),
		seg("20261220-100000.mp4", 0, 100, now),
		seg("20261220-090000.mp4", 0, 100, now),
	}
	rm := prunableSegments(segs, now, 7, 150, "")
	if len(rm) != 2 || rm[0].Name != "20261220-090000.mp4" || rm[1].Name != "20261220-100000.mp4" {
		t.Fatalf("want oldest two removed, got %+v", rm)
	}
	if rm := prunableSegments(segs, now, 7, 0, ""); len(rm) != 0 {
		t.Fatalf("limit 0 must not prune: %+v", rm)
	}
	if rm := prunableSegments(segs, now, 7, 300, ""); len(rm) != 0 {
		t.Fatalf("at limit must not prune: %+v", rm)
	}
}

func TestPruneNeverDeletesActiveOrFuture(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.Local)
	future := recordingSegment{Name: "20261221-000000.mp4", Start: now.Add(24 * time.Hour), Size: 1000}
	oldActive := seg("20261201-000000.mp4", 19, 1000, now)
	segs := []recordingSegment{
		future,
		seg("20261220-110000.mp4", 0, 100, now),
		oldActive,
		seg("20261201-010000.mp4", 19, 1000, now),
	}
	rm := prunableSegments(segs, now, 7, 10000, oldActive.Name)
	for _, s := range rm {
		if s.Name == oldActive.Name || s.Name == future.Name {
			t.Fatalf("must keep active/future: %+v", rm)
		}
	}
	// only the non-active expired segment should be removable
	if len(rm) != 1 || rm[0].Name != "20261201-010000.mp4" {
		t.Fatalf("unexpected pruned set: %+v", rm)
	}
}

func TestSegmentFilePathTraversal(t *testing.T) {
	dir := t.TempDir()
	good := writeSegment(t, dir, "cam_1", "20261220-230000.mp4", 10)
	got, err := segmentFilePath(dir, "cam_1", good.Name)
	if err != nil {
		t.Fatal(err)
	}
	if !pathEqual(got, filepath.Join(dir, "cam_1", good.Name)) {
		t.Fatalf("unexpected path %q", got)
	}
	badNames := []string{"../x.mp4", "a/b.mp4", "20261220-230000.mp4.bak", "2026122-230000.mp4", "20261220-230000.mp4/..", ""}
	for _, n := range badNames {
		if _, err := segmentFilePath(dir, "cam_1", n); err == nil {
			t.Fatalf("bad name %q accepted", n)
		}
	}
	badCams := []string{"..", ".hidden", "a/b", "", "a\\b"}
	for _, c := range badCams {
		if _, err := segmentFilePath(dir, c, good.Name); err == nil {
			t.Fatalf("bad camera %q accepted", c)
		}
	}
	if _, err := segmentFilePath(dir, "cam_1", "20261220-235959.mp4"); !os.IsNotExist(err) {
		t.Fatalf("missing file should return IsNotExist, got %v", err)
	}
	if runtime.GOOS != "windows" {
		link := filepath.Join(dir, "cam_1", "20261220-230001.mp4")
		if err := os.Symlink(filepath.Join(dir, "cam_1", good.Name), link); err == nil {
			if _, err := segmentFilePath(dir, "cam_1", "20261220-230001.mp4"); err == nil {
				t.Fatal("symlink segment must be rejected")
			}
		}
	}
}

func TestDirUsageBytes(t *testing.T) {
	dir := t.TempDir()
	writeSegment(t, dir, "cam_1", "20261220-230000.mp4", 12)
	writeSegment(t, dir, "cam_1", "20261220-230100.mp4", 8)
	writeSegment(t, dir, "cam_2", "20261220-230000.mp4", 5)
	got, err := dirUsageBytes(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got != 25 {
		t.Fatalf("want 25 bytes, got %d", got)
	}
	empty, err := dirUsageBytes(filepath.Join(dir, "nope"))
	if err != nil || empty != 0 {
		t.Fatalf("missing dir should be 0: %d %v", empty, err)
	}
}

func TestSegmentFilePathRejectsParentSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink test requires Unix")
	}
	root := t.TempDir()
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(outside, 0o750); err != nil {
		t.Fatal(err)
	}
	name := "20261221-090000.mp4"
	if err := os.WriteFile(filepath.Join(outside, name), []byte("secret"), 0o640); err != nil {
		t.Fatal(err)
	}
	// camDir 指向外部目录的符号链接
	camLink := filepath.Join(root, "cam_1")
	if err := os.Symlink(outside, camLink); err != nil {
		t.Fatal(err)
	}
	if _, err := segmentFilePath(root, "cam_1", name); err == nil {
		t.Fatal("symlinked camDir must be rejected")
	}
	// 真实目录，但日期子目录为链接
	realCam := filepath.Join(root, "cam_2")
	if err := os.MkdirAll(realCam, 0o750); err != nil {
		t.Fatal(err)
	}
	dateLink := filepath.Join(realCam, "20261221")
	if err := os.Symlink(outside, dateLink); err != nil {
		t.Fatal(err)
	}
	if _, err := segmentFilePath(root, "cam_2", name); err == nil {
		t.Fatal("symlinked date dir must be rejected")
	}
	// listRecordingSegments 同样不能跟随 camDir 链接
	if _, err := listRecordingSegments(root, "cam_1", "cam_1"); err == nil {
		t.Fatal("listRecordingSegments must reject symlinked camDir")
	}
}
