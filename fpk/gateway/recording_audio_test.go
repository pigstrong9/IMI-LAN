package main

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestProbePacketRequiresPayload(t *testing.T) {
	for row, ok := range map[string]bool{
		"Audio: pcm_alaw":                       false,
		"#codec_id 0: pcm_alaw\n":               false,
		"0, 0, 0, 160, 0, 0x00000000":           false,
		"0, -1, -1, 160, 160, 0x00000000":       true,
		"#tb 0: 1/16000\n0, 0, 0, 1, 2, 0x0123": true,
	} {
		if probePacket.MatchString(row) != ok {
			t.Errorf("unexpected packet evidence %q", row)
		}
	}
}

func TestAudioModes(t *testing.T) {
	for _, tc := range []struct{ mode, want string }{{"", "-an"}, {"copy", "-map 0:a:0? -c:a copy"}, {"aac", "-map 0:a:0? -c:a aac -ar 16000 -ac 1 -b:a 32k"}} {
		args := strings.Join(segmentArgs("stream", "cam", t.TempDir(), 300, tc.mode), " ")
		if !strings.Contains(args, tc.want) || !strings.Contains(args, "-c:v copy") {
			t.Fatal(args)
		}
	}
	if !strings.Contains(strings.Join(buildPlayArgs("in", "out"), " "), "-map 0:a:0? -c:a copy") {
		t.Fatal("missing playback audio")
	}
}

func TestAudioSwitchAndFallback(t *testing.T) {
	c := newFakeController(map[string]string{"cam_a": "source"})
	s := enabledSettings("cam_a")
	m, _ := newTestManager(t, c, s)
	waitStartCount(t, c, 1)
	if !strings.Contains(strings.Join(c.argAt(0), " "), "-an") {
		t.Fatal("audio must default off")
	}
	m.call(func() {
		m.deps.inspectAudio = func(context.Context, string, string) (string, string) { return "copy", "" }
	})
	s.Cameras = map[string]cameraSetting{"cam_a": {Enabled: true, Audio: true}}
	m.apply(s)
	waitStartCount(t, c, 2)
	if !strings.Contains(strings.Join(c.argAt(1), " "), "-c:a copy") {
		t.Fatal(c.argAt(1))
	}
	c.proc(1).finish(errors.New("audio error"))
	waitStartCount(t, c, 3)
	waitCam(t, m, "cam_a", func(cs cameraStatus) bool { return cs.State == stateRecording && cs.AudioWarning != "" })
	if !strings.Contains(strings.Join(c.argAt(2), " "), "-an") {
		t.Fatal(c.argAt(2))
	}
	m.apply(enabledSettings("cam_a"))
	waitStartCount(t, c, 4)
	if !strings.Contains(strings.Join(c.argAt(3), " "), "-an") {
		t.Fatal("audio not disabled")
	}
}

func TestAudioTelemetry(t *testing.T) {
	now := time.Now()
	p := &execManagedProc{audioMeter: &audioMeter{}}
	rt := cameraRuntime{proc: p, runStart: now, audio: audioRuntime{mode: "copy", requested: true, ready: true}}
	check := func(enabled bool, at time.Time, want string) {
		if got, _ := rt.audioStatus(enabled, true, at); got != want {
			t.Fatalf("got %s want %s", got, want)
		}
	}
	if got, _ := rt.audioStatus(true, false, now); got != "idle" {
		t.Fatalf("desired=false got %s want idle", got)
	}
	check(true, now, "pending")
	check(true, now.Add(30*time.Second), "video_only")
	p.Write([]byte("[info] Audio: aac\n[showinfo @ 0x100] [info] n:  0 si"))
	check(true, now, "pending")
	p.Write([]byte("ze:   216 pts:0\n"))
	check(true, time.Now(), "recording")
	check(false, time.Now(), "off")
	check(true, now.Add(time.Minute), "video_only")
}

