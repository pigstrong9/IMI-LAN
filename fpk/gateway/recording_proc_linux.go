//go:build linux

package main

import (
	"os"
	"os/exec"
	"syscall"
)

// Linux：独立进程组 + 父进程死亡信号，网关退出/被杀时子进程不残留。
const gracefulInterrupt = true

func configureChildProcess(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
	cmd.SysProcAttr.Pdeathsig = syscall.SIGTERM
}

func interruptProcess(p *os.Process) {
	if p == nil {
		return
	}
	if err := syscall.Kill(-p.Pid, syscall.SIGINT); err != nil {
		_ = p.Signal(os.Interrupt)
	}
}

func killProcess(p *os.Process) {
	if p == nil {
		return
	}
	if err := syscall.Kill(-p.Pid, syscall.SIGKILL); err != nil {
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
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	bsize := uint64(st.Bsize)
	return st.Bavail * bsize, st.Blocks * bsize, nil
}
