package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const maxCameraOrderItems = 512

// cameraOrderNameRe 约束共享排序中的流名形态（仅存储 JSON，不参与路径拼接）：
// 允许中文、空格等自定义流名，拒绝控制字符与路径分隔符；首字符为 '.'、空白名
// 由 validCameraOrderName 另判。默认的 cam_* 流名天然满足。
var cameraOrderNameRe = regexp.MustCompile(`^[^\x00-\x1f/\\]{1,64}$`)

func validCameraOrderName(name string) bool {
	if strings.TrimSpace(name) == "" || strings.HasPrefix(name, ".") {
		return false
	}
	return cameraOrderNameRe.MatchString(name)
}

// uiPreferences 是所有客户端共享的服务端 UI 偏好（当前仅摄像头顺序）。
// 与 imi.settings.cameraOrder 的关系：网关模式以服务端为准，本机 localStorage 作缓存；
// 非网关端（本地 EXE/APK）仍只使用 localStorage。
type uiPreferences struct {
	CameraOrder []string `json:"camera_order"`
}

type uiPreferencesResponse struct {
	CameraOrder []string `json:"camera_order"`
	// Configured 区分「服务端尚未配置过」与「用户显式清空了顺序」：
	// 未配置时前端可以把本机已有的旧排序上报一次，避免升级后集体丢失。
	Configured bool `json:"configured"`
}

type uiPreferencesService struct {
	mu         sync.Mutex
	path       string
	configured bool
	prefs      uiPreferences
}

func newUIPreferencesService(path string) *uiPreferencesService {
	s := &uiPreferencesService{
		path:  path,
		prefs: uiPreferences{CameraOrder: []string{}},
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("[ui-preferences] 读取配置失败（%v）：%s", err, path)
		}
		return s
	}
	var p uiPreferences
	if err := json.Unmarshal(raw, &p); err != nil {
		backup := fmt.Sprintf("%s.bad.%d", path, time.Now().Unix())
		if renameErr := os.Rename(path, backup); renameErr != nil {
			log.Printf("[ui-preferences] 配置文件损坏且备份失败（%v）：%s", renameErr, path)
		} else {
			log.Printf("[ui-preferences] 配置文件损坏，已备份到 %s 并使用默认配置", backup)
		}
		return s
	}
	s.prefs = uiPreferences{CameraOrder: normalizeCameraOrder(p.CameraOrder)}
	s.configured = true
	return s
}

// normalizeCameraOrder 丢弃非法/重复项并限制数量。
func normalizeCameraOrder(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, name := range in {
		if !validCameraOrderName(name) || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
		if len(out) >= maxCameraOrderItems {
			break
		}
	}
	return out
}

func saveUIPreferences(path string, p uiPreferences) error {
	raw, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func writeUIPreferencesJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeUIPreferencesError(w http.ResponseWriter, status int, msg string) {
	writeUIPreferencesJSON(w, status, map[string]string{"error": msg})
}

func (s *uiPreferencesService) register(mux *http.ServeMux) {
	mux.HandleFunc("/ui/preferences", s.handle)
}

func (s *uiPreferencesService) handle(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.mu.Lock()
		resp := uiPreferencesResponse{
			CameraOrder: append([]string{}, s.prefs.CameraOrder...),
			Configured:  s.configured,
		}
		s.mu.Unlock()
		writeUIPreferencesJSON(w, http.StatusOK, resp)
	case http.MethodPut:
		s.handlePut(w, r)
	default:
		writeUIPreferencesError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *uiPreferencesService) handlePut(w http.ResponseWriter, r *http.Request) {
	// 与 /recording/settings 一致：有副作用的操作必须同源，挡掉跨站写入。
	if !sameOrigin(r) {
		writeUIPreferencesError(w, http.StatusForbidden, "跨站写入被拒绝")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var patch struct {
		CameraOrder        *[]string `json:"camera_order"`
		OnlyIfUnconfigured *bool     `json:"only_if_unconfigured"`
	}
	if err := dec.Decode(&patch); err != nil {
		if errors.Is(err, io.EOF) {
			writeUIPreferencesError(w, http.StatusBadRequest, "请求体不能为空")
			return
		}
		writeUIPreferencesError(w, http.StatusBadRequest, "请求体格式错误："+err.Error())
		return
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		writeUIPreferencesError(w, http.StatusBadRequest, "请求体只能包含一个 JSON 对象")
		return
	}
	if patch.CameraOrder == nil {
		writeUIPreferencesError(w, http.StatusBadRequest, "缺少 camera_order")
		return
	}
	if len(*patch.CameraOrder) > maxCameraOrderItems {
		writeUIPreferencesError(w, http.StatusBadRequest, "摄像头数量超过上限")
		return
	}
	order := normalizeCameraOrder(*patch.CameraOrder)
	if len(order) != len(*patch.CameraOrder) {
		writeUIPreferencesError(w, http.StatusBadRequest, "包含非法的摄像头流名或重复项")
		return
	}
	onlyIfUnconfigured := patch.OnlyIfUnconfigured != nil && *patch.OnlyIfUnconfigured

	// 整个「检查 → 落盘 → 更新内存」必须在同一临界区：并发 PUT 若在锁外写盘，
	// 会竞争同一个 .tmp 文件（半写内容被 rename 成正式配置），且落盘与内存
	// 更新顺序可能反转。仅当服务端尚未配置时生效的首次上报也要在锁内判断。
	s.mu.Lock()
	defer s.mu.Unlock()
	if onlyIfUnconfigured && s.configured {
		writeUIPreferencesJSON(w, http.StatusOK, uiPreferencesResponse{
			CameraOrder: append([]string{}, s.prefs.CameraOrder...),
			Configured:  true,
		})
		return
	}
	next := uiPreferences{CameraOrder: order}
	if err := saveUIPreferences(s.path, next); err != nil {
		log.Printf("[ui-preferences] 保存失败：%v", err)
		writeUIPreferencesError(w, http.StatusInternalServerError, "保存偏好失败")
		return
	}
	s.prefs = next
	s.configured = true
	writeUIPreferencesJSON(w, http.StatusOK, uiPreferencesResponse{CameraOrder: order, Configured: true})
}
