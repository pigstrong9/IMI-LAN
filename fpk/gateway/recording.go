package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// stringListFlag 支持重复传入的参数（如 -recording-candidate）。
type stringListFlag []string

func (s *stringListFlag) String() string { return strings.Join(*s, ",") }

func (s *stringListFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

// recordingSettingsPatch 用于 PUT /recording/settings 的部分更新。
type recordingSettingsPatch struct {
	Enabled       *bool                    `json:"enabled"`
	Dir           *string                  `json:"dir"`
	SegmentSecs   *int                     `json:"segment_secs"`
	RetentionDays *int                     `json:"retention_days"`
	MaxBytes      *int64                   `json:"max_bytes"`
	Cameras       map[string]json.RawMessage `json:"cameras"`
}

type recordingService struct {
	mgr        *recordingManager
	configPath string
	candidates []dirCandidate
	allowAny   bool

	ffmpegAvailable bool
	ffmpegVersion   string
	ffmpegError     string
	ffmpegPath      string

	// 回放转码（HEVC → H.264）的同名缓存互斥：同一缓存文件只跑一个 ffmpeg
	playMu       sync.Mutex
	playInflight map[string]*playJob

	mu       sync.Mutex
	settings recordingSettings
}

func newRecordingService(settingsPath, defaultDir string, extraCandidates []string, allowAny bool, ffmpegExplicit, go2rtcAddr, go2rtcUser, go2rtcPass string) (*recordingService, error) {
	settings, err := loadRecordingSettings(settingsPath)
	if err != nil {
		return nil, err
	}
	settings.normalize()

	cands := parseEnvCandidates(os.Getenv("TRIM_DATA_SHARE_PATHS"), os.Getenv("TRIM_DATA_ACCESSIBLE_PATHS"), defaultDir)
	for _, p := range extraCandidates {
		p = strings.TrimSpace(p)
		if p == "" || !filepath.IsAbs(p) {
			continue
		}
		clean := filepath.Clean(p)
		dup := false
		for _, c := range cands {
			if pathEqual(canonicalDir(c.Path), canonicalDir(clean)) {
				dup = true
				break
			}
		}
		if !dup {
			cands = append(cands, dirCandidate{Path: clean, Label: "指定目录"})
		}
	}

	svc := &recordingService{
		configPath: settingsPath,
		candidates: cands,
		allowAny:   allowAny,
		settings:   settings,
	}

	ffmpegPath := ""
	if probe, perr := detectFFmpeg(ffmpegExplicit); perr != nil {
		svc.ffmpegError = perr.Error()
		log.Printf("[recording] ffmpeg 不可用：%v", perr)
	} else {
		svc.ffmpegAvailable = true
		svc.ffmpegVersion = probe.Version
		svc.ffmpegPath = probe.Path
		ffmpegPath = probe.Path
	}

	isol, isoErr := newProcessIsolation()
	if isoErr != nil {
		log.Printf("[recording] 创建进程隔离失败（继续运行）：%v", isoErr)
		isol = nil
	}

	apiBase := strings.TrimRight(go2rtcAddr, "/")
	deps := recorderDeps{
		ffmpegPath: ffmpegPath,
		rtspBase:   "rtsp://127.0.0.1:8554",
		isolation:  isol,
		listStreams: func() (map[string]string, error) {
			return fetchGo2RTCStreams(apiBase, go2rtcUser, go2rtcPass, 3*time.Second)
		},
	}
	svc.mgr = newRecordingManager(deps, settings, cands, allowAny)
	return svc, nil
}

func (s *recordingService) close() {
	if s != nil && s.mgr != nil {
		s.mgr.close()
	}
}

func (s *recordingService) currentSettings() recordingSettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings
}

func (s *recordingService) register(mux *http.ServeMux) {
	mux.HandleFunc("/recording/status", s.handleStatus)
	mux.HandleFunc("/recording/settings", s.handleSettings)
	mux.HandleFunc("/recording/files", s.handleFiles)
	mux.HandleFunc("/recording/file", s.handleFile)
	mux.HandleFunc("/recording/play", s.handlePlay)
}

func writeRecordingJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeRecordingError(w http.ResponseWriter, status int, msg string) {
	writeRecordingJSON(w, status, map[string]string{"error": msg})
}

// validateSettingsTarget 解析并写探测目标目录，返回 HTTP 风格状态码（400 参数非法 / 409 目录不可用）。
func (s *recordingService) validateSettingsTarget(next recordingSettings) (dirCandidate, int, error) {
	if next.Dir == "" {
		if len(s.candidates) == 0 {
			return dirCandidate{}, http.StatusConflict, errors.New("没有已授权的共享文件夹，请在飞牛应用中心为 IMI-LAN 授权共享文件夹后重启应用")
		}
		c := s.candidates[0]
		if err := validateWritableDir(c.Path); err != nil {
			return dirCandidate{}, http.StatusConflict, err
		}
		return c, http.StatusOK, nil
	}
	if s.allowAny {
		if err := allowedAnyDir(next.Dir); err != nil {
			return dirCandidate{}, http.StatusBadRequest, err
		}
		clean := canonicalDir(next.Dir)
		if err := validateWritableDir(clean); err != nil {
			return dirCandidate{}, http.StatusConflict, err
		}
		return dirCandidate{Path: clean, Label: filepath.Base(clean)}, http.StatusOK, nil
	}
	c, ok := resolveCandidate(s.candidates, next.Dir)
	if !ok {
		return dirCandidate{}, http.StatusBadRequest, errors.New("所选目录不在系统授权的候选目录中")
	}
	if err := validateWritableDir(c.Path); err != nil {
		return dirCandidate{}, http.StatusConflict, err
	}
	return c, http.StatusOK, nil
}

func (s *recordingService) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeRecordingError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	set := s.currentSettings()
	cams, usage, diskLow, dir, dirLabel, dirError, dirWritable, free, total := s.mgr.fullSnapshot()
	resp := map[string]any{
		"available":      s.ffmpegAvailable,
		"ffmpeg_version": s.ffmpegVersion,
		"ffmpeg_error":   s.ffmpegError,
		"enabled":        set.Enabled,
		"dir":            dir,
		"dir_label":      dirLabel,
		"dirs":           s.candidates,
		"dir_writable":   dirWritable,
		"dir_error":      dirError,
		"free_bytes":     free,
		"total_bytes":    total,
		"usage_bytes":    usage,
		"disk_low":       diskLow,
		"cameras":        cams,
		"allow_any_dir":  s.allowAny,
	}
	writeRecordingJSON(w, http.StatusOK, resp)
}

