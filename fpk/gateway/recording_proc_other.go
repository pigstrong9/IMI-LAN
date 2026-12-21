//go:build !linux && !darwin && !windows

package main

import (
	"errors"
	"os"
	"os/exec"
)

const gracefulInterrupt = false

func configureChildProcess(cmd *exec.Cmd) {}

func interruptProcess(p *os.Process) {}

func killProcess(p *os.Process) {
	if p != nil {
		_ = p.Kill()
	}
}

type processIsolation interface {
	AssignPID(pid int) error
	Close()
}

type noopIsolation struct{}

func (noopIsolation) AssignPID(int) error { return nil }
func (noopIsolation) Close()              {}

func newProcessIsolation() (processIsolation, error) { return noopIsolation{}, nil }

func diskFreeBytes(path string) (free, total uint64, err error) {
	return 0, 0, errors.New("diskFreeBytes: unsupported platform")
}
