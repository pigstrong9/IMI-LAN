package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	stateRecording = "recording"
	stateIdle      = "idle"
	stateBackoff   = "backoff"
	stateError     = "error"
	stateDisabled  = "disabled"
)

// managedProc 抽象一个 ffmpeg 子进程，便于监督器单测注入假实现。
type managedProc interface {
	Wait() error
	Terminate(grace time.Duration) error
}

type procTailer interface {
	Tail() string
}

type recorderDeps struct {
	ffmpegPath string
	rtspBase   string

	inspectAudio func(context.Context, string, string) (string, string)
	startProc    func(args []string) (managedProc, error)
	listStreams  func() (map[string]string, error)
	now          func() time.Time
	logf         func(format string, args ...any)
	isolation    processIsolation
	diskFree     func(path string) (free, total uint64, err error)

	stopGrace     time.Duration
	stableAfter   time.Duration
	backoffDelays []time.Duration
	streamEvery   time.Duration
	pruneEvery    time.Duration
	diskEvery     time.Duration
	organizeEvery time.Duration
	minFree       uint64
	recoverFree   uint64
}

func (d *recorderDeps) withDefaults() {
	if d.inspectAudio == nil {
		d.inspectAudio = inspectAudio
	}
	if d.now == nil {
		d.now = time.Now
	}
	if d.logf == nil {
		d.logf = log.Printf
	}
	if d.stopGrace <= 0 {
		d.stopGrace = 5 * time.Second
	}
	if d.stableAfter <= 0 {
		d.stableAfter = 60 * time.Second
	}
	if len(d.backoffDelays) == 0 {
		d.backoffDelays = []time.Duration{2 * time.Second, 5 * time.Second, 10 * time.Second, 30 * time.Second}
	}
	if d.streamEvery <= 0 {
		d.streamEvery = 5 * time.Second
	}
	if d.pruneEvery <= 0 {
		d.pruneEvery = 5 * time.Minute
	}
	if d.diskEvery <= 0 {
		d.diskEvery = 60 * time.Second
	}
	if d.organizeEvery <= 0 {
		d.organizeEvery = 20 * time.Second
	}
	if d.minFree == 0 {
		d.minFree = 1 << 30
	}
	if d.recoverFree == 0 {
		d.recoverFree = 2 << 30
	}
	if d.rtspBase == "" {
		d.rtspBase = "rtsp://127.0.0.1:8554"
	}
	if d.listStreams == nil {
		d.listStreams = func() (map[string]string, error) { return nil, nil }
	}
	if d.diskFree == nil {
		d.diskFree = diskFreeBytes
	}
	if d.startProc == nil {
		d.startProc = defaultStartProc(d.ffmpegPath, d.isolation, d.logf)
	}
}

type cameraStatus struct {
	AudioState   string    `json:"audio_state"`
	AudioWarning string    `json:"audio_warning,omitempty"`
	Name         string    `json:"name"`
	Enabled      bool      `json:"enabled"`
	Label        string    `json:"label,omitempty"`
	Folder       string    `json:"folder,omitempty"`
	State        string    `json:"state"`
	Since        time.Time `json:"since"`
	LastError    string    `json:"last_error"`
	Restarts     int       `json:"restarts"`
	ActiveFile   string    `json:"active_file"`
}

type cameraRuntime struct {
	audio     audioRuntime
	name      string
	state     string
	since     time.Time
	lastError string
	restarts  int

	proc           managedProc
	gen            int
	stopRequested  bool
	restartWanted  bool
	runStart       time.Time
	runningDir     string
	runningFolder  string
	runningSegs    int
	lastSourceHash string

	backoffIdx int
	timer      *time.Timer
	timerToken int
	timerAt    time.Time
}

type procExitEvent struct {
	name string
	gen  int
	err  error
	tail string
}

type timerFiredEvent struct {
	name  string
	token int
}

type recordingManager struct {
	deps       recorderDeps
	candidates []dirCandidate
	allowAny   bool
	defaultDir string

	settings     recordingSettings
	effectiveDir string
	dirLabel     string
	dirWritable  bool
	dirError     string
	diskLow      bool
	freeBytes    uint64
	totalBytes   uint64
	usageBytes   int64 // 录像目录占用，低频刷新（prune/settings），不随每次只读快照 WalkDir

	streamNames  map[string]bool
	streamsHash  map[string]string
	streamsError string

	cams map[string]*cameraRuntime

	cmdCh     chan func()
	events    chan any
	stop      chan struct{}
	done      chan struct{}
	closeOnce sync.Once

	shuttingDown bool
}