func (s *recordingService) handleSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		set := s.currentSettings()
		_, _, _, dir, dirLabel, _, _, _, _ := s.mgr.fullSnapshot()
		writeRecordingJSON(w, http.StatusOK, map[string]any{
			"enabled":        set.Enabled,
			"dir":            set.Dir,
			"segment_secs":   set.SegmentSecs,
			"retention_days": set.RetentionDays,
			"max_bytes":      set.MaxBytes,
			"cameras":        set.Cameras,
			"candidates":     s.candidates,
			"effective_dir":  dir,
			"dir_label":      dirLabel,
			"allow_any_dir":  s.allowAny,
		})
	case http.MethodPut:
		s.handleSettingsPut(w, r)
	default:
		writeRecordingError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *recordingService) handleSettingsPut(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		writeRecordingError(w, http.StatusForbidden, "跨站写入被拒绝")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var patch recordingSettingsPatch
	if err := dec.Decode(&patch); err != nil {
		if errors.Is(err, io.EOF) {
			writeRecordingError(w, http.StatusBadRequest, "请求体不能为空")
			return
		}
		writeRecordingError(w, http.StatusBadRequest, "请求体格式错误："+err.Error())
		return
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		writeRecordingError(w, http.StatusBadRequest, "请求体只能包含一个 JSON 对象")
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.settings
	next.Cameras = make(map[string]cameraSetting, len(s.settings.Cameras))
	for k, v := range s.settings.Cameras {
		next.Cameras[k] = v
	}
	if patch.Enabled != nil {
		next.Enabled = *patch.Enabled
	}
	if patch.Dir != nil {
		next.Dir = strings.TrimSpace(*patch.Dir)
	}
	if patch.SegmentSecs != nil {
		next.SegmentSecs = *patch.SegmentSecs
	}
	if patch.RetentionDays != nil {
		next.RetentionDays = *patch.RetentionDays
	}
	if patch.MaxBytes != nil {
		next.MaxBytes = *patch.MaxBytes
	}
	for name, raw := range patch.Cameras {
		if !recordingNameRe.MatchString(name) {
			writeRecordingError(w, http.StatusBadRequest, fmt.Sprintf("摄像头名不合法：%q", name))
			return
		}
		cur := next.Cameras[name] // 保留既有 label/folder（改名不影响已固定的目录）
		trimmed := strings.TrimSpace(string(raw))
		switch trimmed {
		case "true":
			cur.Enabled = true
		case "false":
			cur.Enabled = false
		default:
			var obj cameraSetting
			if err := json.Unmarshal(raw, &obj); err != nil {
				writeRecordingError(w, http.StatusBadRequest, fmt.Sprintf("摄像头 %q 的设置格式错误", name))
				return
			}
			cur.Enabled = obj.Enabled
			if label := strings.TrimSpace(obj.Label); label != "" {
				cur.Label = label
			}
		}
		next.Cameras[name] = cur
	}
	next.normalize() // 内部 assignFolders：为已有 Label 的新摄像头固定中文目录名
	if err := next.validate(); err != nil {
		writeRecordingError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, status, err := s.validateSettingsTarget(next); err != nil {
		writeRecordingError(w, status, err.Error())
		return
	}
	if err := saveRecordingSettings(s.configPath, next); err != nil {
		writeRecordingError(w, http.StatusInternalServerError, "写入设置失败："+err.Error())
		return
	}
	s.settings = next
	s.mgr.apply(next)
	writeRecordingJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type recordingFileJSON struct {
	Name     string `json:"name"`
	Start    int64  `json:"start"`
	Size     int64  `json:"size"`
	Duration *int64 `json:"duration,omitempty"`
}

func buildRecordingFiles(segs []recordingSegment) []recordingFileJSON {
	out := make([]recordingFileJSON, 0, len(segs))
	for i, s := range segs {
		f := recordingFileJSON{Name: s.Name, Start: s.Start.Unix(), Size: s.Size}
		if i > 0 {
			if d := segs[i-1].Start.Unix() - s.Start.Unix(); d > 0 {
				f.Duration = &d
			}
		}
		out = append(out, f)
	}
	return out
}

func (s *recordingService) handleFiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeRecordingError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	q := r.URL.Query()
	camera := q.Get("camera")
	date := strings.TrimSpace(q.Get("date"))
	if camera != "" && !recordingNameRe.MatchString(camera) {
		writeRecordingError(w, http.StatusBadRequest, "摄像头名不合法")
		return
	}
	var dateFilter string
	if date != "" {
		t, err := time.ParseInLocation("20060102", date, time.Local)
		if err != nil {
			writeRecordingError(w, http.StatusBadRequest, "日期格式应为 YYYYMMDD")
			return
		}
		dateFilter = t.Format("20060102")
	}
	cams, _, _, dir, _, _, _, _, _ := s.mgr.fullSnapshot()
	if dir == "" {
		writeRecordingError(w, http.StatusConflict, "存储目录不可用")
		return
	}
	if camera == "" {
		type summary struct {
			Name  string `json:"name"`
			Count int    `json:"count"`
			Bytes int64  `json:"bytes"`
		}
		out := make([]summary, 0, len(cams))
		for _, c := range cams {
			segs, err := listRecordingSegments(dir, s.currentSettings().folderFor(c.Name), c.Name)
			if err != nil {
				continue
			}
			var total int64
			for _, seg := range segs {
				total += seg.Size
			}
			out = append(out, summary{Name: c.Name, Count: len(segs), Bytes: total})
		}
		writeRecordingJSON(w, http.StatusOK, map[string]any{"cameras": out})
		return
	}
	known := false
	for _, c := range cams {
		if c.Name == camera {
			known = true
			break
		}
	}
	if !known {
		writeRecordingError(w, http.StatusNotFound, "未知的摄像头")
		return
	}
	segs, err := listRecordingSegments(dir, s.currentSettings().folderFor(camera), camera)
	if err != nil {
		writeRecordingError(w, http.StatusInternalServerError, "读取录像目录失败")
		return
	}
	files := buildRecordingFiles(segs)
	if dateFilter != "" {
		filtered := make([]recordingFileJSON, 0, len(files))
		for i, f := range files {
			segName := f.Name
			if len(segName) >= 8 && segName[:8] == dateFilter {
				_ = i
				filtered = append(filtered, f)
			}
		}
		files = filtered
	}
	writeRecordingJSON(w, http.StatusOK, map[string]any{"camera": camera, "files": files})
}

func (s *recordingService) activeFileFor(camera string) string {
	cams, _, _, dir, _, _, _, _, _ := s.mgr.fullSnapshot()
	if dir == "" {
		return ""
	}
	for _, c := range cams {
		if c.Name == camera {
			if c.State != stateRecording {
				return ""
			}
			folder := s.currentSettings().folderFor(camera)
			return detectActiveSegmentFile(filepath.Join(dir, folder), time.Now(), s.currentSettings().SegmentSecs)
		}
	}
	return ""
}

func (s *recordingService) handleFile(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		s.serveRecordingFile(w, r)
	case http.MethodDelete:
		s.deleteRecordingFile(w, r)
	default:
		writeRecordingError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *recordingService) serveRecordingFile(w http.ResponseWriter, r *http.Request) {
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
	path, err := segmentFilePath(dir, s.currentSettings().folderFor(camera), name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeRecordingError(w, http.StatusNotFound, "录像文件不存在")
			return
		}
		writeRecordingError(w, http.StatusBadRequest, err.Error())
		return
	}
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeRecordingError(w, http.StatusNotFound, "录像文件不存在")
			return
		}
		writeRecordingError(w, http.StatusInternalServerError, "无法打开录像文件")
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		writeRecordingError(w, http.StatusNotFound, "录像文件不可用")
		return
	}
	disposition := "attachment"
	if q.Get("inline") == "1" {
		disposition = "inline"
	}
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`%s; filename="%s"`, disposition, name))
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, st.ModTime(), f)
}

func (s *recordingService) deleteRecordingFile(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		writeRecordingError(w, http.StatusForbidden, "跨站写入被拒绝")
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
	path, err := segmentFilePath(dir, s.currentSettings().folderFor(camera), name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeRecordingError(w, http.StatusNotFound, "录像文件不存在")
			return
		}
		writeRecordingError(w, http.StatusBadRequest, err.Error())
		return
	}
	if name == s.activeFileFor(camera) {
		writeRecordingError(w, http.StatusConflict, "该分片正在写入，暂不能删除")
		return
	}
	if err := os.Remove(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeRecordingError(w, http.StatusNotFound, "录像文件不存在")
			return
		}
		writeRecordingError(w, http.StatusInternalServerError, "删除录像文件失败")
		return
	}
	// 顺手清掉该分片的回放转码缓存（不存在就忽略）
	_ = os.Remove(transcodeCachePath(dir, camera, name))
	w.WriteHeader(http.StatusNoContent)
}
