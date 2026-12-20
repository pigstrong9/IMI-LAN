//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

// Windows：无法向子进程发 SIGINT；使用 Job Object（KILL_ON_JOB_CLOSE）保证
// 侧车退出或被强杀时 ffmpeg 一定结束，避免残留进程继续写录像文件。
const gracefulInterrupt = false

const (
	createNoWindow = 0x08000000
	processSetQuota = 0x0100
	processTerminate = 0x0001
	jobObjectExtendedLimitInformation = 9
	jobLimitKillOnJobClose = 0x2000
)

var (
	kernel32                    = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObjectW        = kernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject = kernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJob      = kernel32.NewProc("AssignProcessToJobObject")
	procGetDiskFreeSpaceExW     = kernel32.NewProc("GetDiskFreeSpaceExW")
)

type jobBasicLimitInfo struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type jobIOCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobExtendedLimitInfo struct {
	BasicLimitInformation jobBasicLimitInfo
	IoInfo                jobIOCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type windowsJob struct {
	handle syscall.Handle
}

func configureChildProcess(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= createNoWindow
}

func interruptProcess(p *os.Process) {
	// Windows 子进程没有可接收的 SIGINT；交给 killProcess 直接结束。
	_ = p
}

func killProcess(p *os.Process) {
	if p == nil {
		return
	}
	_ = p.Kill()
}

type processIsolation interface {
	AssignPID(pid int) error
	Close()
}

func newProcessIsolation() (processIsolation, error) {
	h, _, err := procCreateJobObjectW.Call(0, 0)
	if h == 0 {
		return nil, fmt.Errorf("CreateJobObjectW: %w", err)
	}
	job := &windowsJob{handle: syscall.Handle(h)}
	var info jobExtendedLimitInfo
	info.BasicLimitInformation.LimitFlags = jobLimitKillOnJobClose
	r1, _, e := procSetInformationJobObject.Call(
		uintptr(job.handle),
		uintptr(jobObjectExtendedLimitInformation),
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if r1 == 0 {
		_ = syscall.CloseHandle(job.handle)
		return nil, fmt.Errorf("SetInformationJobObject: %w", e)
	}
	return job, nil
}

func (j *windowsJob) AssignPID(pid int) error {
	hProc, err := syscall.OpenProcess(processSetQuota|processTerminate, false, uint32(pid))
	if err != nil {
		return fmt.Errorf("OpenProcess: %w", err)
	}
	defer syscall.CloseHandle(hProc)
	r1, _, e := procAssignProcessToJob.Call(uintptr(j.handle), uintptr(hProc))
	if r1 == 0 {
		return fmt.Errorf("AssignProcessToJobObject: %w", e)
	}
	return nil
}

func (j *windowsJob) Close() {
	if j.handle != 0 {
		_ = syscall.CloseHandle(j.handle)
		j.handle = 0
	}
}

func diskFreeBytes(path string) (free, total uint64, err error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, 0, err
	}
	var freeAvail, totalBytes, totalFree uint64
	r1, _, e := procGetDiskFreeSpaceExW.Call(
		uintptr(unsafe.Pointer(p)),
		uintptr(unsafe.Pointer(&freeAvail)),
		uintptr(unsafe.Pointer(&totalBytes)),
		uintptr(unsafe.Pointer(&totalFree)),
	)
	if r1 == 0 {
		return 0, 0, fmt.Errorf("GetDiskFreeSpaceExW: %w", e)
	}
	return freeAvail, totalBytes, nil
}