func newRecordingManager(deps recorderDeps, initial recordingSettings, candidates []dirCandidate, allowAny bool, defaultDir string) *recordingManager {
	if deps.isolation == nil {
		if iso, err := newProcessIsolation(); err == nil {
			deps.isolation = iso
		} else {
			deps.logf("[recording] 创建进程隔离失败（将继续运行）：%v", err)
		}
	}
	deps.withDefaults()
	m := &recordingManager{
		deps:        deps,
		candidates:  candidates,
		allowAny:    allowAny,
		defaultDir:  defaultDir,
		streamNames: map[string]bool{},
		streamsHash: map[string]string{},
		cams:        map[string]*cameraRuntime{},
		cmdCh:       make(chan func()),
		events:      make(chan any, 128),
		stop:        make(chan struct{}),
		done:        make(chan struct{}),
	}
	go m.loop()
	m.call(func() {
		m.refreshStreamsLocked()
		m.applySettingsLocked(initial)
	})
	return m
}

func (m *recordingManager) loop() {
	defer close(m.done)
	streamT := time.NewTicker(m.deps.streamEvery)
	defer streamT.Stop()
	pruneT := time.NewTicker(m.deps.pruneEvery)
	defer pruneT.Stop()
	diskT := time.NewTicker(m.deps.diskEvery)
	defer diskT.Stop()
	orgT := time.NewTicker(m.deps.organizeEvery)
	defer orgT.Stop()
	for {
		select {
		case <-m.stop:
			m.shutdownLocked()
			return
		case fn := <-m.cmdCh:
			fn()
		case ev := <-m.events:
			switch e := ev.(type) {
			case procExitEvent:
				m.onProcExitLocked(e)
			case timerFiredEvent:
				m.onTimerFiredLocked(e)
			}
		case <-streamT.C:
			m.refreshStreamsLocked()
		case <-pruneT.C:
			m.pruneLocked()
		case <-diskT.C:
			m.diskCheckLocked()
		case <-orgT.C:
			m.organizeLocked()
		}
	}
}

// call 在管理器事件循环内同步执行 fn。
func (m *recordingManager) call(fn func()) {
	done := make(chan struct{})
	wrapped := func() {
		defer close(done)
		fn()
	}
	select {
	case m.cmdCh <- wrapped:
	case <-m.done:
		return
	}
	select {
	case <-done:
	case <-m.done:
	}
}

func (m *recordingManager) postEvent(ev any) {
	select {
	case m.events <- ev:
	case <-m.done:
	}
}

func (m *recordingManager) apply(next recordingSettings) {
	m.call(func() { m.applySettingsLocked(next) })
}

func (m *recordingManager) refreshStreams() {
	m.call(func() { m.refreshStreamsLocked() })
}

func (m *recordingManager) snapshot() (cameras []cameraStatus, usage int64, diskLow bool) {
	m.call(func() {
		cameras, usage, diskLow = m.snapshotLocked()
	})
	return
}

func (m *recordingManager) pruneNow() {
	m.call(func() { m.pruneLocked() })
}

func (m *recordingManager) diskCheckNow() {
	m.call(func() { m.diskCheckLocked() })
}

func (m *recordingManager) close() {
	m.closeOnce.Do(func() {
		close(m.stop)
		<-m.done
		if m.deps.isolation != nil {
			m.deps.isolation.Close()
		}
	})
}

// ---------- settings / dir ----------

