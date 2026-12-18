// 桌面与浏览器操控核心类型、元素快照缓存、应用保护策略与紧急中止控制。
package computer

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Permissions 描述当前 macOS 桌面操控所需的系统授权状态。
type Permissions struct {
	Supported       bool   `json:"supported"`
	Accessibility   bool   `json:"accessibility"`
	ScreenRecording bool   `json:"screenRecording"`
	Hint            string `json:"hint,omitempty"`
}

// Rect 表示屏幕逻辑坐标系下的矩形区域（左上角为原点，单位点 pt）。
type Rect struct {
	X int `json:"x"`
	Y int `json:"y"`
	W int `json:"w"`
	H int `json:"h"`
}

// Center 返回矩形中心点的逻辑坐标。
func (r Rect) Center() (int, int) {
	return r.X + r.W/2, r.Y + r.H/2
}

// WindowInfo 描述一个当前打开的可见桌面窗口。
type WindowInfo struct {
	WindowID  int    `json:"windowId"`
	PID       int    `json:"pid"`
	AppName   string `json:"appName"`
	BundleID  string `json:"bundleId,omitempty"`
	Title     string `json:"title,omitempty"`
	Bounds    Rect   `json:"bounds"`
	Frontmost bool   `json:"frontmost,omitempty"`
}