func TestAudioDisconnectAndRecovery(t *testing.T) {
	c := newFakeController(map[string]string{"cam_a": "x"})
	s := enabledSettings("cam_a")
	s.Cameras["cam_a"] = cameraSetting{Enabled: true, Audio: true}
	now := time.Now()
	probes := 0
	m := newRecordingManager(recorderDeps{ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list, logf: t.Logf,
		now: func() time.Time { return now }, streamEvery: time.Hour, backoffDelays: []time.Duration{10 * time.Millisecond},
		inspectAudio: func(context.Context, string, string) (string, string) { probes++; return "aac", "" }}, s, []dirCandidate{{Path: t.TempDir()}}, false, "")
	defer m.close()
	waitStartCount(t, c, 1)
	for i := 1; i <= 2; i++ {
		if i == 2 {
			m.call(func() { now = now.Add(70 * time.Second) })
		}
		c.proc(i - 1).finish(errors.New("RTSP EOF"))
		waitStartCount(t, c, i+1)
		if !strings.Contains(strings.Join(c.argAt(i), " "), "-c:a aac") {
			t.Fatal("lost audio", i)
		}
	}
	if probes != 3 {
		t.Fatal(probes)
	}
	c.proc(2).finish(errors.New("audio encoder error"))
	waitStartCount(t, c, 4)
	if !strings.Contains(strings.Join(c.argAt(3), " "), "-an") {
		t.Fatal("no fallback")
	}
	tick := func(d time.Duration) { m.call(func() { now = now.Add(d); m.reconcileOneLocked(m.cams["cam_a"]) }) }
	tick(20 * time.Second)
	if c.startCount() != 4 {
		t.Fatal("premature retry")
	}
	tick(11 * time.Second)
	waitStartCount(t, c, 5)
	if !strings.Contains(strings.Join(c.argAt(4), " "), "-c:a aac") {
		t.Fatal("retry failed")
	}
}

func TestCancelAudioRetry(t *testing.T) {
	for _, reason := range []string{"camera", "global", "audio", "shutdown"} {
		c := newFakeController(map[string]string{"a": "x"})
		s := enabledSettings("a")
		s.Cameras["a"] = cameraSetting{Enabled: true, Audio: true}
		started := make(chan struct{})
		cancelled := make(chan struct{})
		count := 0
		now := time.Now()
		m := newRecordingManager(recorderDeps{ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list, logf: t.Logf,
			streamEvery: time.Hour, now: func() time.Time { return now },
			inspectAudio: func(ctx context.Context, _, _ string) (string, string) {
				count++
				if count == 1 {
					return "", "missing"
				}
				close(started)
				<-ctx.Done()
				close(cancelled)
				return "copy", ""
			}}, s, []dirCandidate{{Path: t.TempDir()}}, false, "")
		t.Cleanup(m.close)
		waitStartCount(t, c, 1)
		m.call(func() { now = now.Add(time.Minute); m.reconcileOneLocked(m.cams["a"]) })
		select {
		case <-started:
		case <-time.After(time.Second):
			t.Fatal(reason)
		}
		if reason == "shutdown" {
			m.close()
		} else {
			s.Enabled = reason != "global"
			s.Cameras = map[string]cameraSetting{"a": {Enabled: reason != "camera", Audio: reason != "audio"}}
			m.apply(s)
		}
		select {
		case <-cancelled:
		case <-time.After(time.Second):
			t.Fatal("not cancelled", reason)
		}
		if reason == "audio" {
			waitStartCount(t, c, 2)
			if !strings.Contains(strings.Join(c.argAt(1), " "), "-an") {
				t.Fatal(reason)
			}
		} else if c.startCount() != 1 {
			t.Fatal(reason)
		}
	}
}

func TestAudioFailurePatterns(t *testing.T) {
	for text, want := range map[string]bool{
		"[aac @ 0x1] Error while decoding stream #0:1: Invalid data found":                               true,
		"Malformed AAC bitstream detected: use the audio bitstream filter 'aac_adtstoasc'":               true,
		"Could not find tag for codec pcm_alaw in stream #1, codec not currently supported in container": true,
		"Could not write header for output file #0 (incorrect codec parameters ?): Invalid argument":     true,
		"Unknown encoder 'aac'":               true,
		"Unknown bitstream filter 'showinfo'": true,
		"RTSP EOF":                            false,
		"[rtsp @ 0x1] method DESCRIBE failed: 401 Unauthorized": false,
		"Connection refused": false,
	} {
		if got := audioFailure.MatchString(text); got != want {
			t.Errorf("audioFailure(%q)=%v want %v", text, got, want)
		}
	}
}

func TestAudioUnmatchedErrorFallsBackToVideoOnly(t *testing.T) {
	c := newFakeController(map[string]string{"cam_a": "x"})
	s := enabledSettings("cam_a")
	s.Cameras["cam_a"] = cameraSetting{Enabled: true, Audio: true}
	probes := 0
	m := newRecordingManager(recorderDeps{ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list, logf: t.Logf,
		streamEvery: time.Hour, backoffDelays: []time.Duration{10 * time.Millisecond},
		inspectAudio: func(context.Context, string, string) (string, string) { probes++; return "copy", "" }},
		s, []dirCandidate{{Path: t.TempDir()}}, false, "")
	defer m.close()
	waitStartCount(t, c, 1)
	if !strings.Contains(strings.Join(c.argAt(0), " "), "-c:a copy") {
		t.Fatal(c.argAt(0))
	}
	// 错误文本未命中 audioFailure：第一次快速失败后允许重新探测再试音频
	c.proc(0).finish(errors.New("unexpected output failure"))
	waitStartCount(t, c, 2)
	if !strings.Contains(strings.Join(c.argAt(1), " "), "-c:a copy") {
		t.Fatal("first quick failure should still retry audio:", c.argAt(1))
	}
	// 连续第二次快速失败：熔断降级为仅视频
	c.proc(1).finish(errors.New("unexpected output failure"))
	waitStartCount(t, c, 3)
	if !strings.Contains(strings.Join(c.argAt(2), " "), "-an") {
		t.Fatal("second quick failure should fall back to video only:", c.argAt(2))
	}
	if probes != 2 {
		t.Fatalf("probes=%d want 2", probes)
	}
	cs := waitCam(t, m, "cam_a", func(cs cameraStatus) bool {
		return cs.State == stateRecording && cs.AudioState == "video_only"
	})
	if cs.AudioWarning == "" {
		t.Fatal("missing audio warning after fallback")
	}
}