func (m *recordingManager) applySettingsLocked(next recordingSettings) {
	next.normalize()
	m.settings = next
	resolved, err := resolveSettingsDir(next, m.candidates, m.allowAny, m.defaultDir)
	if err != nil {
		m.dirWritable = false
		m.dirError = err.Error()
		if m.effectiveDir == "" {
			if next.Dir != "" {
				m.effectiveDir = filepath.Clean(next.Dir)
			} else if len(m.candidates) > 0 {
				m.effectiveDir = m.candidates[0].Path
			}
		}
	} else {
		m.dirWritable = true
		m.dirError = ""
		m.effectiveDir = resolved.Path
		m.dirLabel = resolved.Label
		// 目录名变更事件（PUT 固定中文名）后立即迁移旧 cam_xxx 目录，
		// 不能只挂在 startProcLocked：该摄像头未在录制时历史录像会在回看页消失。
		// mergeCameraDir 幂等，仅在 folder != 流名且旧目录存在时实际搬运。
		for name := range next.Cameras {
			folder := next.folderFor(name)
			if folder != name && folder != "" {
				mergeCameraDir(filepath.Join(resolved.Path, name), filepath.Join(resolved.Path, folder))
			}
		}
	}
	for name := range next.Cameras {
		m.ensureCameraLocked(name)
	}
	for _, rt := range m.cams {
		m.reconcileOneLocked(rt)
	}
	// 设置应用后刷新一次占用缓存，使首次 /status 即可返回 usage_bytes。
	m.refreshUsageLocked()
}

func (m *recordingManager) ensureCameraLocked(name string) *cameraRuntime {
	rt := m.cams[name]
	if rt == nil {
		rt = &cameraRuntime{name: name, state: stateIdle, since: m.deps.now()}
		m.cams[name] = rt
	}
	return rt
}

// ---------- streams / digests ----------

func streamSourceHash(src string) string {
	src = strings.TrimSpace(src)
	if src == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(src))
	return hex.EncodeToString(sum[:8])
}

func (m *recordingManager) refreshStreamsLocked() {
	streams, err := m.deps.listStreams()
	if err != nil {
		m.streamsError = err.Error()
		return
	}
	m.streamsError = ""
	newNames := map[string]bool{}
	for name, src := range streams {
		newNames[name] = true
		h := streamSourceHash(src)
		if h == "" {
			if old, ok := m.streamsHash[name]; ok {
				h = old
			}
		}
		m.streamsHash[name] = h
		if rt, ok := m.cams[name]; ok {
			if rt.proc != nil && h != "" && rt.lastSourceHash != "" && h != rt.lastSourceHash {
				rt.restartWanted = true
				rt.audio.reset()
				m.requestStopLocked(rt)
			}
		}
	}
	for name := range m.streamsHash {
		if !newNames[name] {
			delete(m.streamsHash, name)
			if rt, ok := m.cams[name]; ok && rt.proc != nil {
				rt.restartWanted = false
				m.requestStopLocked(rt)
			}
		}
	}
	m.streamNames = newNames
	for _, rt := range m.cams {
		m.reconcileOneLocked(rt)
	}
}

// ---------- reconcile / process lifecycle ----------

func (m *recordingManager) desiredRunLocked(name string) bool {
	if m.shuttingDown || !m.settings.Enabled || !m.dirWritable || m.diskLow || m.deps.ffmpegPath == "" {
		return false
	}
	cs, ok := m.settings.Cameras[name]
	if !ok || !cs.Enabled {
		return false
	}
	return m.streamNames[name]
}

func (m *recordingManager) setStateLocked(rt *cameraRuntime, state string) {
	if rt.state != state {
		rt.state = state
		rt.since = m.deps.now()
	}
}

func (m *recordingManager) cancelTimerLocked(rt *cameraRuntime) {
	if rt.timer != nil {
		rt.timer.Stop()
		rt.timer = nil
	}
	rt.timerToken++
	rt.timerAt = time.Time{}
}

func (m *recordingManager) scheduleBackoffLocked(rt *cameraRuntime, msg string) {
	delays := m.deps.backoffDelays
	idx := rt.backoffIdx
	if idx < 0 {
		idx = 0
	}
	if idx >= len(delays) {
		idx = len(delays) - 1
	}
	delay := delays[idx]
	rt.backoffIdx++
	if rt.timer != nil {
		rt.timer.Stop()
		rt.timer = nil
	}
	rt.timerToken++
	token := rt.timerToken
	name := rt.name
	rt.timerAt = m.deps.now().Add(delay)
	rt.timer = time.AfterFunc(delay, func() {
		m.postEvent(timerFiredEvent{name: name, token: token})
	})
	rt.lastError = truncateText(redactRecordingText(msg), 300)
	m.setStateLocked(rt, stateBackoff)
}

