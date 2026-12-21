package main

import (
	"net/url"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestBuildSegmentArgs(t *testing.T) {
	outDir := "/vol1/@appshare/imi-lan/recordings"
	args := buildSegmentArgs("/app/bin/ffmpeg", "rtsp://127.0.0.1:8554/cam_1", "cam_1", outDir, 300)
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"-hide_banner", "-loglevel warning", "-nostdin",
		"-rtsp_transport tcp", "-timeout 45000000", "-i rtsp://127.0.0.1:8554/cam_1",
		"-map 0:v:0", "-an", "-c:v copy",
		"-f segment", "-segment_time 300", "-segment_format mp4",
		"-reset_timestamps 1", "-strftime 1",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in %q", want, joined)
		}
	}
	last := args[len(args)-1]
	if want := filepath.Join(outDir, "cam_1", "%Y%m%d-%H%M%S.mp4"); last != want {
		t.Fatalf("output pattern=%q want %q", last, want)
	}
}

func TestBuildSegmentArgsEscapesName(t *testing.T) {
	args := buildSegmentArgs("ffmpeg", "rtsp://127.0.0.1:8554/"+url.PathEscape("cam 1"), "cam 1", "/tmp/r", 60)
	if !strings.Contains(strings.Join(args, " "), "rtsp://127.0.0.1:8554/cam%201") {
		t.Fatal("stream name not escaped")
	}
	// invalid segment seconds fall back to 300
	args = buildSegmentArgs("ffmpeg", "rtsp://x/y", "c", "/tmp", 0)
	if !strings.Contains(strings.Join(args, " "), "-segment_time 300") {
		t.Fatal("default segment time not applied")
	}
}

func TestBuildStreamRTSPURL(t *testing.T) {
	got := buildStreamRTSPURL("rtsp://127.0.0.1:8554/", "cam_1")
	if got != "rtsp://127.0.0.1:8554/cam_1" {
		t.Fatalf("got %q", got)
	}
	got = buildStreamRTSPURL("rtsp://127.0.0.1:8554", "cam 1")
	if got != "rtsp://127.0.0.1:8554/cam%201" {
		t.Fatalf("got %q", got)
	}
}

func TestDetectFFmpegMissing(t *testing.T) {
	old := lookPath
	lookPath = func(string) (string, error) { return "", exec.ErrNotFound }
	t.Cleanup(func() { lookPath = old })
	if _, err := detectFFmpeg("/definitely/missing/ffmpeg"); err == nil {
		t.Fatal("want error")
	}
}

func TestDetectFFmpegSystem(t *testing.T) {
	p, err := detectFFmpeg("")
	if err != nil {
		t.Skipf("no system ffmpeg: %v", err)
	}
	if p.Path == "" || !strings.Contains(strings.ToLower(p.Version), "ffmpeg version") {
		t.Fatalf("unexpected probe: %+v", p)
	}
}

func TestDiskFreeBytesCurrentOS(t *testing.T) {
	free, total, err := diskFreeBytes(t.TempDir())
	if err != nil {
		t.Skipf("diskFreeBytes unsupported: %v", err)
	}
	if total == 0 || free > total {
		t.Fatalf("bad statfs: free=%d total=%d", free, total)
	}
}

func TestGracefulInterruptFlag(t *testing.T) {
	if runtime.GOOS == "linux" && !gracefulInterrupt {
		t.Fatal("linux must support graceful interrupt")
	}
	_ = time.Second
}

func TestBuildSegmentArgsEscapesPercentInPaths(t *testing.T) {
	args := buildSegmentArgs("ffmpeg", "rtsp://x/y", "客厅%Y", "/data/100%共享", 60)
	last := args[len(args)-1]
	// 目录段中的 % 必须被转义为 %%，仅结尾时间格式保留单个 %。
	want := filepath.Join("/data/100%%共享", "客厅%%Y", "%Y%m%d-%H%M%S.mp4")
	if last != want {
		t.Fatalf("pattern=%q want %q", last, want)
	}
}

func TestSanitizeFolderNameStripsPercent(t *testing.T) {
	for _, raw := range []string{"客厅%Y", "100%共享", "a%m%db"} {
		got := sanitizeFolderName(raw)
		if strings.Contains(got, "%") {
			t.Fatalf("sanitizeFolderName(%q)=%q still contains %%", raw, got)
		}
		if !validFolderName(got) {
			t.Fatalf("sanitized %q is not valid: %q", raw, got)
		}
	}
	if validFolderName("a%b") {
		t.Fatal("validFolderName must reject %")
	}
}
