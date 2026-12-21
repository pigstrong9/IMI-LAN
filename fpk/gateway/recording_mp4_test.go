package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

func testMP4Box(typ string, payload []byte) []byte {
	b := make([]byte, 8+len(payload))
	binary.BigEndian.PutUint32(b[:4], uint32(len(b)))
	copy(b[4:8], typ)
	copy(b[8:], payload)
	return b
}

// buildTestMP4 构造最小合法 MP4 夹具：ftyp + free + mdat + moov(mvhd v0)。
func buildTestMP4(durationSecs int) []byte {
	ftyp := testMP4Box("ftyp", []byte("isom\x00\x00\x00\x00isom"))
	free := testMP4Box("free", []byte{0, 0, 0, 0})
	mdat := testMP4Box("mdat", []byte("0123456789abcdef"))
	body := make([]byte, 100)
	body[0] = 0 // version 0
	binary.BigEndian.PutUint32(body[12:16], 1000)
	binary.BigEndian.PutUint32(body[16:20], uint32(durationSecs)*1000)
	mvhd := testMP4Box("mvhd", body)
	moov := testMP4Box("moov", mvhd)
	out := make([]byte, 0, len(ftyp)+len(free)+len(mdat)+len(moov))
	out = append(out, ftyp...)
	out = append(out, free...)
	out = append(out, mdat...)
	out = append(out, moov...)
	return out
}

// buildTestMP4V1 构造 mvhd version=1（64 位时长）的最小 MP4 夹具。
func buildTestMP4V1(durationSecs int) []byte {
	mdat := testMP4Box("mdat", []byte("data"))
	body := make([]byte, 112)
	body[0] = 1
	binary.BigEndian.PutUint32(body[20:24], 1000)
	binary.BigEndian.PutUint64(body[24:32], uint64(durationSecs)*1000)
	mvhd := testMP4Box("mvhd", body)
	moov := testMP4Box("moov", mvhd)
	out := make([]byte, 0, len(mdat)+len(moov))
	out = append(out, mdat...)
	out = append(out, moov...)
	return out
}

func TestProbeMP4DurationSecs(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, data []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o640); err != nil {
			t.Fatal(err)
		}
		return p
	}
	valid := buildTestMP4(300)
	if got := probeMP4DurationSecs(write("v0.mp4", valid)); got != 300 {
		t.Fatalf("v0 fixture duration=%d want 300", got)
	}
	if got := probeMP4DurationSecs(write("v1.mp4", buildTestMP4V1(1800))); got != 1800 {
		t.Fatalf("v1 fixture duration=%d want 1800", got)
	}
	if got := probeMP4DurationSecs(write("zero.mp4", buildTestMP4(0))); got != 0 {
		t.Fatalf("zero duration fixture should be unknown, got %d", got)
	}
	if got := probeMP4DurationSecs(write("junk.mp4", []byte("12345"))); got != 0 {
		t.Fatalf("junk fixture should be unknown, got %d", got)
	}
	if got := probeMP4DurationSecs(write("trunc.mp4", valid[:20])); got != 0 {
		t.Fatalf("truncated fixture should be unknown, got %d", got)
	}
	if got := probeMP4DurationSecs(filepath.Join(dir, "missing.mp4")); got != 0 {
		t.Fatalf("missing file should be unknown, got %d", got)
	}
}

func TestListRecordingSegmentsWithDuration(t *testing.T) {
	dir := t.TempDir()
	camDir := filepath.Join(dir, "cam_1")
	if err := os.MkdirAll(camDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(camDir, "20261220-230000.mp4"), buildTestMP4(300), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(camDir, "20261220-230500.mp4"), buildTestMP4(60), 0o640); err != nil {
		t.Fatal(err)
	}
	// 损坏/仍在写入的分片探测不到时长，应为 0 而不是瞎猜
	if err := os.WriteFile(filepath.Join(camDir, "20261220-231000.mp4"), []byte("incomplete"), 0o640); err != nil {
		t.Fatal(err)
	}
	segs, err := listRecordingSegmentsWithDuration(dir, "cam_1", "cam_1")
	if err != nil {
		t.Fatal(err)
	}
	if len(segs) != 3 {
		t.Fatalf("want 3 segments, got %+v", segs)
	}
	byName := map[string]int64{}
	for _, s := range segs {
		byName[s.Name] = s.DurationSec
	}
	if byName["20261220-230500.mp4"] != 60 || byName["20261220-230000.mp4"] != 300 || byName["20261220-231000.mp4"] != 0 {
		t.Fatalf("unexpected durations: %+v", byName)
	}
	// 不探测路径（清理/统计）不应读盘填充时长
	plain, err := listRecordingSegments(dir, "cam_1", "cam_1")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range plain {
		if s.DurationSec != 0 {
			t.Fatalf("listRecordingSegments should not probe durations: %+v", s)
		}
	}
}