// UIElement 描述通过 macOS 无障碍树提取的单个可交互控件及其逻辑坐标。
type UIElement struct {
	ID          int    `json:"id"`
	Role        string `json:"role"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	Value       string `json:"value,omitempty"`
	Bounds      Rect   `json:"bounds"`
	Enabled     bool   `json:"enabled"`
}

// Label 返回供模型与日志展示的简短控件名称。
func (e UIElement) Label() string {
	for _, s := range []string{e.Title, e.Description, e.Value} {
		s = strings.TrimSpace(s)
		if s != "" {
			r := []rune(s)
			if len(r) > 48 {
				return string(r[:48]) + "…"
			}
			return s
		}
	}
	return e.Role
}

// InspectResult 是桌面窗口与无障碍控件树巡检的结构化返回。
type InspectResult struct {
	SnapshotID  string       `json:"snapshotId,omitempty"`
	FrontApp    string       `json:"frontApp,omitempty"`
	TargetApp   string       `json:"targetApp,omitempty"`
	TargetPID   int          `json:"targetPid,omitempty"`
	WindowID    int          `json:"windowId,omitempty"`
	WindowBound Rect         `json:"windowBounds,omitempty"`
	ScreenWidth int          `json:"screenWidth,omitempty"`
	ScreenHigh  int          `json:"screenHeight,omitempty"`
	Windows     []WindowInfo `json:"windows,omitempty"`
	Elements    []UIElement  `json:"elements,omitempty"`
	Summary     string       `json:"summary,omitempty"`
	Permissions Permissions  `json:"permissions"`
}

// ScreenshotResult 保存桌面截屏结果（已归一化到逻辑尺寸，可选叠加 Set-of-Mark 标号框）。
type ScreenshotResult struct {
	SnapshotID   string `json:"snapshotId,omitempty"`
	AppName      string `json:"appName,omitempty"`
	WindowID     int    `json:"windowId,omitempty"`
	OriginX      int    `json:"originX"`
	OriginY      int    `json:"originY"`
	LogicalW     int    `json:"logicalWidth"`
	LogicalH     int    `json:"logicalHeight"`
	ImageW       int    `json:"imageWidth"`
	ImageH       int    `json:"imageHeight"`
	Annotated    bool   `json:"annotated"`
	ElementCount int    `json:"elementCount,omitempty"`
	PNGBytes     []byte `json:"-"`
}

// ActionInput 定义统一的桌面操控动作入参。
type ActionInput struct {
	Action      string   `json:"action"`
	App         string   `json:"app,omitempty"`
	ElementID   int      `json:"elementId,omitempty"`
	ToElementID int      `json:"toElementId,omitempty"`
	X           *int     `json:"x,omitempty"`
	Y           *int     `json:"y,omitempty"`
	ToX         *int     `json:"toX,omitempty"`
	ToY         *int     `json:"toY,omitempty"`
	Text        string   `json:"text,omitempty"`
	Keys        []string `json:"keys,omitempty"`
	DeltaX      int      `json:"deltaX,omitempty"`
	DeltaY      int      `json:"deltaY,omitempty"`
	PressEnter  bool     `json:"pressEnter,omitempty"`
	ClearFirst  bool     `json:"clearFirst,omitempty"`
	WaitMs      int      `json:"waitMs,omitempty"`
}

// ActionResult 描述单次桌面操控执行后的结果与目标信息。
type ActionResult struct {
	Action      string `json:"action"`
	App         string `json:"app,omitempty"`
	ElementDesc string `json:"element,omitempty"`
	X           int    `json:"x,omitempty"`
	Y           int    `json:"y,omitempty"`
	Detail      string `json:"detail"`
}

// Policy 定义桌面操控的应用安全护栏（黑名单默认拦截密码管理器与钥匙串）。
type Policy struct {
	BlockedApps []string
}

// DefaultBlockedApps 是默认禁止操控的高敏应用名称片段（防误触钥匙串与密码管理器）。
var DefaultBlockedApps = []string{
	"Keychain Access",
	"钥匙串访问",
	"1Password",
	"Bitwarden",
	"KeePassXC",
	"Passwords",
	"密码",
}

// CheckAppAllowed 校验目标应用名称或 BundleID 是否命中安全黑名单。
func (p Policy) CheckAppAllowed(appName, bundleID string) error {
	list := p.BlockedApps
	if len(list) == 0 {
		list = DefaultBlockedApps
	}
	nameLower := strings.ToLower(strings.TrimSpace(appName))
	bundleLower := strings.ToLower(strings.TrimSpace(bundleID))
	for _, raw := range list {
		rule := strings.ToLower(strings.TrimSpace(raw))
		if rule == "" {
			continue
		}
		if (nameLower != "" && strings.Contains(nameLower, rule)) ||
			(bundleLower != "" && strings.Contains(bundleLower, rule)) {
			return fmt.Errorf("应用「%s」位于桌面操控保护黑名单中，已拦截操作（如需允许请在设置中调整保护名单）", appName)
		}
	}
	return nil
}

// Snapshot 保存最近一次无障碍树巡检的元素映射，使模型可直接用 elementId 精确点击。
type Snapshot struct {
	ID        string
	AppName   string
	BundleID  string
	PID       int
	WindowID  int
	Bounds    Rect
	Elements  map[int]UIElement
	Ordered   []UIElement
	CreatedAt time.Time
}

// SnapshotStore 线程安全地维护最近一次桌面控件快照，供 desktop_click/type/drag 按编号解析坐标。
type SnapshotStore struct {
	mu     sync.RWMutex
	seq    uint64
	latest *Snapshot
}

// DefaultSnapshots 是进程内共享的桌面元素快照存储。
var DefaultSnapshots = &SnapshotStore{}

// Put 存入新的无障碍元素快照并返回其快照 ID。
func (s *SnapshotStore) Put(appName, bundleID string, pid, windowID int, bounds Rect, elements []UIElement) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	id := fmt.Sprintf("snap_%d", s.seq)
	byID := make(map[int]UIElement, len(elements))
	ordered := make([]UIElement, len(elements))
	copy(ordered, elements)
	for _, el := range ordered {
		byID[el.ID] = el
	}
	s.latest = &Snapshot{
		ID:        id,
		AppName:   appName,
		BundleID:  bundleID,
		PID:       pid,
		WindowID:  windowID,
		Bounds:    bounds,
		Elements:  byID,
		Ordered:   ordered,
		CreatedAt: time.Now(),
	}
	return id
}

// Latest 返回最近一次无障碍快照（若已过期超过 3 分钟仍可读取但调用方应优先重新巡检）。
func (s *SnapshotStore) Latest() *Snapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.latest
}

// ResolveElement 根据 elementId 从最近快照中查找控件及其所属应用。
func (s *SnapshotStore) ResolveElement(id int) (UIElement, *Snapshot, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.latest == nil {
		return UIElement{}, nil, errors.New("尚未获取桌面控件快照，请先调用 desktop_inspect 扫描界面")
	}
	el, ok := s.latest.Elements[id]
	if !ok {
		return UIElement{}, nil, fmt.Errorf("未找到编号为 [%d] 的控件（当前快照共有 %d 个控件，请先重新调用 desktop_inspect）", id, len(s.latest.Elements))
	}
	return el, s.latest, nil
}

// 全局紧急刹车状态（由 ⌘⇧Esc 或 IPC computer.abort 触发，确保任何在途键鼠动作立即停手）。
var abortUntilNano atomic.Int64

// TriggerEmergencyStop 触发紧急急停，在短窗口内拒绝所有新发起的桌面键鼠操控。
func TriggerEmergencyStop() {
	abortUntilNano.Store(time.Now().Add(3 * time.Second).UnixNano())
}

// CheckNotAborted 检查当前是否正处于紧急急停窗口。
func CheckNotAborted() error {
	if until := abortUntilNano.Load(); until > 0 && time.Now().UnixNano() < until {
		return errors.New("已触发全局急停（⌘⇧Esc），桌面操控已立即中止")
	}
	return nil
}

// ClearEmergencyStop 清除急停锁定状态（供测试或新一轮任务启动使用）。
func ClearEmergencyStop() {
	abortUntilNano.Store(0)
}
