package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var recordingSegmentRe = regexp.MustCompile(`^(\d{8})-(\d{6})\.mp4$`)

type recordingSegment struct {
	Camera string
	Name   string
	Start  time.Time
	Size   int64
}

const segmentClockLayout = "20060102-150405"

func parseSegmentStart(name string, loc *time.Location) (time.Time, bool) {
	if !recordingSegmentRe.MatchString(name) {
		return time.Time{}, false
	}
	if loc == nil {
		loc = time.Local
	}
	t, err := time.ParseInLocation(segmentClockLayout, strings.TrimSuffix(name, ".mp4"), loc)
	if err != nil {
		return time.Time{}, false
	}
	return t, true
}

func isDateDirName(s string) bool {
	if len(s) != 8 {
		return false
	}
	for i := 0; i < 8; i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// listRecordingSegments 列出某摄像头目录（<dir>/<folder>）下的合法分片，按开始时间倒序。
// 兼容两种布局：平铺在摄像头目录下的分片，以及按日期归档到 YYYYMMDD/ 子目录里的分片。
// 目录不存在视为空列表；符号链接与非普通文件被忽略。
func listRecordingSegments(dir, folder, camera string) ([]recordingSegment, error) {
	if !recordingNameRe.MatchString(camera) {
		return nil, fmt.Errorf("摄像头名不合法：%q", camera)
	}
	if !validFolderName(folder) {
		return nil, fmt.Errorf("录像目录名不合法：%q", folder)
	}
	camDir := filepath.Join(dir, folder)
	// 摄像头目录本身若是符号链接，ReadDir 会跟随它列出共享目录外的文件。
	if st, err := os.Lstat(camDir); err == nil && st.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("录像目录不能是符号链接：%q", camDir)
	}
	entries, err := os.ReadDir(camDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []recordingSegment
	add := func(ent os.DirEntry) {
		if ent.IsDir() || ent.Type()&os.ModeSymlink != 0 || !ent.Type().IsRegular() {
			return
		}
		start, ok := parseSegmentStart(ent.Name(), time.Local)
		if !ok {
			return
		}
		info, err := ent.Info()
		if err != nil || !info.Mode().IsRegular() {
			return
		}
		out = append(out, recordingSegment{
			Camera: camera,
			Name:   ent.Name(),
			Start:  start,
			Size:   info.Size(),
		})
	}
	for _, ent := range entries {
		if ent.IsDir() {
			if !isDateDirName(ent.Name()) || ent.Type()&os.ModeSymlink != 0 {
				continue
			}
			sub, err := os.ReadDir(filepath.Join(camDir, ent.Name()))
			if err != nil {
				continue
			}
			for _, e := range sub {
				add(e)
			}
			continue
		}
		add(ent)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Start.Equal(out[j].Start) {
			return out[i].Name > out[j].Name
		}
		return out[i].Start.After(out[j].Start)
	})
	return out, nil
}

// prunableSegments 返回应当删除的分片（最旧优先）。
// segs 需按开始时间倒序；activeName 永不删除；开始时间在未来的分片也保留。
// 先按保留天数挑出超龄分片，再对剩余分片按总容量 maxBytes（0=不限）从最旧删到不超限。
func prunableSegments(segs []recordingSegment, now time.Time, retentionDays int, maxBytes int64, activeName string) []recordingSegment {
	return prunableSegmentsEx(segs, now, retentionDays, maxBytes, func(s recordingSegment) bool {
		return activeName != "" && s.Name == activeName
	})
}

