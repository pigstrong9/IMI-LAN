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

// listRecordingSegments 列出某摄像头目录下的合法分片（按开始时间倒序）。
// 目录不存在视为空列表；符号链接与非普通文件被忽略。
func listRecordingSegments(dir, camera string) ([]recordingSegment, error) {
	if !recordingNameRe.MatchString(camera) {
		return nil, fmt.Errorf("摄像头名不合法：%q", camera)
	}
	camDir := filepath.Join(dir, camera)
	entries, err := os.ReadDir(camDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []recordingSegment
	for _, ent := range entries {
		if ent.IsDir() || ent.Type()&os.ModeSymlink != 0 || !ent.Type().IsRegular() {
			continue
		}
		start, ok := parseSegmentStart(ent.Name(), time.Local)
		if !ok {
			continue
		}
		info, err := ent.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		out = append(out, recordingSegment{
			Camera: camera,
			Name:   ent.Name(),
			Start:  start,
			Size:   info.Size(),
		})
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
func segmentFilePath(dir, camera, name string) (string, error) {
	if !recordingNameRe.MatchString(camera) {
		return "", fmt.Errorf("摄像头名不合法：%q", camera)
	}
	if !recordingSegmentRe.MatchString(name) {
		return "", fmt.Errorf("录像文件名不合法：%q", name)
	}
	camDir := filepath.Join(dir, camera)
	full := filepath.Join(camDir, name)
	if rel, err := filepath.Rel(camDir, full); err != nil || rel != name {
		return "", fmt.Errorf("非法录像路径")
	}
	if rel, err := filepath.Rel(dir, full); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("非法录像路径")
	}
	st, err := os.Lstat(full)
	if err != nil {
		return "", err
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
		return "", fmt.Errorf("录像文件不是普通文件")
	}
	return full, nil
}