func (m *recordingManager) requestStopLocked(rt *cameraRuntime) {
	if rt.proc == nil || rt.stopRequested {
		return
	}
	if rt.audio.cancel != nil {
		rt.audio.reset()
	}
	rt.stopRequested = true
	p := rt.proc
	go func() { _ = p.Terminate(m.deps.stopGrace) }()
}

func (m *recordingManager) reconcileOneLocked(rt *cameraRuntime) {
	now := m.deps.now()
	desired := m.desiredRunLocked(rt.name)
	if rt.proc != nil {
		if !desired {
			rt.restartWanted = false
			m.cancelTimerLocked(rt)
			m.requestStopLocked(rt)
			return
		}
		audioChanged := rt.audio.requested != m.settings.Cameras[rt.name].Audio
		sourceChanged := false
		if cur := m.streamsHash[rt.name]; cur != "" && rt.lastSourceHash != "" && cur != rt.lastSourceHash {
			sourceChanged = true
		}
		needRestart := rt.restartWanted || audioChanged || sourceChanged ||
			rt.runningDir != m.effectiveDir ||
			rt.runningFolder != m.settings.folderFor(rt.name) ||
			rt.runningSegs != m.settings.SegmentSecs
		if needRestart {
			// 只有音频开关或源变化才需要重新探测音轨；分片/目录变更等重启保留已确认的音频模式。
			if audioChanged || sourceChanged {
				rt.audio.reset()
			}
			rt.restartWanted = true
			m.requestStopLocked(rt)
			return
		}
		m.retryAudio(rt, now)
		m.setStateLocked(rt, stateRecording)
		return
	}
	// no running proc
	if !desired || !m.settings.Cameras[rt.name].Audio {
		rt.audio.reset()
	}
	if !desired {
		m.cancelTimerLocked(rt)
		rt.backoffIdx = 0
		rt.lastSourceHash = ""
		rt.restartWanted = false
		cs, camCfg := m.settings.Cameras[rt.name]
		switch {
		case !m.settings.Enabled, !camCfg || !cs.Enabled:
			rt.lastError = ""
			m.setStateLocked(rt, stateDisabled)
		case m.deps.ffmpegPath == "":
			rt.lastError = "ffmpeg 不可用"
			m.setStateLocked(rt, stateError)
		case !m.dirWritable:
			rt.lastError = "存储目录不可用：" + m.dirError
			m.setStateLocked(rt, stateError)
		case m.diskLow:
			rt.lastError = "磁盘空间不足，已暂停录像"
			m.setStateLocked(rt, stateError)
		default:
			rt.lastError = ""
			m.setStateLocked(rt, stateIdle)
		}
		return
	}
	if rt.timer != nil {
		m.setStateLocked(rt, stateBackoff)
		return
	}
	if m.audioReady(rt) {
		m.startProcLocked(rt, now)
	} else {
		// 音轨探测期间不再沿用旧的 recording 状态，避免 /recording/status 短暂失真。
		m.setStateLocked(rt, stateIdle)
	}
}

func (m *recordingManager) startProcLocked(rt *cameraRuntime, now time.Time) {
	folder := m.settings.folderFor(rt.name)
	camDir := filepath.Join(m.effectiveDir, folder)
	// 摄像头目录名变化（如 cam_xxx → 中文名）时，把旧目录里的历史录像并到新目录
	if m.effectiveDir != "" {
		if rt.runningFolder != "" && rt.runningFolder != folder {
			mergeCameraDir(filepath.Join(m.effectiveDir, rt.runningFolder), camDir)
		} else if legacy := filepath.Join(m.effectiveDir, rt.name); legacy != camDir {
			mergeCameraDir(legacy, camDir)
		}
	}
	if _, err := ensureRealSubdir(m.effectiveDir, folder); err != nil {
		rt.restarts++
		m.scheduleBackoffLocked(rt, fmt.Sprintf("录像目录不可用：%v", err))
		return
	}
	rtspURL := buildStreamRTSPURL(m.deps.rtspBase, rt.name)
	rt.audio.requested = m.settings.Cameras[rt.name].Audio
	args := segmentArgs(rtspURL, folder, m.effectiveDir, m.settings.SegmentSecs, rt.audio.mode)
	p, err := m.deps.startProc(args)
	if err != nil {
		rt.restarts++
		m.scheduleBackoffLocked(rt, fmt.Sprintf("启动 ffmpeg 失败：%v", err))
		return
	}
	rt.gen++
	gen := rt.gen
	rt.proc = p
	rt.stopRequested = false
	rt.restartWanted = false
	rt.runStart = now
	rt.runningDir = m.effectiveDir
	rt.runningFolder = folder
	rt.runningSegs = m.settings.SegmentSecs
	rt.lastSourceHash = m.streamsHash[rt.name]
	rt.lastError = ""
	m.setStateLocked(rt, stateRecording)
	m.deps.logf("[recording] %s 开始录制（pid=%d gen=%d）", rt.name, procPID(p), gen)
	name := rt.name
	go func() {
		err := p.Wait()
		tail := ""
		if t, ok := p.(procTailer); ok {
			tail = t.Tail()
		}
		m.postEvent(procExitEvent{name: name, gen: gen, err: err, tail: tail})
	}()
}

