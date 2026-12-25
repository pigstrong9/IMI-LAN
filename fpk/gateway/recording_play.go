package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// 回放转码缓存目录（位于录像根目录下，隐藏目录，不参与分片列举与保留清理的扫描）。
const transcodeDirName = ".transcode"

// 全局转码并发上限：libopenh264 软编占用大量 CPU，限制同时运行的转码数量。
const transcodeMaxConcurrent = 2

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
// 复制文件已有的 AAC，兼容旧无声分片，宽度限制 1280 并保持偶数高度。
func buildPlayArgs(input, output string) []string {
	return []string{
		"-hide_banner",
		"-loglevel", "error",
		"-nostdin",
		"-y",
		"-i", input,
		"-map", "0:v:0", "-map", "0:a:0?", "-c:a", "copy",
		"-c:v", "libopenh264",
		"-b:v", "1200k",
		"-vf", "scale='min(1280,iw)':-2",
		"-pix_fmt", "yuv420p",
		"-movflags", "+faststart",
		"-f", "mp4",
		output,
	}
}

// removeTranscodeCache 删除某分片的转码缓存（不存在或缓存目录不安全则跳过）。
func removeTranscodeCache(dir, camera, name string) {
	if !recordingSegmentRe.MatchString(name) {
		return
	}
	camDir, err := realSubdir(dir, transcodeDirName, camera)
	if err != nil {
		return
	}
	_ = os.Remove(filepath.Join(camDir, name))
}

// sourceExists 判断某摄像头分片是否仍存在。folder 由设置解析（可能是中文目录名），
// 用 segmentFilePath 兼容日期子目录与平铺两种布局；同时拒绝符号链接与非法路径。
type sourceExistsFn func(camera, name string) bool

// sweepTranscodeCache 清理无主的转码缓存：源分片已不存在的缓存文件，以及
// 超过 15 分钟残留的转码临时文件（较新的临时文件可能正在被 ffmpeg 写入，跳过）。
// sourceExists 为 nil 时回退到旧平铺判断（仅供兼容测试夹具）。返回删除的文件数。
func sweepTranscodeCache(dir string, sourceExists sourceExistsFn) int {
	root := filepath.Join(dir, transcodeDirName)
	// .transcode 本身若是指向外部目录的符号链接，直接放弃清理，避免删除共享目录外的文件。
	if st, err := os.Lstat(root); err != nil || st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return 0
	}
	cams, err := os.ReadDir(root)
	if err != nil {
		return 0
	}
	if sourceExists == nil {
		sourceExists = func(camera, name string) bool {
			_, err := os.Stat(filepath.Join(dir, camera, name))
			return err == nil
		}
	}
	removed := 0
	for _, ce := range cams {
		if !ce.IsDir() || ce.Type()&os.ModeSymlink != 0 {
			continue
		}
		cam := ce.Name()
		camDir := filepath.Join(root, cam)
		entries, err := os.ReadDir(camDir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || e.Type()&os.ModeSymlink != 0 {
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
			// 用设置解析后的真实目录判断源是否存在：中文目录 + 日期归档后源在
			// dir/<folder>/<YYYYMMDD>/<name>，旧平铺判断会误删有效缓存。
			if !sourceExists(cam, name) {
				if os.Remove(full) == nil {
					removed++
				}
			}
		}
	}
	return removed
}

// transcodeCacheMaxBytes 是 .transcode 缓存的总容量上限（2 GiB）。
// 超过时按修改时间从旧到新淘汰普通缓存文件（跳过 .play- 临时文件与正在被读的文件）。
const transcodeCacheMaxBytes int64 = 2 << 30

