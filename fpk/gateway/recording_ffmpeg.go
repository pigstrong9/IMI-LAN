package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type ffmpegProbe struct {
	Path    string
	Version string
}

// lookPath is replaceable for tests.
var lookPath = exec.LookPath

const (
	// RTSP 读超时（微秒）：上游小米连接在 Wi-Fi/UDP 抖动时会停流 10~40 秒，10s 超时会让
	// ffmpeg 刚好在重连完成前异常退出、录像被反复打断（issue #16）。放宽到 45s（与引擎
	// miss 生产者 40s 读超时 + 转码 45s 对齐），让 recorder 熬过典型停流窗口；上游真死时由
	// supervisor SIGINT 立即停止，不受该值影响。
	rtspReadTimeoutMicros = "45000000"
	segmentOutputPattern  = "%Y%m%d-%H%M%S.mp4"
)

// detectFFmpeg 依次尝试显式路径与 PATH 中的 ffmpeg，并执行 -version 确认可运行。
func detectFFmpeg(explicitPath string) (ffmpegProbe, error) {
	var candidates []string
	seen := map[string]bool{}
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		candidates = append(candidates, p)
	}
	if explicitPath != "" {
		add(explicitPath)
	}
	if p, err := lookPath("ffmpeg"); err == nil {
		add(p)
	}
	if len(candidates) == 0 {
		return ffmpegProbe{}, errors.New("未找到 ffmpeg（随包二进制缺失且 PATH 中没有 ffmpeg）")
	}
	var lastErr error
	for _, p := range candidates {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		cmd := exec.CommandContext(ctx, p, "-hide_banner", "-version")
		out, err := cmd.CombinedOutput()
		cancel()
		if err != nil {
			lastErr = fmt.Errorf("%s 无法运行：%w", p, err)
			continue
		}
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		ver := ""
		if len(lines) > 0 {
			ver = strings.TrimSpace(lines[0])
		}
		if ver == "" {
			lastErr = fmt.Errorf("%s -version 输出为空", p)
			continue
		}
		return ffmpegProbe{Path: p, Version: ver}, nil
	}
	if lastErr == nil {
		lastErr = errors.New("未找到可用的 ffmpeg")
	}
	return ffmpegProbe{}, lastErr
}

// buildSegmentArgs 构造 ffmpeg 参数（不含可执行文件本身）。
// 视频直接复制，音轨默认关闭，按关键帧切成 mp4 分片。
func buildSegmentArgs(ffmpegPath, rtspURL, camera, outDir string, segmentSecs int) []string {
	return segmentArgs(rtspURL, camera, outDir, segmentSecs, "")
}
func segmentArgs(rtspURL, camera, outDir string, segmentSecs int, audio string) []string {
	if segmentSecs < 1 {
		segmentSecs = 300
	}
	// ffmpeg 的 -strftime 1 会把整个输出模式当模板展开，目录段里若含 %Y 等
	// 指令会被错误展开。对非时间部分做 %% 转义，只保留结尾时间格式为单个 % 指令。
	escapeStrftime := func(s string) string { return strings.ReplaceAll(s, "%", "%%") }
	pattern := filepath.Join(escapeStrftime(outDir), escapeStrftime(camera), segmentOutputPattern)
	args := []string{
		"-hide_banner",
		"-loglevel", "warning",
		"-nostdin",
		"-rtsp_transport", "tcp",
		"-timeout", rtspReadTimeoutMicros,
		"-i", rtspURL,
		"-map", "0:v:0",
	}
	switch audio {
	case "copy":
		args = append(args, "-map", "0:a:0?", "-c:a", "copy")
	case "aac":
		args = append(args, "-map", "0:a:0?", "-c:a", "aac", "-ar", "16000", "-ac", "1", "-b:a", "32k")
	default:
		args = append(args, "-an")
	}
	if audio != "" {
		// The bundled FFmpeg skips stats_mux_pre on stream copy. showinfo
		// observes packets without modifying them, including copied AAC.
		args = append(args, "-nostats", "-loglevel", "level+info", "-bsf:a:0", "showinfo")
	}
	return append(args,
		"-c:v", "copy",
		"-f", "segment",
		"-segment_time", strconv.Itoa(segmentSecs),
		"-segment_format", "mp4",
		"-reset_timestamps", "1",
		"-strftime", "1",
		pattern,
	)
}

func buildStreamRTSPURL(rtspBase, name string) string {
	return strings.TrimRight(rtspBase, "/") + "/" + url.PathEscape(name)
}