func procPID(p managedProc) int {
	if pidder, ok := p.(interface{ Pid() int }); ok {
		return pidder.Pid()
	}
	return 0
}

func (m *recordingManager) onProcExitLocked(ev procExitEvent) {
	rt := m.cams[ev.name]
	if rt == nil || rt.proc == nil || rt.gen != ev.gen {
		return
	}
	now := m.deps.now()
	rt.proc = nil
	wasStopping := rt.stopRequested
	rt.stopRequested = false
	rt.runningDir = ""
	rt.runningFolder = ""
	rt.runningSegs = 0
	if now.Sub(rt.runStart) >= m.deps.stableAfter {
		rt.backoffIdx = 0
	}
	if m.shuttingDown {
		return
	}
	if wasStopping {
		if rt.audio.switching {
			rt.audio.switching = false
		}
		// 非音频原因停止（分片/目录/文件夹变更）保留已确认的音频状态，避免重复探测；
		// 音频开关与源变化已在 reconcile/refreshStreams 里 reset。
		m.deps.logf("[recording] %s 已停止（gen=%d）", rt.name, ev.gen)
		m.reconcileOneLocked(rt)
		return
	}
	rt.restarts++
	audioOn := rt.audio.mode != ""
	audioErr := audioOn && audioFailure.MatchString(ev.tail+" "+fmt.Sprint(ev.err))
	quick := now.Sub(rt.runStart) < m.deps.stableAfter
	delay := rt.audio.delay
	badRuns := rt.audio.badRuns
	if !audioOn || !quick {
		badRuns = 0
	} else if !audioErr {
		// 错误文本未命中 audioFailure 时按“带音频启动后很快失败”计数，
		// 连续两次即熔断降级，避免无法识别的音频错误导致无限带音频重启。
		badRuns++
	}
	rt.audio.reset()
	if audioErr || badRuns >= 2 {
		rt.audio.ready = true
		rt.audio.warning = "录音异常，暂时仅录视频"
		rt.audio.delay = delay
		rt.audio.deferRetry(now)
	} else if audioOn {
		rt.audio.badRuns = badRuns
	}
	msg := describeFFmpegExit(ev.err, ev.tail)
	rt.lastError = truncateText(redactRecordingText(msg), 300)
	m.deps.logf("[recording] %s ffmpeg 异常退出：%s", rt.name, rt.lastError)
	if !m.desiredRunLocked(rt.name) {
		m.reconcileOneLocked(rt)
		return
	}
	m.scheduleBackoffLocked(rt, msg)
}

func describeFFmpegExit(err error, tail string) string {
	base := "ffmpeg 已退出"
	if err != nil {
		base = "ffmpeg 退出：" + err.Error()
	}
	tail = strings.TrimSpace(tail)
	if tail != "" {
		lines := strings.Split(tail, "\n")
		last := strings.TrimSpace(lines[len(lines)-1])
		if last != "" {
			base += "：" + last
		}
	}
	return base
}

func (m *recordingManager) onTimerFiredLocked(ev timerFiredEvent) {
	rt := m.cams[ev.name]
	if rt == nil || rt.timerToken != ev.token {
		return
	}
	rt.timer = nil
	rt.timerAt = time.Time{}
	m.reconcileOneLocked(rt)
}

// ---------- organize / prune / disk ----------

