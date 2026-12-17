// 安装包无窗口冒烟校验：验证内嵌前端资源、包内引擎握手、密钥落盘及空档案重启恢复。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"xingzhou-agent/native/desktop-wails/internal/bridge"
)

// verifyPackagedApp 执行打包后应用的端到端无窗口校验，确保空资料目录下引擎可正常启动。
func verifyPackagedApp(app *App, assets fs.FS) error {
	if app.mode != "core" || app.dataDir == "" || app.engineBin != "" {
		return errors.New("安装包验证需要 core 模式和显式空资料目录，并使用包内引擎")
	}
	entries, err := os.ReadDir(app.dataDir)
	if err != nil || len(entries) != 0 {
		return errors.New("安装包验证的资料目录必须已存在且为空")
	}
	if err := checkEmbeddedAssets(assets); err != nil {
		return err
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	app.engineBin = filepath.Join(filepath.Dir(executable), "xingzhou-engine")

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	defer app.shutdown(ctx)
	// 安装包验证使用独立档案和测试密钥。
	cleanEnv := map[string]string{
		"XINGZHOU_MODEL_NAME":      "",
		"XINGZHOU_MODEL_API_KEY":   "",
		"XINGZHOU_SEARCH_API_KEY":  "",
		"XINGZHOU_SEARCH_PROVIDER": "off",
	}
	if err := app.startEngine(ctx, cleanEnv, bridge.Callbacks{}); err != nil {
		return err
	}
	return checkFreshProfile(app)
}

// checkEmbeddedAssets 检查内嵌的 index.html 及其引用的 JS/CSS 静态资源是否完整非空。
func checkEmbeddedAssets(assets fs.FS) error {
	index, err := fs.ReadFile(assets, "frontend/dist/index.html")
	if err != nil {
		return fmt.Errorf("读取内嵌前端入口: %w", err)
	}
	for _, suffix := range []string{".js", ".css"} {
		paths, err := fs.Glob(assets, "frontend/dist/assets/*"+suffix)
		if err != nil {
			return err
		}
		found := false
		for _, path := range paths {
			if !strings.Contains(string(index), strings.TrimPrefix(path, "frontend/dist/")) {
				continue
			}
			info, err := fs.Stat(assets, path)
			if err == nil && info.Size() > 0 {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("前端入口缺少有效的内嵌 %s 资源", suffix)
		}
	}
	return nil
}

// smokeChat 是冒烟校验中用于反序列化聊天记录的精简结构体。
type smokeChat struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	ProjectID string `json:"projectId"`
}

// checkFreshProfile 在空档案下依次验证握手、密钥保存脱敏、项目/聊天/编辑器读写与重启恢复。
func checkFreshProfile(app *App) error {
	var hello struct {
		ProtocolVersion int             `json:"protocolVersion"`
		Mode            string          `json:"mode"`
		Capabilities    map[string]bool `json:"capabilities"`
	}
	if err := decodeSmokeResponse("hello", app.EngineHello(), &hello); err != nil {
		return err
	}
	if hello.ProtocolVersion != bridge.ProtocolVersion || hello.Mode != "core" || !hello.Capabilities["persistence"] {
		return errors.New("包内引擎未进入可持久化的本地模式")
	}
	if !hello.Capabilities["fileEditor"] {
		return errors.New("包内引擎未启用工作区文件编辑")
	}

	var config struct {
		CredentialStorage string `json:"credentialStorage"`
		EnvironmentModel  bool   `json:"environmentModel"`
		Providers         []struct {
			ID        string `json:"id"`
			HasAPIKey bool   `json:"hasApiKey"`
		} `json:"providers"`
	}
	if err := decodeSmokeResponse("config.get", app.EngineCall("config.get", ""), &config); err != nil {
		return err
	}
	if config.CredentialStorage != "file" {
		return errors.New("包内引擎未使用本地密钥文件")
	}
	if config.EnvironmentModel || len(config.Providers) != 0 {
		return errors.New("安装包验证应从空模型设置启动")
	}
	const providerID, fakeKey = "bundle-check", "fixture-bundle-api-key"
	provider, err := json.Marshal(map[string]any{
		"id": providerID, "name": "安装包验证", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": fakeKey,
		"models": []map[string]string{{"id": "fixture-model"}},
	})
	if err != nil {
		return err
	}
	savedProvider := app.EngineCall("provider.save", string(provider))
	if err := decodeSmokeResponse("provider.save", savedProvider, &config); err != nil {
		return err
	}
	if len(config.Providers) != 1 || !config.Providers[0].HasAPIKey || strings.Contains(savedProvider.Result, fakeKey) {
		return errors.New("保存设置后密钥状态或脱敏结果错误")
	}
	info, err := os.Stat(filepath.Join(app.dataDir, "models.json"))
	if err != nil || info.Mode().Perm() != 0600 {
		return errors.New("本地密钥文件应只允许当前用户读写")
	}

	var empty struct{ Items []smokeChat }
	if err := decodeSmokeResponse("chat.list", app.EngineCall("chat.list", ""), &empty); err != nil {
		return err
	}
	if len(empty.Items) != 0 {
		return errors.New("空档案已经包含聊天")
	}

	projectDir, err := os.MkdirTemp(app.dataDir, "project-")
	if err != nil {
		return err
	}
	var project struct{ ID string }
	if err := smokeCall(app, "project.add", map[string]string{"path": projectDir}, &project); err != nil {
		return err
	}
	var chat smokeChat
	if err := smokeCall(app, "chat.create", map[string]string{"projectId": project.ID}, &chat); err != nil {
		return err
	}
	if chat.ID == "" || project.ID == "" || chat.ProjectID != project.ID {
		return errors.New("新聊天没有绑定测试项目")
	}
	const filename = "bundle-edit.txt"
	if err := os.WriteFile(filepath.Join(projectDir, filename), []byte("测试文件\n"), 0600); err != nil {
		return err
	}
	var doc struct {
		Text     string `json:"text"`
		Revision string `json:"revision"`
	}
	if err := smokeCall(app, "editor.open", map[string]string{"chatId": chat.ID, "path": filename}, &doc); err != nil {
		return err
	}
	if doc.Text != "测试文件\n" || doc.Revision == "" {
		return errors.New("包内编辑器未读取测试文件内容与版本")
	}

	const title = "安装包验证"
	if err := smokeCall(app, "chat.rename", map[string]string{"chatId": chat.ID, "title": title}, &smokeChat{}); err != nil {
		return err
	}
	prefs := app.LoadUiPrefs()
	prefs.SendKey = "mod-enter"
	if err := app.SaveUiPrefs(prefs); err != nil {
		return err
	}
	if err := decodeSmokeResponse("再次握手", app.RestartEngine(), &hello); err != nil {
		return err
	}
	config.Providers = nil
	if err := decodeSmokeResponse("重启后读取 config.get", app.EngineCall("config.get", ""), &config); err != nil {
		return err
	}
	if len(config.Providers) != 1 || config.Providers[0].ID != providerID || !config.Providers[0].HasAPIKey {
		return errors.New("重启后未恢复已保存的本地密钥")
	}
	var restored smokeChat
	if err := smokeCall(app, "chat.get", map[string]string{"chatId": chat.ID}, &restored); err != nil {
		return err
	}
	if restored.ID != chat.ID || restored.Title != title || restored.ProjectID != project.ID || app.LoadUiPrefs() != prefs {
		return errors.New("重启后聊天、项目或外观偏好与保存值不一致")
	}
	fmt.Println("内嵌前端资源、包内引擎握手、本地密钥及空档案重启恢复通过。")
	return nil
}

// smokeCall 封装冒烟校验中的引擎方法调用，负责序列化参数并解码响应。
func smokeCall(app *App, method string, params map[string]string, target any) error {
	raw, err := json.Marshal(params)
	if err != nil {
		return err
	}
	return decodeSmokeResponse(method, app.EngineCall(method, string(raw)), target)
}

// decodeSmokeResponse 检查引擎响应错误并将结果 JSON 解码到目标结构。
func decodeSmokeResponse(method string, response CallResponse, target any) error {
	if response.Error != nil {
		return fmt.Errorf("%s: %w", method, response.Error)
	}
	if err := json.Unmarshal([]byte(response.Result), target); err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	return nil
}
