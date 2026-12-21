package main

import (
	"encoding/binary"
	"io"
	"math"
	"os"
	"sync"
)

// MP4 分片实际时长探测：读取容器 moov/mvhd 的 timescale 与 duration。
// ffmpeg segment muxer 输出的普通 MP4 在分片完成后才写入 moov（通常在文件尾部），
// 因此按顶层 box 跳读（跳过 mdat）即可低成本拿到真实时长，不受当前分片设置或
// 录制中断影响；正在写入的活动分片没有 moov，返回 0 由调用方按未知处理。
// 探测结果缓存在进程内，按 路径+size+mtime 校验复用，避免 15s 轮询反复读盘。

type mp4DurationEntry struct {
	size    int64
	modNano int64
	secs    int64
}

var mp4DurationCache sync.Map // path -> mp4DurationEntry

func probeMP4DurationCached(path string, size, modNano int64) int64 {
	if v, ok := mp4DurationCache.Load(path); ok {
		if e, ok := v.(mp4DurationEntry); ok && e.size == size && e.modNano == modNano {
			return e.secs
		}
	}
	secs := probeMP4DurationSecs(path)
	mp4DurationCache.Store(path, mp4DurationEntry{size: size, modNano: modNano, secs: secs})
	return secs
}

const (
	maxMoovBoxBytes = 16 << 20  // 正常 MP4 的 moov 通常在几十 KB 内
	maxMP4Duration  = 24 * 3600 // 单分片时长合理上限（秒），防畸形数据
)

// probeMP4DurationSecs 返回 MP4 文件 mvhd 记录的真实时长（四舍五入到秒）；
// 文件损坏、非 MP4、无 moov/mvhd 或 duration 为 0（分片式 MP4）时返回 0。
func probeMP4DurationSecs(path string) int64 {
	f, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return 0
	}
	fileSize := st.Size()
	var off int64
	var hdr [8]byte
	for off+8 <= fileSize {
		if _, err := f.Seek(off, io.SeekStart); err != nil {
			return 0
		}
		if _, err := io.ReadFull(f, hdr[:]); err != nil {
			return 0
		}
		boxSize := int64(binary.BigEndian.Uint32(hdr[:4]))
		boxType := string(hdr[4:8])
		headerLen := int64(8)
		if boxSize == 1 {
			var large [8]byte
			if _, err := io.ReadFull(f, large[:]); err != nil {
				return 0
			}
			boxSize = int64(binary.BigEndian.Uint64(large[:]))
			headerLen = 16
		} else if boxSize == 0 {
			boxSize = fileSize - off
		}
		if boxSize < headerLen || boxSize > fileSize-off {
			return 0
		}
		if boxType == "moov" {
			payload := boxSize - headerLen
			if payload <= 0 || payload > maxMoovBoxBytes {
				return 0
			}
			buf := make([]byte, payload)
			if _, err := io.ReadFull(f, buf); err != nil {
				return 0
			}
			return parseMoovDurationSecs(buf)
		}
		off += boxSize
	}
	return 0
}

// parseMoovDurationSecs 在 moov 的子 box 中找 mvhd 并解析时长。
func parseMoovDurationSecs(moov []byte) int64 {
	off := 0
	for off+8 <= len(moov) {
		size := int64(binary.BigEndian.Uint32(moov[off : off+4]))
		typ := string(moov[off+4 : off+8])
		hdr := int64(8)
		if size == 1 {
			if off+16 > len(moov) {
				return 0
			}
			size = int64(binary.BigEndian.Uint64(moov[off+8 : off+16]))
			hdr = 16
		} else if size == 0 {
			size = int64(len(moov) - off)
		}
		if size < hdr || int64(off)+size > int64(len(moov)) {
			return 0
		}
		if typ == "mvhd" {
			body := moov[off+int(hdr) : off+int(size)]
			return parseMvhdDurationSecs(body)
		}
		off += int(size)
	}
	return 0
}

func parseMvhdDurationSecs(body []byte) int64 {
	if len(body) < 20 {
		return 0
	}
	var timescale uint32
	var duration float64
	switch body[0] {
	case 0:
		timescale = binary.BigEndian.Uint32(body[12:16])
		raw := binary.BigEndian.Uint32(body[16:20])
		if raw == 0xffffffff {
			return 0
		}
		duration = float64(raw)
	case 1:
		if len(body) < 32 {
			return 0
		}
		timescale = binary.BigEndian.Uint32(body[20:24])
		raw := binary.BigEndian.Uint64(body[24:32])
		if raw == 0xffffffffffffffff {
			return 0
		}
		duration = float64(raw)
	default:
		return 0
	}
	if timescale == 0 || duration <= 0 {
		return 0
	}
	secs := math.Round(duration / float64(timescale))
	if secs < 1 || secs > maxMP4Duration {
		return 0
	}
	return int64(secs)
}