// organizeLocked 把摄像头目录顶层已完成的分片按开始日期归档到 YYYYMMDD/ 子目录。
// 正在写入的活动分片跳过；rename 失败的（如 Windows 上被占用）留待下一轮。
func (m *recordingManager) organizeLocked() {
	if m.effectiveDir == "" || !m.dirWritable {
		return
	}
	now := m.deps.now()
	for _, name := range m.cameraNamesLocked() {
		folder := m.settings.folderFor(name)
		camDir, err := realSubdir(m.effectiveDir, folder)
		if err != nil {
			continue
		}
		entries, err := os.ReadDir(camDir)
		if err != nil {
			continue
		}
		active := ""
		if rt := m.cams[name]; rt != nil && rt.proc != nil {
			active = detectActiveSegmentFile(camDir, now, m.settings.SegmentSecs)
		}
		moved := 0
		for _, ent := range entries {
			if ent.IsDir() || ent.Type()&os.ModeSymlink != 0 || !ent.Type().IsRegular() {
				continue
			}
			seg := ent.Name()
			if seg == active || !recordingSegmentRe.MatchString(seg) {
				continue
			}
			date := seg[:8]
			if !isDateDirName(date) {
				continue
			}
			dateDir, err := ensureRealSubdir(m.effectiveDir, folder, date)
			if err != nil {
				continue
			}
			if err := os.Rename(filepath.Join(camDir, seg), filepath.Join(dateDir, seg)); err == nil {
				moved++
			}
		}
		if moved > 0 {
			m.deps.logf("[recording] %s 归档 %d 个分片到日期目录", folder, moved)
		}
	}
}

