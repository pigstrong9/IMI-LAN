package main

import (
	"context"
	"errors"
	"strings"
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
		if got, _ := rt.audioStatus(enabled, at); got != want {
			t.Fatalf("got %s want %s", got, want)
		}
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
