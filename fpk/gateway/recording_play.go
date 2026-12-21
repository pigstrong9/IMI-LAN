package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// 回放转码缓存目录（位于录像根目录下，隐藏目录，不参与分片列举与保留清理的扫描）。
const transcodeDirName = ".transcode"

var errPlayFFmpegUnavailable = errors.New("转码服务不可用（未检测到 ffmpeg）")

// transcodeCachePath 返回某分片的转码缓存文件路径。
func transcodeCachePath(dir, camera, name string) string {
	return filepath.Join(dir, transcodeDirName, camera, name)
}

// playJob 记录一次进行中的转码，供并发请求等待并取回结果。
type playJob struct {
	done chan struct{}
	err  error
}

// buildPlayArgs 构造回放转码参数：摄像头原始流多为 HEVC（常见 hev1 封装），
// 浏览器普遍不能解码，统一用随包的 LGPL ffmpeg（libopenh264）转成 H.264 MP4。
// 只保留视频轨（录制时本来就没录音频），宽度限制 1280 并保持偶数高度。
func buildPlayArgs(input, output string) []string {
	return []string{
		"-hide_banner",
		"-loglevel", "error",
		"-nostdin",
		"-y",
		"-i", input,
		"-an",
		"-c:v", "libopenh264",
		"-b:v", "1200k",
		"-vf", "scale='min(1280,iw)':-2",
		"-pix_fmt", "yuv420p",
		"-movflags", "+faststart",
		"-f", "mp4",
		output,
	}
}

// removeTranscodeCache 删除某分片的转码缓存（不存在则忽略）。
func removeTranscodeCache(dir, camera, name string) {
	_ = os.Remove(transcodeCachePath(dir, camera, name))
}

// sweepTranscodeCache 清理无主的转码缓存：源分片已不存在的缓存文件，以及
// 超过 15 分钟残留的转码临时文件（较新的临时文件可能正在被 ffmpeg 写入，跳过）。
// 返回删除的文件数。
func sweepTranscodeCache(dir string) int {
	root := filepath.Join(dir, transcodeDirName)
	cams, err := os.ReadDir(root)
	if err != nil {
		return 0
	}
	removed := 0
	for _, ce := range cams {
		if !ce.IsDir() {
			continue
		}
		cam := ce.Name()
		camDir := filepath.Join(root, cam)
		entries, err := os.ReadDir(camDir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			name := e.Name()
			full := filepath.Join(camDir, name)
			if strings.HasPrefix(name, ".play-") {
				info, err := e.Info()
				if err == nil && time.Since(info.ModTime()) > 15*time.Minute {
					if os.Remove(full) == nil {
						removed++
					}
				}
				continue
			}
			if !recordingSegmentRe.MatchString(name) {
				continue
			}
			if _, err := os.Stat(filepath.Join(dir, cam, name)); errors.Is(err, os.ErrNotExist) {
				if os.Remove(full) == nil {
					removed++
				}
			}
		}
	}
	return removed
}

// handlePlay 提供浏览器可播放的分片：命中缓存直接返回；未命中先用 ffmpeg 转码落盘，
// 再走 http.ServeContent（支持 Range，可段内拖动）。同一分片的并发请求只转码一次。
func (s *recordingService) handlePlay(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeRecordingError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	q := r.URL.Query()
	camera, name := q.Get("camera"), q.Get("name")
	if !recordingNameRe.MatchString(camera) {
		writeRecordingError(w, http.StatusBadRequest, fmt.Sprintf("摄像头名不合法：%q", camera))
		return
	}
	_, _, _, dir, _, _, _, _, _ := s.mgr.fullSnapshot()
	if dir == "" {
		writeRecordingError(w, http.StatusConflict, "存储目录不可用")
		return
	}
	input, err := segmentFilePath(dir, s.currentSettings().folderFor(camera), name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeRecordingError(w, http.StatusNotFound, "录像文件不存在")
			return
		}
		writeRecordingError(w, http.StatusBadRequest, err.Error())
		return
	}
	// 正在写入的分片没有写完 moov，ffmpeg 无法读取，直接明确拒绝
	if name == s.activeFileFor(camera) {
		writeRecordingError(w, http.StatusConflict, "该分片正在录制中，录制完成后可回放")
		return
	}

	cache, err := s.ensurePlayCache(dir, camera, name, input)
	if err != nil {
		if errors.Is(err, errPlayFFmpegUnavailable) {
			writeRecordingError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		writeRecordingError(w, http.StatusInternalServerError, err.Error())
		return
	}
	f, err := os.Open(cache)
	if err != nil {
		writeRecordingError(w, http.StatusInternalServerError, "无法打开转码文件")
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		writeRecordingError(w, http.StatusInternalServerError, "转码文件不可用")
		return
	}
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, st.ModTime(), f)
}

func (s *recordingService) ensurePlayCache(dir, camera, name, input string) (string, error) {
	cache := transcodeCachePath(dir, camera, name)
	if st, err := os.Stat(cache); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
		return cache, nil
	}
	if !s.ffmpegAvailable || s.ffmpegPath == "" {
		return "", errPlayFFmpegUnavailable
	}

	s.playMu.Lock()
	if job, ok := s.playInflight[cache]; ok {
		s.playMu.Unlock()
		<-job.done
		if job.err == nil {
			if st, err := os.Stat(cache); err == nil && st.Size() > 0 {
				return cache, nil
			}
		}
		return "", job.err
	}
	if s.playInflight == nil {
		s.playInflight = map[string]*playJob{}
	}
	job := &playJob{done: make(chan struct{})}
	s.playInflight[cache] = job
	s.playMu.Unlock()

	cache, err := s.runTranscode(cache, input)
	job.err = err
	s.playMu.Lock()
	delete(s.playInflight, cache)
	s.playMu.Unlock()
	close(job.done)
	if err != nil {
		return "", err
	}
	return cache, nil
}

func (s *recordingService) runTranscode(cache, input string) (string, error) {
	dir := filepath.Dir(cache)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", fmt.Errorf("创建转码缓存目录失败：%v", err)
	}
	tmp, err := os.CreateTemp(dir, ".play-*.mp4")
	if err != nil {
		return "", fmt.Errorf("创建临时文件失败：%v", err)
	}
	tmpName := tmp.Name()
	_ = tmp.Close()

	// 不随请求 context 取消：用户切走/关闭页面时也尽量把缓存转完，下次可直接播放
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, s.ffmpegPath, buildPlayArgs(input, tmpName)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		_ = os.Remove(tmpName)
		msg := strings.TrimSpace(string(out))
		if len(msg) > 240 {
			msg = msg[len(msg)-240:]
		}
		if msg != "" {
			return "", fmt.Errorf("转码失败：%v（%s）", err, msg)
		}
		return "", fmt.Errorf("转码失败：%v", err)
	}
	if err := os.Rename(tmpName, cache); err != nil {
		_ = os.Remove(tmpName)
		return "", fmt.Errorf("写入转码缓存失败：%v", err)
	}
	return cache, nil
}