// cameraNamesLocked 返回流列表与配置里出现过的全部摄像头名（去重升序）。
func (m *recordingManager) cameraNamesLocked() []string {
	set := map[string]bool{}
	for name := range m.streamNames {
		set[name] = true
	}
	for name := range m.settings.Cameras {
		set[name] = true
	}
	for name := range m.cams {
		set[name] = true
	}
	out := make([]string, 0, len(set))
	for name := range set {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

func (m *recordingManager) pruneLocked() {
	if m.effectiveDir == "" || !m.dirWritable {
		return
	}
	// 清掉源分片已不存在的转码缓存（历史清理/手动删除留下的），避免长期占用磁盘。
	// 必须按当前设置解析真实目录（中文目录 + 日期归档），否则会误删有效缓存。
	sourceExists := func(camera, name string) bool {
		p, err := segmentFilePath(m.effectiveDir, m.settings.folderFor(camera), name)
		return err == nil && p != ""
	}
	if n := sweepTranscodeCache(m.effectiveDir, sourceExists); n > 0 {
		m.deps.logf("[recording] 已清理 %d 个无主的转码缓存", n)
	}
	if n := pruneTranscodeCacheBySize(m.effectiveDir, transcodeCacheMaxBytes); n > 0 {
		m.deps.logf("[recording] 转码缓存超过容量上限，已按 LRU 清理 %d 个", n)
	}
	now := m.deps.now()
	var all []recordingSegment
	active := map[string]string{}
	for _, name := range m.cameraNamesLocked() {
		folder := m.settings.folderFor(name)
		segs, err := listRecordingSegments(m.effectiveDir, folder, name)
		if err != nil {
			continue
		}
		all = append(all, segs...)
		if rt := m.cams[name]; rt != nil && rt.proc != nil {
			active[name] = detectActiveSegmentFile(filepath.Join(m.effectiveDir, folder), now, m.settings.SegmentSecs)
		}
	}
	if len(all) == 0 {
		m.refreshUsageLocked()
		return
	}
	sort.SliceStable(all, func(i, j int) bool {
		if all[i].Start.Equal(all[j].Start) {
			return all[i].Name > all[j].Name
		}
		return all[i].Start.After(all[j].Start)
	})
	rm := prunableSegmentsEx(all, now, m.settings.RetentionDays, m.settings.MaxBytes, func(s recordingSegment) bool {
		return active[s.Camera] != "" && active[s.Camera] == s.Name
	})
	for _, s := range rm {
		p, err := segmentFilePath(m.effectiveDir, m.settings.folderFor(s.Camera), s.Name)
		if err != nil {
			continue
		}
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			m.deps.logf("[recording] 清理失败 %s/%s：%v", s.Camera, s.Name, err)
		} else {
			// 分片删掉后它的转码缓存也不再有用
			removeTranscodeCache(m.effectiveDir, s.Camera, s.Name)
		}
	}
	if len(rm) > 0 {
		m.deps.logf("[recording] 已清理 %d 个旧分片", len(rm))
	}
	m.refreshUsageLocked()
}

// refreshUsageLocked 低频刷新磁盘空间与目录占用（由 prune / 设置应用调用）。
// 目录占用遍历全部录像与缓存，不能放到每次只读快照路径上，否则每个 /recording/*
// 请求都在唯一 manager goroutine 里串行 WalkDir，造成队头阻塞。
func (m *recordingManager) refreshUsageLocked() {
	if m.effectiveDir == "" {
		return
	}
	if free, total, err := m.deps.diskFree(m.effectiveDir); err == nil {
		m.freeBytes, m.totalBytes = free, total
	}
	if n, err := dirUsageBytes(m.effectiveDir); err == nil {
		m.usageBytes = n
	}
}

func (m *recordingManager) diskCheckLocked() {
	if m.effectiveDir == "" {
		return
	}
	free, total, err := m.deps.diskFree(m.effectiveDir)
	if err != nil {
		return
	}
	m.freeBytes, m.totalBytes = free, total
	wasLow := m.diskLow
	switch {
	case !m.diskLow && free < m.deps.minFree:
		m.diskLow = true
		m.deps.logf("[recording] 磁盘剩余空间不足（%d 字节），暂停录像", free)
	case m.diskLow && free > m.deps.recoverFree:
		m.diskLow = false
		m.deps.logf("[recording] 磁盘剩余空间恢复（%d 字节），恢复录像", free)
	}
	if m.diskLow != wasLow {
		for _, rt := range m.cams {
			m.reconcileOneLocked(rt)
		}
	}
}

// ---------- snapshot ----------

func (m *recordingManager) snapshotLocked() ([]cameraStatus, int64, bool) {
	now := m.deps.now()
	names := m.cameraNamesLocked()
	out := make([]cameraStatus, 0, len(names))
	for _, name := range names {
		rt := m.ensureCameraLocked(name)
		cs := m.settings.Cameras[name]
		state := rt.state
		if state == "" {
			state = stateIdle
		}
		active := ""
		if m.effectiveDir != "" && (rt.proc != nil || state == stateRecording) {
			active = detectActiveSegmentFile(filepath.Join(m.effectiveDir, m.settings.folderFor(name)), now, m.settings.SegmentSecs)
		}
		audioState, warning := rt.audioStatus(cs.Audio, m.desiredRunLocked(name), now)
		out = append(out, cameraStatus{
			AudioState: audioState, AudioWarning: warning,
			Name:       name,
			Enabled:    cs.Enabled,
			Label:      cs.Label,
			Folder:     m.settings.folderFor(name),
			State:      state,
			Since:      rt.since,
			LastError:  rt.lastError,
			Restarts:   rt.restarts,
			ActiveFile: active,
		})
	}
	// 返回低频缓存的占用值，避免每次只读快照都 WalkDir（见 F-07）。
	return out, m.usageBytes, m.diskLow
}

func (m *recordingManager) fullSnapshot() (cameras []cameraStatus, usage int64, diskLow bool, dir, dirLabel, dirError string, dirWritable bool, free, total uint64) {
	m.call(func() {
		cameras, usage, diskLow = m.snapshotLocked()
		dir, dirLabel, dirError, dirWritable = m.effectiveDir, m.dirLabel, m.dirError, m.dirWritable
		free, total = m.freeBytes, m.totalBytes
	})
	return
}

func (m *recordingManager) statusDetails() (dir, dirLabel, dirError string, dirWritable bool, free, total uint64, streamsError string) {
	m.call(func() {
		dir, dirLabel, dirError, dirWritable = m.effectiveDir, m.dirLabel, m.dirError, m.dirWritable
		free, total, streamsError = m.freeBytes, m.totalBytes, m.streamsError
	})
	return
}

// ---------- shutdown ----------

func (m *recordingManager) shutdownLocked() {
	m.shuttingDown = true
	for _, rt := range m.cams {
		rt.audio.reset()
	}
	var wg sync.WaitGroup
	procs := make([]managedProc, 0, len(m.cams))
	for _, rt := range m.cams {
		if rt.timer != nil {
			rt.timer.Stop()
			rt.timer = nil
		}
		if rt.proc != nil {
			procs = append(procs, rt.proc)
			rt.proc = nil
		}
	}
	for _, p := range procs {
		wg.Add(1)
		go func(p managedProc) {
			defer wg.Done()
			_ = p.Terminate(m.deps.stopGrace)
		}(p)
	}
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(m.deps.stopGrace + 3*time.Second):
		m.deps.logf("[recording] 关闭时仍有录制进程未退出，已放弃等待")
	}
}

