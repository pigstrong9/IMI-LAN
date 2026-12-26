package main

import (
	"bytes"
	"context"
	"os/exec"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
)

type audioRuntime struct {
	cancel     context.CancelFunc
	generation int
	ready      bool
	mode       string
	warning    string
	requested  bool
	retryAt    time.Time
	delay      time.Duration
	switching  bool
	badRuns    int // 连续短命音频进程计数，用于无法识别错误文本时的熔断降级
}

func (a *audioRuntime) reset() {
	if a.cancel != nil {
		a.cancel()
	}
	*a = audioRuntime{generation: a.generation + 1}
}

var firstAudio = regexp.MustCompile(`(?i)Audio:\s*([a-z0-9_]+)`)

// framecrc emits a row only for a packet, not for an SDP declaration.
// Its fifth column is the byte count, independent of the signal amplitude.
var probePacket = regexp.MustCompile(`(?m)^\s*0,\s*-?\d+,\s*-?\d+,\s*\d+,\s*[1-9]\d*,\s*0x[0-9a-fA-F]+`)

func inspectAudio(ctx context.Context, ffmpeg, url string) (string, string) {
	cmd := exec.CommandContext(ctx, ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "info",
		"-rtsp_transport", "tcp", "-timeout", "5000000", "-analyzeduration", "100000", "-probesize", "32768", "-i", url,
		"-map", "0:a:0", "-c:a", "copy", "-frames:a", "1", "-f", "framecrc", "pipe:1")
	configureChildProcess(cmd)
	tail := &tailBuffer{max: 16384}
	cmd.Stderr = tail
	packets := &tailBuffer{max: 4096}
	cmd.Stdout = packets
	err := cmd.Run()
	info := tail.String()
	if match := firstAudio.FindStringSubmatch(info); match != nil {
		if err != nil || ctx.Err() != nil || !probePacket.MatchString(packets.String()) {
			return "", "未收到音频包，仅录制视频"
		}
		if strings.EqualFold(match[1], "aac") {
			return "copy", ""
		}
		return "aac", ""
	}
	if strings.Contains(info, "Video:") {
		return "", "未检测到音轨，仅录制视频"
	}
	return "", "未能确认音轨，仅录制视频"
}

// A stream advertised in SDP does not prove FFmpeg is writing audio packets.
type audioMeter struct {
	last    atomic.Int64
	partial []byte
	tail    *tailBuffer
}

var packetSize = regexp.MustCompile(`^\[showinfo @ [^]]+\] \[info\] n:\s*\d+ size:\s*[1-9]\d* `)

// Keep stream metadata and per-packet diagnostics out of the error tail.
func (p *audioMeter) Write(data []byte) (int, error) {
	p.partial = append(p.partial, data...)
	for {
		i := bytes.IndexByte(p.partial, '\n')
		if i < 0 {
			break
		}
		line := p.partial[:i+1]
		if packetSize.Match(line) {
			p.last.Store(time.Now().UnixNano())
		} else if p.tail != nil && !bytes.Contains(line, []byte("[info]")) {
			_, _ = p.tail.Write(line)
		}
		p.partial = p.partial[i+1:]
	}
	if len(p.partial) > 8192 {
		p.partial = nil
	}
	return len(data), nil
}

func (p *audioMeter) lastAudio() time.Time {
	if n := p.last.Load(); n > 0 {
		return time.Unix(0, n)
	}
	return time.Time{}
}

func (rt *cameraRuntime) audioStatus(enabled, desired bool, now time.Time) (string, string) {
	a := &rt.audio
	if !enabled {
		return "off", ""
	}
	if !desired {
		return "idle", ""
	}
	if rt.proc == nil || rt.stopRequested {
		return "pending", a.warning
	}
	if a.mode == "" {
		return "video_only", a.warning
	}
	since := rt.runStart
	if p, ok := rt.proc.(interface{ lastAudio() time.Time }); ok {
		if last := p.lastAudio(); !last.IsZero() {
			if now.Sub(last) < 10*time.Second {
				return "recording", ""
			}
			since = last
		}
	}
	if now.Sub(since) > 20*time.Second {
		return "video_only", "未收到音频包，等待恢复"
	}
	return "pending", a.warning
}

// Ordinary EOF, RTSP disconnects and short runs never imply an audio error.
var audioFailure = regexp.MustCompile(`(?im)` +
	`audio (?:encoder|decoder|error|encoding failed)|` +
	`(?:aost#|aist#|aac @|audio:|audio stream|audio codec).*(?:failed|error|invalid|unsupported)|` +
	`(?:error|failed).*audio (?:stream|codec|encoder)|` +
	`malformed aac|aac_adtstoasc|could not write header|could not find tag for codec|` +
	`codec .* not currently supported in container|unknown encoder|` +
	`(?:unrecognized option|not found|error|unknown bitstream filter).*showinfo|showinfo.*(?:not found|error)`)

func (a *audioRuntime) deferRetry(now time.Time) {
	if a.delay == 0 {
		a.delay = 30 * time.Second
	} else {
		a.delay = min(5*time.Minute, 2*a.delay)
	}
	a.retryAt = now.Add(a.delay)
}

// Reuse the manager's reconciliation loop. Never stop a healthy video-only
// recorder just to probe. Retry only after a positive, current probe.
func (m *recordingManager) retryAudio(rt *cameraRuntime, now time.Time) {
	a := &rt.audio
	if !a.requested || a.cancel != nil || rt.stopRequested {
		return
	}
	state, _ := rt.audioStatus(true, m.desiredRunLocked(rt.name), now)
	if state == "recording" {
		a.retryAt = time.Time{}
		if now.Sub(rt.runStart) >= m.deps.stableAfter {
			a.delay = 0
			a.badRuns = 0
		}
		return
	}
	if state != "video_only" {
		return
	}
	if a.retryAt.IsZero() {
		a.deferRetry(now)
	}
	if !now.Before(a.retryAt) {
		m.probeAudio(rt, true)
	}
}

func (m *recordingManager) audioReady(rt *cameraRuntime) bool {
	if !m.settings.Cameras[rt.name].Audio || rt.audio.ready {
		return true
	}
	if rt.audio.cancel == nil {
		m.probeAudio(rt, false)
	}
	return false
}

func (m *recordingManager) probeAudio(rt *cameraRuntime, retry bool) {
	a := &rt.audio
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	a.cancel = cancel
	generation := a.generation
	url := buildStreamRTSPURL(m.deps.rtspBase, rt.name)
	go func() {
		defer cancel()
		mode, warning := m.deps.inspectAudio(ctx, m.deps.ffmpegPath, url)
		m.call(func() {
			if generation != a.generation {
				return
			}
			a.cancel = nil
			if rt.stopRequested || !m.settings.Cameras[rt.name].Audio || !m.desiredRunLocked(rt.name) {
				return
			}
			if retry {
				now := m.deps.now()
				if state, _ := rt.audioStatus(true, m.desiredRunLocked(rt.name), now); state != "video_only" {
					return
				}
				if ctx.Err() != nil || warning != "" || mode == "" {
					a.warning = "仅录视频，音轨尚未恢复"
					a.deferRetry(now)
					return
				}
				a.switching = true
				a.mode = mode
				a.retryAt = time.Time{}
				a.warning = "检测到音轨，正在恢复"
				m.requestStopLocked(rt)
				return
			}
			a.ready = true
			a.mode, a.warning = mode, warning
			if mode == "" {
				a.deferRetry(m.deps.now())
			}
			m.reconcileOneLocked(rt)
		})
	}()
}
