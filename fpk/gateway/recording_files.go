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
	// DurationSec 是 MP4 容器 mvhd 里的真实媒体时长（秒）；0 表示无法探测
	// （正在写入的活动分片、损坏或非 MP4 文件）。分片实际时长与设置项无关。
	DurationSec int64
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
// 目录不存在视为空列表；符号链接与非普通文件被忽略。不做 MP4 时长探测（用于清理/统计）。
func listRecordingSegments(dir, folder, camera string) ([]recordingSegment, error) {
	return listRecordingSegmentsOpt(dir, folder, camera, false)
}

// listRecordingSegmentsWithDuration 同 listRecordingSegments，并从每个已完成分片的
// MP4 mvhd 读取真实时长写入 DurationSec（结果按路径/大小/mtime 缓存，避免轮询重复读盘）。
func listRecordingSegmentsWithDuration(dir, folder, camera string) ([]recordingSegment, error) {
	return listRecordingSegmentsOpt(dir, folder, camera, true)
}

func listRecordingSegmentsOpt(dir, folder, camera string, withDuration bool) ([]recordingSegment, error) {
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
	add := func(full string, ent os.DirEntry) {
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
		seg := recordingSegment{
			Camera: camera,
			Name:   ent.Name(),
			Start:  start,
			Size:   info.Size(),
		}
		if withDuration {
			seg.DurationSec = probeMP4DurationCached(full, info.Size(), info.ModTime().UnixNano())
		}
		out = append(out, seg)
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
				add(filepath.Join(camDir, ent.Name(), e.Name()), e)
			}
			continue
		}
		add(filepath.Join(camDir, ent.Name()), ent)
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

// cleanSubdirParts 校验并返回录像根下的相对子路径分量，拒绝空、.、.. 与含分隔符的分量。
func cleanSubdirParts(parts []string) ([]string, error) {
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" || p == "." || p == ".." || strings.ContainsAny(p, `/\`) {
			return nil, fmt.Errorf("录像子目录名不合法：%q", p)
		}
		out = append(out, p)
	}
	return out, nil
}

// realSubdir 校验 root 下的 parts 各级均已存在、为真实目录（非符号链接），且解析结果
// 位于 root 的真实路径内；不创建任何目录。用于读取/归档/清理等不得落盘新建的路径。
func realSubdir(root string, parts ...string) (string, error) {
	return checkRealSubdir(root, parts, false)
}

// ensureRealSubdir 同 realSubdir，但缺失的层级会逐级创建（创建后再次 Lstat 复核），
// 用于录制写入、转码缓存等需要落盘的路径，杜绝经由中间符号链接写到共享目录之外。
func ensureRealSubdir(root string, parts ...string) (string, error) {
	return checkRealSubdir(root, parts, true)
}

func checkRealSubdir(root string, parts []string, create bool) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", fmt.Errorf("录像根目录为空")
	}
	parts, err := cleanSubdirParts(parts)
	if err != nil {
		return "", err
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", fmt.Errorf("录像根目录不可用：%w", err)
	}
	cur := root
	for _, p := range parts {
		cur = filepath.Join(cur, p)
		st, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) && create {
			if mkErr := os.Mkdir(cur, 0o750); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				return "", fmt.Errorf("创建录像子目录失败：%w", mkErr)
			}
			st, err = os.Lstat(cur)
		}
		if err != nil {
			return "", err
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("录像子目录不能是符号链接：%q", cur)
		}
		if !st.IsDir() {
			return "", fmt.Errorf("录像子目录不是目录：%q", cur)
		}
	}
	realCur, err := filepath.EvalSymlinks(cur)
	if err != nil {
		return "", fmt.Errorf("录像子目录不可解析：%w", err)
	}
	rel, err := filepath.Rel(realRoot, realCur)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("录像子目录越界：%q", cur)
	}
	return cur, nil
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
	// camDir 已存在时 EvalSymlinks 失败必须拒绝（fail-closed），不能退回词法路径放行。
	realCam := ""
	if _, err := os.Lstat(camDir); err == nil {
		resolved, err := filepath.EvalSymlinks(camDir)
		if err != nil {
			return "", fmt.Errorf("录像路径校验失败：%w", err)
		}
		realCam = resolved
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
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
		if realCam == "" {
			return "", fmt.Errorf("非法录像路径（越界）")
		}
		// 解析真实文件路径，确认仍位于规范化摄像头目录内；解析失败一律拒绝。
		realFull, err := filepath.EvalSymlinks(full)
		if err != nil {
			return "", fmt.Errorf("录像路径校验失败：%w", err)
		}
		if rel, err := filepath.Rel(realCam, realFull); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "", fmt.Errorf("非法录像路径（越界）")
		}
		return full, nil
	}
	return "", os.ErrNotExist
}

// mergeCameraDir 把 src 目录下的录像（含日期子目录）合并移动到 dst；同名文件不覆盖，
// 移动失败的保留原处；源目录清空后删除。用于摄像头目录改名（如 cam_xxx → 中文名）。
// src/dst 及其递归子目录都必须是真实目录，遇到符号链接直接跳过，不允许经由链接搬移外部文件。
func mergeCameraDir(src, dst string) {
	if src == "" || dst == "" || filepath.Clean(src) == filepath.Clean(dst) {
		return
	}
	if !isRealDir(src) {
		return
	}
	if _, err := os.Lstat(dst); err == nil {
		if !isRealDir(dst) {
			return
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dst, 0o750); err != nil {
			return
		}
		if !isRealDir(dst) {
			return
		}
	} else {
		return
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return
	}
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
		if !ent.Type().IsRegular() {
			continue
		}
		// 用 Lstat 判断目标是否已存在（含悬空/符号链接），存在就不覆盖。
		if _, err := os.Lstat(to); err == nil {
			continue
		}
		_ = os.Rename(from, to)
	}
	_ = os.Remove(src)
}

// isRealDir 判断路径存在、是目录且本身不是符号链接。
func isRealDir(p string) bool {
	st, err := os.Lstat(p)
	if err != nil {
		return false
	}
	return st.IsDir() && st.Mode()&os.ModeSymlink == 0
}