func TestAudioStableRunDisconnectKeepsAudio(t *testing.T) {
	c := newFakeController(map[string]string{"cam_a": "x"})
	s := enabledSettings("cam_a")
	s.Cameras["cam_a"] = cameraSetting{Enabled: true, Audio: true}
	now := time.Now()
	probes := 0
	m := newRecordingManager(recorderDeps{ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list, logf: t.Logf,
		streamEvery: time.Hour, backoffDelays: []time.Duration{10 * time.Millisecond}, now: func() time.Time { return now },
		inspectAudio: func(context.Context, string, string) (string, string) { probes++; return "copy", "" }},
		s, []dirCandidate{{Path: t.TempDir()}}, false, "")
	defer m.close()
	waitStartCount(t, c, 1)
	m.call(func() { now = now.Add(70 * time.Second) })
	c.proc(0).finish(errors.New("RTSP EOF"))
	waitStartCount(t, c, 2)
	if !strings.Contains(strings.Join(c.argAt(1), " "), "-c:a copy") {
		t.Fatal("stable disconnect should keep audio:", c.argAt(1))
	}
	if probes != 2 {
		t.Fatalf("probes=%d want 2", probes)
	}
}

func TestSettingsRestartKeepsAudioMode(t *testing.T) {
	c := newFakeController(map[string]string{"cam_a": "x"})
	s := enabledSettings("cam_a")
	s.Cameras["cam_a"] = cameraSetting{Enabled: true, Audio: true}
	probes := 0
	m := newRecordingManager(recorderDeps{ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list, logf: t.Logf,
		streamEvery: time.Hour, backoffDelays: []time.Duration{10 * time.Millisecond},
		inspectAudio: func(context.Context, string, string) (string, string) { probes++; return "copy", "" }},
		s, []dirCandidate{{Path: t.TempDir()}}, false, "")
	defer m.close()
	waitStartCount(t, c, 1)
	s.SegmentSecs = 600
	m.apply(s)
	waitStartCount(t, c, 2)
	if !strings.Contains(strings.Join(c.argAt(1), " "), "-c:a copy") {
		t.Fatal("segment change must keep audio mode:", c.argAt(1))
	}
	if probes != 1 {
		t.Fatalf("segment change should not re-probe audio; probes=%d", probes)
	}
}

func TestAudioProbeResetsRecordingState(t *testing.T) {
	c := newFakeController(map[string]string{"cam_a": "x"})
	s := enabledSettings("cam_a")
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseProbe := func() { releaseOnce.Do(func() { close(release) }) }
	m := newRecordingManager(recorderDeps{ffmpegPath: "ffmpeg", startProc: c.start, listStreams: c.list, logf: t.Logf,
		streamEvery: time.Hour, backoffDelays: []time.Duration{10 * time.Millisecond},
		inspectAudio: func(ctx context.Context, _, _ string) (string, string) {
			close(started)
			<-release
			return "copy", ""
		}},
		s, []dirCandidate{{Path: t.TempDir()}}, false, "")
	defer func() { releaseProbe(); m.close() }()
	waitStartCount(t, c, 1)
	if !strings.Contains(strings.Join(c.argAt(0), " "), "-an") {
		t.Fatal(c.argAt(0))
	}
	s.Cameras["cam_a"] = cameraSetting{Enabled: true, Audio: true}
	m.apply(s)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("audio probe did not start")
	}
	// 探测期间不应继续报告 recording
	cs := waitCam(t, m, "cam_a", func(cs cameraStatus) bool { return cs.State == stateIdle })
	if cs.AudioState != "pending" {
		t.Fatalf("audio_state=%q want pending during probe", cs.AudioState)
	}
	releaseProbe()
	waitStartCount(t, c, 2)
	if !strings.Contains(strings.Join(c.argAt(1), " "), "-c:a copy") {
		t.Fatal("audio toggle on should start with audio:", c.argAt(1))
	}
}