// pruneTranscodeCacheBySize 在缓存总量超过上限时按 LRU 删除最旧缓存，返回删除数。
func pruneTranscodeCacheBySize(dir string, maxBytes int64) int {
	if maxBytes <= 0 {
		maxBytes = transcodeCacheMaxBytes
	}
	root := filepath.Join(dir, transcodeDirName)
	if st, err := os.Lstat(root); err != nil || st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return 0
	}
	type item struct {
		path string
		size int64
		mod  time.Time
	}
	var items []item
	var total int64
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, ".play-") || !recordingSegmentRe.MatchString(name) {
			return nil
		}
		info, e := d.Info()
		if e != nil || !info.Mode().IsRegular() {
			return nil
		}
		items = append(items, item{path: p, size: info.Size(), mod: info.ModTime()})
		total += info.Size()
		return nil
	})
	if total <= maxBytes {
		return 0
	}
	sort.Slice(items, func(i, j int) bool { return items[i].mod.Before(items[j].mod) })
	removed := 0
	for _, it := range items {
		if total <= maxBytes {
			break
		}
		if os.Remove(it.path) == nil {
			total -= it.size
			removed++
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
	// 缓存目录若已存在，必须是录像根下的真实目录（拒绝 .transcode/<camera> 符号链接）。
	if safeDir, err := realSubdir(dir, transcodeDirName, camera); err == nil {
		cache = filepath.Join(safeDir, name)
		if st, statErr := os.Stat(cache); statErr == nil && st.Mode().IsRegular() && st.Size() > 0 {
			return cache, nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("转码缓存目录不可用：%v", err)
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

	// 全局并发闸门：未初始化时惰性创建（兼容测试直接构造 recordingService）。
	if s.transcodeSem == nil {
		s.playMu.Lock()
		if s.transcodeSem == nil {
			s.transcodeSem = make(chan struct{}, transcodeMaxConcurrent)
		}
		s.playMu.Unlock()
	}
	s.transcodeSem <- struct{}{}
	defer func() { <-s.transcodeSem }()

	// 用注册时的 key 删除：runTranscode 失败时返回空串，若用被覆盖的 cache
	// 去 delete，真正 key 会残留且 job.err 永久保留，导致该分片重启前一直复用旧错误。
	key := cache
	out, err := s.runTranscode(key, input)
	job.err = err
	s.playMu.Lock()
	delete(s.playInflight, key)
	s.playMu.Unlock()
	close(job.done)
	if err != nil {
		return "", err
	}
	return out, nil
}

func (s *recordingService) runTranscode(cache, input string) (string, error) {
	name := filepath.Base(cache)
	root := filepath.Dir(filepath.Dir(filepath.Dir(cache)))
	camera := filepath.Base(filepath.Dir(cache))
	dir, err := ensureRealSubdir(root, transcodeDirName, camera)
	if err != nil {
		return "", fmt.Errorf("转码缓存目录不可用：%v", err)
	}
	cache = filepath.Join(dir, name)
	tmp, err := os.CreateTemp(dir, ".play-*.mp4")
	if err != nil {
		return "", fmt.Errorf("创建临时文件失败：%v", err)
	}
	tmpName := tmp.Name()
	_ = tmp.Close()

	// 不随单个请求 context 取消：用户切走/关闭页面时也尽量把缓存转完，下次可直接播放。
	// 但生命周期绑定服务 playCtx：网关关闭时 close() 取消它，exec.CommandContext 会
	// 立即终止 ffmpeg，避免孤儿进程与残留的 .play- 临时文件。
	base := s.playCtx
	if base == nil {
		base = context.Background() // 兼容直接构造 recordingService 的测试夹具
	}
	ctx, cancel := context.WithTimeout(base, 10*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, s.ffmpegPath, buildPlayArgs(input, tmpName)...)
	// 与录制进程共用同一套隔离：Linux 设进程组+Pdeathsig，Windows 加入 Job Object，
	// 确保网关被强杀时内核/NULL 设备一并回收转码子进程。
	configureChildProcess(cmd)
	tail := &tailBuffer{max: 2048}
	cmd.Stdout = tail
	cmd.Stderr = tail
	if err := cmd.Start(); err != nil {
		_ = os.Remove(tmpName)
		return "", fmt.Errorf("启动转码进程失败：%v", err)
	}
	// 登记进行中的转码命令，供 close() 显式收尾（不依赖 ctx 被观察到）。
	s.playMu.Lock()
	if s.playCmds == nil {
		s.playCmds = map[*exec.Cmd]struct{}{}
	}
	s.playCmds[cmd] = struct{}{}
	s.playMu.Unlock()
	defer func() {
		s.playMu.Lock()
		delete(s.playCmds, cmd)
		s.playMu.Unlock()
	}()
	if s.isolation != nil && cmd.Process != nil {
		if err := s.isolation.AssignPID(cmd.Process.Pid); err != nil {
			log.Printf("[recording] 将转码 ffmpeg(pid=%d) 加入进程隔离失败：%v", cmd.Process.Pid, err)
		}
	}
	err = cmd.Wait()
	if err != nil {
		_ = os.Remove(tmpName)
		msg := strings.TrimSpace(tail.String())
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
