package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// recordingNameRe 约束摄像头流名（即录像子目录名）；以 . 开头的一律拒绝。
var recordingNameRe = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$`)

type cameraSetting struct {
	Enabled bool `json:"enabled"`
}

type recordingSettings struct {
	Enabled       bool                     `json:"enabled"`
	Dir           string                   `json:"dir"`
	SegmentSecs   int                      `json:"segment_secs"`
	RetentionDays int                      `json:"retention_days"`
	MaxBytes      int64                    `json:"max_bytes"`
	Cameras       map[string]cameraSetting `json:"cameras"`
}

// dirCandidate 是设置页可选的录像目录（fnOS 下只能从系统授权/声明的目录里选）。
type dirCandidate struct {
	Path  string `json:"path"`
	Label string `json:"label"`
}

func defaultRecordingSettings() recordingSettings {
	return recordingSettings{
		SegmentSecs:   300,
		RetentionDays: 7,
		Cameras:       map[string]cameraSetting{},
	}
}

func (s *recordingSettings) normalize() {
	if s.Cameras == nil {
		s.Cameras = map[string]cameraSetting{}
	}
	if s.SegmentSecs == 0 {
		s.SegmentSecs = 300
	}
	if s.RetentionDays == 0 {
		s.RetentionDays = 7
	}
}

func (s recordingSettings) validate() error {
	if s.SegmentSecs < 60 || s.SegmentSecs > 3600 {
		return fmt.Errorf("segment_secs 需在 60–3600 之间（收到 %d）", s.SegmentSecs)
	}
	if s.RetentionDays < 1 || s.RetentionDays > 90 {
		return fmt.Errorf("retention_days 需在 1–90 之间（收到 %d）", s.RetentionDays)
	}
	if s.MaxBytes < 0 {
		return fmt.Errorf("max_bytes 不能为负数")
	}
	for name := range s.Cameras {
		if !recordingNameRe.MatchString(name) {
			return fmt.Errorf("摄像头名不合法：%q", name)
		}
	}
	if s.Dir != "" {
		if !filepath.IsAbs(s.Dir) {
			return fmt.Errorf("目录必须是绝对路径：%q", s.Dir)
		}
		for _, seg := range strings.FieldsFunc(filepath.Clean(s.Dir), func(r rune) bool {
			return r == '/' || r == '\\'
		}) {
			if seg == ".." {
				return fmt.Errorf("目录不能包含 ..：%q", s.Dir)
			}
		}
	}
	return nil
}

// loadRecordingSettings 读取配置；文件缺失返回默认值。
// 文件损坏时把它改名为 .bad.<unix> 后返回默认值并记录日志（不阻塞网关启动）。
func loadRecordingSettings(path string) (recordingSettings, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return defaultRecordingSettings(), nil
		}
		return defaultRecordingSettings(), err
	}
	var s recordingSettings
	if err := json.Unmarshal(raw, &s); err != nil {
		backup := fmt.Sprintf("%s.bad.%d", path, time.Now().Unix())
		if renameErr := os.Rename(path, backup); renameErr != nil {
			log.Printf("[recording] 配置文件损坏且备份失败（%v）：%s", renameErr, path)
		} else {
			log.Printf("[recording] 配置文件损坏，已备份到 %s 并使用默认配置", backup)
		}
		return defaultRecordingSettings(), nil
	}
	s.normalize()
	if err := s.validate(); err != nil {
		log.Printf("[recording] 配置值不合法（%v），将使用默认值修正运行参数", err)
		d := defaultRecordingSettings()
		s.SegmentSecs, s.RetentionDays, s.MaxBytes = d.SegmentSecs, d.RetentionDays, 0
	}
	return s, nil
}

func saveRecordingSettings(path string, s recordingSettings) error {
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// canonicalDir 返回目录的绝对、解析符号链接后的路径（目录不存在时返回清理后的绝对路径）。
func canonicalDir(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = filepath.Clean(p)
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		abs = real
	}
	return filepath.Clean(abs)
}

func pathEqual(a, b string) bool {
	a, b = filepath.Clean(a), filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func isDir(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// parseEnvCandidates 解析飞牛下发的目录列表（filepath.SplitList：Linux 下为冒号分隔），
// 丢弃空项、重复项与不存在的目录；fallback 永远追加在末尾（去重）。
func parseEnvCandidates(shareEnv, accessibleEnv, fallback string) []dirCandidate {
	var out []dirCandidate
	seen := map[string]bool{}
	seenRaw := map[string]bool{}
	add := func(raw, label string, mustExist bool) bool {
		raw = strings.TrimSpace(raw)
		if raw == "" || strings.ContainsRune(raw, 0) {
			return false
		}
		if !filepath.IsAbs(raw) {
			return false
		}
		clean := filepath.Clean(raw)
		if seen[strings.ToLower(clean)] || seenRaw[raw] {
			return false
		}
		if mustExist && !isDir(clean) {
			return false
		}
		seen[strings.ToLower(clean)] = true
		seenRaw[raw] = true
		out = append(out, dirCandidate{Path: clean, Label: label})
		return true
	}
	n := 0
	for _, p := range filepath.SplitList(shareEnv) {
		label := "应用文件 · 录像"
		if n > 0 {
			label = fmt.Sprintf("应用文件 · 录像 %d", n+1)
		}
		if add(p, label, true) {
			n++
		}
	}
	n = 0
	for _, p := range filepath.SplitList(accessibleEnv) {
		label := "已授权目录"
		if n > 0 {
			label = fmt.Sprintf("已授权目录 %d", n+1)
		}
		if add(p, label, true) {
			n++
		}
	}
	if strings.TrimSpace(fallback) != "" {
		add(fallback, "应用数据", false)
	}
	return out
}

// resolveCandidate 在候选列表里匹配 want（空 = 候选第一项）。返回规范化路径。
func resolveCandidate(candidates []dirCandidate, want string) (dirCandidate, bool) {
	if want == "" {
		if len(candidates) == 0 {
			return dirCandidate{}, false
		}
		return candidates[0], true
	}
	cw := canonicalDir(want)
	for _, c := range candidates {
		if pathEqual(canonicalDir(c.Path), cw) {
			return c, true
		}
	}
	return dirCandidate{}, false
}

// validateWritableDir 确保目录存在（按需创建）且当前进程可写。
func validateWritableDir(dir string) error {
	if dir == "" {
		return errors.New("目录为空")
	}
	clean := filepath.Clean(dir)
	if err := os.MkdirAll(clean, 0o750); err != nil {
		return fmt.Errorf("无法创建目录：%w", err)
	}
	if !isDir(clean) {
		return errors.New("目标不是目录")
	}
	f, err := os.CreateTemp(clean, ".imi-write-test-*")
	if err != nil {
		return fmt.Errorf("目录不可写：%w", err)
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

// systemBlockedRoots 返回不允许作为录像目录的系统路径（桌面端任意目录模式）。
func systemBlockedRoots() []string {
	if runtime.GOOS == "windows" {
		roots := []string{}
		if sysRoot := os.Getenv("SystemRoot"); sysRoot != "" {
			roots = append(roots, sysRoot)
		} else {
			roots = append(roots, `C:\Windows`)
		}
		for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "ProgramData"} {
			if v := os.Getenv(env); v != "" {
				roots = append(roots, v)
			}
		}
		return roots
	}
	return []string{"/System", "/usr", "/bin", "/sbin", "/etc", "/var", "/private", "/Library"}
}

// allowedAnyDir 桌面端模式：绝对路径 + 非系统目录黑名单（写探测由调用方执行）。
func allowedAnyDir(dir string) error {
	if dir == "" || !filepath.IsAbs(dir) {
		return errors.New("目录必须是绝对路径")
	}
	clean := canonicalDir(dir)
	vol := filepath.VolumeName(clean)
	if clean == string(filepath.Separator) || (vol != "" && pathEqual(clean, vol+string(filepath.Separator))) {
		return errors.New("不能使用磁盘根目录")
	}
	for _, root := range systemBlockedRoots() {
		r := canonicalDir(root)
		if pathEqual(clean, r) || strings.HasPrefix(strings.ToLower(clean), strings.ToLower(r)+string(filepath.Separator)) {
			return fmt.Errorf("不能使用系统目录：%s", dir)
		}
	}
	return nil
}

// resolveSettingsDir 按当前模式解析有效录像目录并做写探测。
func resolveSettingsDir(s recordingSettings, candidates []dirCandidate, allowAny bool) (dirCandidate, error) {
	if s.Dir == "" {
		if len(candidates) == 0 {
			return dirCandidate{}, errors.New("没有可用的录像目录")
		}
		res := candidates[0]
		if err := validateWritableDir(res.Path); err != nil {
			return dirCandidate{}, err
		}
		return res, nil
	}
	if allowAny {
		if err := allowedAnyDir(s.Dir); err != nil {
			return dirCandidate{}, err
		}
		clean := canonicalDir(s.Dir)
		if err := validateWritableDir(clean); err != nil {
			return dirCandidate{}, err
		}
		return dirCandidate{Path: clean, Label: filepath.Base(clean)}, nil
	}
	c, ok := resolveCandidate(candidates, s.Dir)
	if !ok {
		return dirCandidate{}, errors.New("所选目录不在系统授权的候选目录中")
	}
	if err := validateWritableDir(c.Path); err != nil {
		return dirCandidate{}, err
	}
	return c, nil
}