// ---------- active file detection ----------

func detectActiveSegmentFile(camDir string, now time.Time, segmentSecs int) string {
	if camDir == "" {
		return ""
	}
	entries, err := os.ReadDir(camDir)
	if err != nil {
		return ""
	}
	window := time.Duration(segmentSecs) * time.Second * 2
	if window < 30*time.Second {
		window = 30 * time.Second
	}
	bestName := ""
	var best time.Time
	var bestStart time.Time
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !recordingSegmentRe.MatchString(name) {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		mt := info.ModTime()
		if now.Sub(mt) > window {
			continue
		}
		start, _ := parseSegmentStart(name, time.Local)
		if bestName == "" || mt.After(best) || (mt.Equal(best) && start.After(bestStart)) {
			best, bestStart, bestName = mt, start, name
		}
	}
	return bestName
}

// ---------- default production helpers ----------

type execManagedProc struct {
	*audioMeter
	cmd    *exec.Cmd
	tail   *tailBuffer
	exited chan struct{}
	err    error
}

func (p *execManagedProc) Pid() int { return p.cmd.Process.Pid }

func (p *execManagedProc) Wait() error {
	<-p.exited
	return p.err
}

func (p *execManagedProc) Tail() string { return p.tail.String() }

func (p *execManagedProc) Terminate(grace time.Duration) error {
	select {
	case <-p.exited:
		return nil
	default:
	}
	if gracefulInterrupt {
		interruptProcess(p.cmd.Process)
		select {
		case <-p.exited:
			return nil
		case <-time.After(grace):
		}
	}
	killProcess(p.cmd.Process)
	select {
	case <-p.exited:
	case <-time.After(2 * time.Second):
	}
	return nil
}

type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = append(b.buf, p...)
	if b.max > 0 && len(b.buf) > b.max {
		b.buf = b.buf[len(b.buf)-b.max:]
	}
	return len(p), nil
}

func (b *tailBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.buf)
}

func defaultStartProc(ffmpegPath string, isolation processIsolation, logf func(string, ...any)) func(args []string) (managedProc, error) {
	return func(args []string) (managedProc, error) {
		cmd := exec.Command(ffmpegPath, args...)
		configureChildProcess(cmd)
		tail := &tailBuffer{max: 2048}
		meter := &audioMeter{tail: tail}
		cmd.Stderr = meter
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		if isolation != nil {
			if err := isolation.AssignPID(cmd.Process.Pid); err != nil {
				logf("[recording] 将 ffmpeg(pid=%d) 加入进程隔离失败：%v", cmd.Process.Pid, err)
			}
		}
		p := &execManagedProc{audioMeter: meter, cmd: cmd, tail: tail, exited: make(chan struct{})}
		go func() {
			p.err = cmd.Wait()
			close(p.exited)
		}()
		return p, nil
	}
}

var recordingCredRe = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]*://)[^/@\s]+@`)

func redactRecordingText(s string) string {
	return recordingCredRe.ReplaceAllString(s, "${1}***@")
}

func truncateText(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "…"
}

// fetchGo2RTCStreams 读取 /api/streams，返回 流名 -> 首个 producer URL（仅用于摘要，不落日志）。
func fetchGo2RTCStreams(baseURL, user, pass string, timeout time.Duration) (map[string]string, error) {
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/api/streams", nil)
	if err != nil {
		return nil, err
	}
	if user != "" {
		req.SetBasicAuth(user, pass)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("go2rtc /api/streams HTTP %d", res.StatusCode)
	}
	var raw map[string]struct {
		Producers []struct {
			URL string `json:"url"`
		} `json:"producers"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&raw); err != nil {
		return nil, err
	}
	out := make(map[string]string, len(raw))
	for name, info := range raw {
		if len(info.Producers) > 0 {
			out[name] = info.Producers[0].URL
		} else {
			out[name] = ""
		}
	}
	return out, nil
}
