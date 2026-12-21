//go:build windows

package main

import (
	"os/exec"
	"testing"
	"time"
)

func TestWindowsJobKillsChildOnClose(t *testing.T) {
	job, err := newProcessIsolation()
	if err != nil {
		t.Fatalf("newProcessIsolation: %v", err)
	}
	cmd := exec.Command("ping", "-n", "20", "127.0.0.1")
	configureChildProcess(cmd)
	if err := cmd.Start(); err != nil {
		job.Close()
		t.Skipf("cannot start ping: %v", err)
	}
	if err := job.AssignPID(cmd.Process.Pid); err != nil {
		job.Close()
		_ = cmd.Process.Kill()
		t.Fatalf("AssignPID: %v", err)
	}
	job.Close()
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatal("child survived job close")
	}
}