// prunableSegmentsEx 与 prunableSegments 相同，但由调用方判定分片是否为「当前活动分片」。
func prunableSegmentsEx(segs []recordingSegment, now time.Time, retentionDays int, maxBytes int64, isActive func(recordingSegment) bool) []recordingSegment {
	if retentionDays < 0 {
		retentionDays = 0
	}
	key := func(s recordingSegment) string { return s.Camera + "\x00" + s.Name }
	var keepAlive []recordingSegment
	var remove []recordingSegment
	removedSet := map[string]bool{}
	cutoff := now.Add(-time.Duration(retentionDays) * 24 * time.Hour)
	for _, s := range segs {
		if isActive(s) || s.Start.After(now) {
			keepAlive = append(keepAlive, s)
			continue
		}
		if retentionDays > 0 && s.Start.Before(cutoff) {
			remove = append(remove, s)
			removedSet[key(s)] = true
			continue
		}
		keepAlive = append(keepAlive, s)
	}
	if maxBytes > 0 {
		var total int64
		for _, s := range keepAlive {
			total += s.Size
		}
		for i := len(keepAlive) - 1; i >= 0 && total > maxBytes; i-- {
			s := keepAlive[i]
			if isActive(s) || s.Start.After(now) || removedSet[key(s)] {
				continue
			}
			remove = append(remove, s)
			removedSet[key(s)] = true
			total -= s.Size
		}
	}
	sort.SliceStable(remove, func(i, j int) bool {
		return remove[i].Start.Before(remove[j].Start)
	})
	return remove
}

func dirUsageBytes(dir string) (int64, error) {
	var total int64
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	return total, err
}

// segmentFilePath 校验 camera/name 并返回分片绝对/完整路径；拒绝穿越与符号链接。
func segmentFilePath(dir, folder, name string) (string, error) {
	if !validFolderName(folder) {
		return "", fmt.Errorf("录像目录名不合法：%q", folder)
	}
	if !recordingSegmentRe.MatchString(name) {
		return "", fmt.Errorf("录像文件名不合法：%q", name)
	}
	camDir := filepath.Join(dir, folder)

	// 逐级拒绝符号链接分量：摄像头目录、日期子目录本身都不能是链接，
	// 否则 Lstat 只检查最终文件仍会跟随中间链接逃逸到共享目录之外。
	checkNoSymlink := func(p string) error {
		st, err := os.Lstat(p)
		if err != nil {
			return err
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("录像路径含符号链接：%q", p)
		}
		return nil
	}
	if err := checkNoSymlink(camDir); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	} else if err := checkNoSymlink(filepath.Join(camDir, name[:8])); err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	// 规范化后的真实目录前缀，防止链接/.. 组合绕过词法检查。
	realCam := camDir
	if resolved, err := filepath.EvalSymlinks(camDir); err == nil {
		realCam = resolved
	}
	// 优先日期子目录（YYYYMMDD/name），兼容早期平铺在摄像头目录下的分片
	cands := []string{
		filepath.Join(camDir, name[:8], name),
		filepath.Join(camDir, name),
	}
	for _, full := range cands {
		if rel, err := filepath.Rel(camDir, full); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "", fmt.Errorf("非法录像路径")
		}
		st, err := os.Lstat(full)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return "", err
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
			return "", fmt.Errorf("录像文件不是普通文件")
		}
		// 解析真实文件路径，确认仍位于规范化摄像头目录内。
		if realFull, err := filepath.EvalSymlinks(full); err == nil {
			if rel, err := filepath.Rel(realCam, realFull); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				return "", fmt.Errorf("非法录像路径（越界）")
			}
		}
		return full, nil
	}
	return "", os.ErrNotExist
}

// mergeCameraDir 把 src 目录下的录像（含日期子目录）合并移动到 dst；同名文件不覆盖，
// 移动失败的保留原处；源目录清空后删除。用于摄像头目录改名（如 cam_xxx → 中文名）。
func mergeCameraDir(src, dst string) {
	if src == "" || dst == "" || filepath.Clean(src) == filepath.Clean(dst) {
		return
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return
	}
	_ = os.MkdirAll(dst, 0o750)
	for _, ent := range entries {
		if ent.Type()&os.ModeSymlink != 0 {
			continue
		}
		from := filepath.Join(src, ent.Name())
		to := filepath.Join(dst, ent.Name())
		if ent.IsDir() {
			mergeCameraDir(from, to)
			_ = os.Remove(from)
			continue
		}
		if _, err := os.Stat(to); err == nil {
			continue
		}
		_ = os.Rename(from, to)
	}
	_ = os.Remove(src)
}
