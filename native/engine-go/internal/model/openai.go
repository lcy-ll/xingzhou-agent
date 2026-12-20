// Package model 实现 OpenAI 兼容协议（Chat Completions 与 Responses API）的流式模型客户端。
package model

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// Function 表示一次工具调用中的函数名与 JSON 参数串。
type Function struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// Call 表示模型返回的单条工具调用请求。
type Call struct {
	ID       string   `json:"id"`
	Type     string   `json:"type"`
	Function Function `json:"function"`
}

// Message 表示发往或来自模型的一条对话消息，兼容多模态内容、思考链与工具往返。
type Message struct {
	Role             string `json:"role"`
	Content          any    `json:"content"`
	ReasoningContent string `json:"reasoning_content,omitempty"`
	Calls            []Call `json:"tool_calls,omitempty"`
	CallID           string `json:"tool_call_id,omitempty"`
}

// Part 表示多模态用户消息中的一个文本或图片片段。
type Part struct {
	Type     string    `json:"type"`
	Text     string    `json:"text,omitempty"`
	ImageURL *ImageURL `json:"image_url,omitempty"`
}

// ImageURL 封装多模态图片片段的 URL 或 data URI。
type ImageURL struct {
	URL string `json:"url"`
}

// Tool 表示注册给模型的函数工具声明。
type Tool struct {
	Type     string         `json:"type"`
	Function ToolDefinition `json:"function"`
}

// ToolDefinition 定义单个工具的名称、说明及 JSON Schema 参数规范。
type ToolDefinition struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

// Client 封装单个 OpenAI 兼容服务商的端点、凭据及自适应流式请求能力。
type Client struct {
	endpoint  string
	base      string
	key       string
	http      *http.Client
	omitUsage atomic.Bool
}

// DefaultBase 是默认的 OpenAI API 基础地址。
const DefaultBase = "https://api.openai.com/v1"

const streamIdleTimeout = time.Hour

const maxTransientRetries = 3

var retryBaseDelay = time.Second

var errStreamIdle = errors.New("连续 60 分钟未收到模型数据，连接已结束")

// NormalizeBase 规范化并校验模型服务基础地址，去掉尾部路径并限制非本机必须使用 HTTPS。
func NormalizeBase(base string) (string, error) {
	base = strings.TrimRight(strings.TrimSpace(base), "/")
	base = strings.TrimSuffix(base, "/chat/completions")
	base = strings.TrimSuffix(base, "/responses")
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		(parsed.Scheme != "https" && (parsed.Scheme != "http" || !loopback(parsed.Hostname()))) {
		return "", errors.New("模型地址必须使用 HTTPS，本机测试可使用 HTTP")
	}
	return parsed.String(), nil
}

// New 创建指向指定基础地址的模型客户端，并禁用自动重定向以防凭据泄露。
func New(base, key string) (*Client, error) {
	base, err := NormalizeBase(base)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	transport.TLSHandshakeTimeout = 10 * time.Second
	return &Client{endpoint: base + "/chat/completions", base: base, key: key, http: &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// ListModels 请求服务商 /models 接口并返回去重排序后的可用模型 ID 列表。
func (c *Client) ListModels(ctx context.Context) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+"/models", nil)
	if err != nil {
		return nil, errors.New("模型列表请求无法构建")
	}
	c.auth(req)
	req.Header.Set("Accept", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return nil, errors.New("无法连接提供商")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, errors.New("提供商模型列表请求失败（HTTP " + strconv.Itoa(res.StatusCode) + "）")
	}
	var body struct {
		Data *[]struct{ ID string } `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 2*1024*1024)).Decode(&body); err != nil || body.Data == nil {
		return nil, errors.New("提供商模型列表格式无效")
	}
	seen := make(map[string]bool)
	models := []string{}
	for _, item := range *body.Data {
		id := item.ID
		if id != "" && len(id) <= 200 && id == strings.TrimSpace(id) && !strings.ContainsAny(id, "\r\n\x00") && !seen[id] {
			seen[id] = true
			models = append(models, id)
		}
	}
	slices.Sort(models)
	return models, nil
}

func (c *Client) auth(req *http.Request) {
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
}

func loopback(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

type chunk struct {
	Error   json.RawMessage `json:"error"`
	Usage   *Usage          `json:"usage"`
	Choices []struct {
		Finish string `json:"finish_reason"`
		Delta  struct {
			Content          string `json:"content"`
			ReasoningContent string `json:"reasoning_content"`
			Reasoning        string `json:"reasoning"`
			Calls            []struct {
				Call
				Index int `json:"index"`
			} `json:"tool_calls"`
		} `json:"delta"`
	} `json:"choices"`
}

// StreamProgress 描述流式生成过程中的阶段切换与进度计数（思考、回复、生成工具参数）。
type StreamProgress struct {
	Phase         string
	ToolName      string
	Bytes         int
	ReasoningText string
}

// StreamOptions 指定单次流式请求的推理强度与输出 token 上限。
type StreamOptions struct {
	ReasoningEffort string
	MaxOutputTokens int
}

// CacheDetails 记录提供商返回的提示词缓存命中 token 明细。
type CacheDetails struct {
	Cached *int `json:"cached_tokens"`
}

// Usage 表示单次模型调用返回的输入、输出及缓存命中 token 用量。
type Usage struct {
	Details    *CacheDetails `json:"prompt_tokens_details,omitempty"`
	CacheHit   *int          `json:"prompt_cache_hit_tokens,omitempty"`
	Prompt     int           `json:"prompt_tokens"`
	Completion int           `json:"completion_tokens"`
	Total      int           `json:"total_tokens"`
}

// Stream 是 StreamWithProgress 的简化包装，适用于无需细分阶段进度回调的调用方。
func (c *Client) Stream(ctx context.Context, id, effort string, messages []Message, tools []Tool, emit func(string), usage func(Usage)) (string, []Call, error) {
	text, calls, _, err := c.StreamWithProgress(ctx, id, StreamOptions{ReasoningEffort: effort}, messages, tools, emit, usage, nil)
	return text, calls, err
}

// StreamWithProgress 通过 Chat Completions 流式接口发送对话，支持空闲超时、stream_options 自动降级与阶段进度回调。
func (c *Client) StreamWithProgress(ctx context.Context, id string, options StreamOptions, messages []Message, tools []Tool, emit func(string), usage func(Usage), progress func(StreamProgress)) (string, []Call, string, error) {
	body := map[string]any{"model": id, "messages": messages, "stream": true}
	if len(tools) > 0 {
		body["tools"] = tools
	}
	if options.ReasoningEffort != "" {
		body["reasoning_effort"] = options.ReasoningEffort
	}
	if options.MaxOutputTokens > 0 {
		field := "max_tokens"
		if c.base == DefaultBase {
			field = "max_completion_tokens"
		}
		body[field] = options.MaxOutputTokens
	}
	if !c.omitUsage.Load() {
		body["stream_options"] = map[string]bool{"include_usage": true}
	}

	// 流式请求只在长时间没有响应时超时。响应头、正文和心跳都会刷新等待时间。
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	idle := time.AfterFunc(streamIdleTimeout, func() { cancel(errStreamIdle) })
	defer idle.Stop()
	received := func() { idle.Reset(streamIdleTimeout) }
	send := func() (*http.Response, error) {
		response, err := c.sendWithRetry(ctx, c.endpoint, body, received)
		return response, err
	}

	response, err := send()
	if err != nil {
		return "", nil, "", err
	}
	reader := streamActivityReader{Reader: response.Body, received: received}
	var diagnostic []byte
	if !c.omitUsage.Load() && (response.StatusCode == 400 || response.StatusCode == 422) {
		diagnostic, _ = io.ReadAll(io.LimitReader(reader, 16*1024))
		if cause := context.Cause(ctx); cause != nil {
			response.Body.Close()
			return "", nil, "", cause
		}
		if strings.Contains(strings.ToLower(string(diagnostic)), "stream_options") {
			response.Body.Close()
			c.omitUsage.Store(true)
			delete(body, "stream_options")
			diagnostic = nil
			response, err = send()
			if err != nil {
				return "", nil, "", err
			}
			reader.Reader = response.Body
		}
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		if len(diagnostic) == 0 {
			diagnostic, _ = io.ReadAll(io.LimitReader(reader, 8*1024))
		}
		return "", nil, "", formatHTTPError(response.StatusCode, diagnostic)
	}
	text, calls, reasoning, err := readStream(reader, emit, usage, progress)
	if cause := context.Cause(ctx); cause != nil {
		return "", nil, "", cause
	}
	return text, calls, reasoning, err
}

// sendWithRetry 发起 JSON POST 请求并对 429/5xx 及瞬态网络错误执行指数退避重试。
func (c *Client) sendWithRetry(ctx context.Context, endpoint string, body map[string]any, received func()) (*http.Response, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	var lastResp *http.Response
	var lastErr error
	for attempt := 0; attempt <= maxTransientRetries; attempt++ {
		if attempt > 0 {
			delay := retryDelay(attempt, lastResp)
			if lastResp != nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(lastResp.Body, 4096))
				lastResp.Body.Close()
				lastResp = nil
			}
			if err := sleepWithContext(ctx, delay); err != nil {
				return nil, err
			}
			if received != nil {
				received()
			}
		}
		resp, err := c.sendBytes(ctx, endpoint, payload)
		if err != nil {
			if ctx.Err() != nil || context.Cause(ctx) != nil {
				return nil, err
			}
			lastErr = err
			if attempt < maxTransientRetries && isRetryableNetError(err) {
				continue
			}
			return nil, err
		}
		if received != nil {
			received()
		}
		if isRetryableStatus(resp.StatusCode) && attempt < maxTransientRetries {
			lastResp = resp
			continue
		}
		return resp, nil
	}
	if lastResp != nil {
		return lastResp, nil
	}
	return nil, lastErr
}

func (c *Client) sendBytes(ctx context.Context, endpoint string, payload []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	c.auth(req)
	response, err := c.http.Do(req)
	if err != nil {
		if cause := context.Cause(ctx); cause != nil {
			return nil, cause
		}
		var timeout net.Error
		if errors.As(err, &timeout) && timeout.Timeout() {
			return nil, errors.New("连接模型服务超时")
		}
		if retryableTransportCause(err) {
			return nil, &transientConnectError{err: err}
		}
		return nil, errors.New("无法连接模型服务")
	}
	return response, nil
}

// transientConnectError 保留可重试的底层连接错误，同时对外保持统一的用户可读提示。
type transientConnectError struct{ err error }

func (e *transientConnectError) Error() string { return "无法连接模型服务" }
func (e *transientConnectError) Unwrap() error { return e.err }

// retryableTransportCause 判断底层网络错误是否属于连接重置、管道断开等可重试瞬态故障。
func retryableTransportCause(err error) bool {
	for _, target := range []error{syscall.ECONNRESET, syscall.ECONNABORTED, syscall.EPIPE, io.ErrUnexpectedEOF, io.EOF} {
		if errors.Is(err, target) {
			return true
		}
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "connection reset") || strings.Contains(msg, "unexpected eof") || strings.Contains(msg, "broken pipe")
}

func isRetryableStatus(code int) bool {
	return code == http.StatusTooManyRequests ||
		code == http.StatusInternalServerError ||
		code == http.StatusBadGateway ||
		code == http.StatusServiceUnavailable ||
		code == http.StatusGatewayTimeout
}

func isRetryableNetError(err error) bool {
	if err == nil {
		return false
	}
	var transient *transientConnectError
	if errors.As(err, &transient) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "超时") || strings.Contains(msg, "timeout") || strings.Contains(msg, "reset")
}

func retryDelay(attempt int, resp *http.Response) time.Duration {
	if resp != nil {
		if raw := strings.TrimSpace(resp.Header.Get("Retry-After")); raw != "" {
			if sec, err := strconv.Atoi(raw); err == nil && sec > 0 {
				d := time.Duration(sec) * time.Second
				if d > 30*time.Second {
					d = 30 * time.Second
				}
				return d
			}
		}
	}
	shift := min(attempt-1, 4)
	return retryBaseDelay << shift
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		if cause := context.Cause(ctx); cause != nil {
			return cause
		}
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// ServiceError 标记服务商限流或 5xx 不可用错误，供上层判断是否切换到备用模型。
type ServiceError struct{ error }

// CanFallback 报告该错误是否属于可触发备用模型回退的服务商不可用错误。
func CanFallback(err error) bool {
	var unavailable *ServiceError
	return errors.As(err, &unavailable)
}

// formatHTTPError 将模型服务商的非 2xx HTTP 响应转为可读中文提示，并对 429/5xx 包装为 ServiceError。
func formatHTTPError(statusCode int, body []byte) error {
	detail := extractProviderError(body)
	var prefix string
	switch statusCode {
	case http.StatusUnauthorized, http.StatusForbidden:
		prefix = "API Key 无效或无访问权限（HTTP " + strconv.Itoa(statusCode) + "）"
	case http.StatusNotFound:
		prefix = "模型名称或接口地址不存在（HTTP 404）"
	case http.StatusTooManyRequests:
		prefix = "模型服务触发限流，重试后仍不可用（HTTP 429）"
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		prefix = "请求参数不被模型服务接受（HTTP " + strconv.Itoa(statusCode) + "）"
	default:
		if statusCode >= 500 {
			prefix = "模型服务暂时不可用（HTTP " + strconv.Itoa(statusCode) + "）"
		} else {
			prefix = "模型服务返回 HTTP " + strconv.Itoa(statusCode)
		}
	}
	if detail != "" {
		prefix += "：" + detail
	}
	if statusCode == 429 || statusCode >= 500 {
		return &ServiceError{errors.New(prefix)}
	}
	return errors.New(prefix)
}

func extractProviderError(body []byte) string {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return ""
	}
	var parsed struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
	}
	msg := ""
	if json.Unmarshal(body, &parsed) == nil {
		if parsed.Error.Message != "" {
			msg = parsed.Error.Message
		} else if parsed.Message != "" {
			msg = parsed.Message
		}
	}
	if msg == "" {
		msg = trimmed
	}
	msg = strings.Join(strings.Fields(msg), " ")
	runes := []rune(msg)
	if len(runes) > 220 {
		msg = string(runes[:220]) + "…"
	}
	return msg
}

type streamActivityReader struct {
	io.Reader
	received func()
}

func (r streamActivityReader) Read(buffer []byte) (int, error) {
	n, err := r.Reader.Read(buffer)
	if n > 0 {
		r.received()
	}
	return n, err
}

// readStream 逐行解析 Chat Completions SSE 事件流，聚合文本、思考链、用量与分段工具调用。
func readStream(reader io.Reader, emit func(string), usage func(Usage), progress func(StreamProgress)) (string, []Call, string, error) {
	if emit == nil {
		emit = func(string) {}
	}
	if usage == nil {
		usage = func(Usage) {}
	}
	if progress == nil {
		progress = func(StreamProgress) {}
	}
	scan := bufio.NewScanner(reader)
	scan.Buffer(make([]byte, 4096), 1024*1024)
	gate := textGate{}
	var text strings.Builder
	var calls []Call
	var raw strings.Builder
	var pending strings.Builder
	var lastFlush time.Time
	var lastProgress time.Time
	var lastPhase string
	var reasoningBuf strings.Builder
	var reasoningFull strings.Builder
	reasoningRunes := 0
	reasoningFlushed := false
	toolArgBytes := 0
	finished := false
	done := false
	var finishErr error
	flushReasoning := func() {
		if progress == nil || reasoningFlushed || reasoningBuf.Len() == 0 {
			return
		}
		reasoningFlushed = true
		progress(StreamProgress{
			Phase:         "thinking_done",
			Bytes:         reasoningRunes,
			ReasoningText: strings.TrimSpace(reasoningBuf.String()),
		})
	}
	notifyProgress := func(phase, toolName string, count int) {
		if progress == nil {
			return
		}
		now := time.Now()
		if phase != lastPhase || now.Sub(lastProgress) >= 850*time.Millisecond {
			lastPhase = phase
			lastProgress = now
			progress(StreamProgress{Phase: phase, ToolName: toolName, Bytes: count})
		}
	}
	flush := func() {
		if pending.Len() > 0 {
			emit(pending.String())
			pending.Reset()
			lastFlush = time.Now()
		}
	}
	defer flush()
	appendText := func(s string) {
		if s != "" {
			text.WriteString(s)
			pending.WriteString(s)
			if pending.Len() >= 1024 || time.Since(lastFlush) >= 60*time.Millisecond {
				flush()
			}
		}
	}
	event := func(data string) error {
		if data == "[DONE]" {
			finished = true
			done = true
			return nil
		}
		var item chunk
		if json.Unmarshal([]byte(data), &item) != nil || len(item.Error) > 0 && string(item.Error) != "null" {
			return errors.New("模型返回无法处理的流式事件")
		}
		if item.Usage != nil && item.Usage.Prompt >= 0 && item.Usage.Completion >= 0 && item.Usage.Total >= 0 &&
			item.Usage.Prompt <= 100_000_000 && item.Usage.Completion <= 100_000_000 && item.Usage.Total <= 200_000_000 {
			usage(*item.Usage)
		}
		if len(item.Choices) == 0 {
			return nil
		}
		choice := item.Choices[0]
		if choice.Finish != "" {
			finished = true
			switch choice.Finish {
			case "length":
				finishErr = errOutputLimit
			case "content_filter":
				finishErr = errContentFiltered
			}
		}
		reasoningDelta := choice.Delta.ReasoningContent
		if reasoningDelta == "" {
			reasoningDelta = choice.Delta.Reasoning
		}
		if reasoningDelta != "" {
			reasoningRunes += len([]rune(reasoningDelta))
			// 工具往返使用提供商返回的完整推理，界面摘录单独限制长度。
			reasoningFull.WriteString(reasoningDelta)
			if reasoningBuf.Len() < 8*1024 {
				remaining := 8*1024 - reasoningBuf.Len()
				if len(reasoningDelta) > remaining {
					reasoningBuf.WriteString(strings.ToValidUTF8(reasoningDelta[:remaining], ""))
				} else {
					reasoningBuf.WriteString(reasoningDelta)
				}
			}
			notifyProgress("thinking", "", reasoningRunes)
		}
		if text.Len()+len(choice.Delta.Content) > 256*1024 {
			return errors.New("模型文本输出超过单轮上限")
		}
		if choice.Delta.Content != "" {
			flushReasoning()
			notifyProgress("responding", "", text.Len()+len(choice.Delta.Content))
		}
		appendText(gate.push(choice.Delta.Content))
		for _, fragment := range choice.Delta.Calls {
			flushReasoning()
			if fragment.Index < 0 || fragment.Index >= 16 {
				return errors.New("模型工具调用超出单轮上限")
			}
			for len(calls) <= fragment.Index {
				calls = append(calls, Call{Type: "function"})
			}
			call := &calls[fragment.Index]
			call.ID += fragment.ID
			call.Function.Name += fragment.Function.Name
			call.Function.Arguments += fragment.Function.Arguments
			toolArgBytes += len(fragment.Function.Arguments)
			notifyProgress("generating_tool", call.Function.Name, toolArgBytes)
			if len(call.Function.Arguments) > 512*1024 || len(call.ID) > 512 || len(call.Function.Name) > 128 {
				return errors.New("模型工具参数超过上限")
			}
		}
		return nil
	}
	for scan.Scan() {
		line := scan.Text()
		if line == "" && raw.Len() > 0 {
			if err := event(raw.String()); err != nil {
				return "", nil, "", err
			}
			raw.Reset()
			if done {
				break
			}
		}
		if data, ok := strings.CutPrefix(line, "data:"); ok {
			if raw.Len() > 0 {
				raw.WriteByte('\n')
			}
			raw.WriteString(strings.TrimPrefix(data, " "))
			if raw.Len() > 1024*1024 {
				return "", nil, "", errors.New("模型事件超过上限")
			}
		}
	}
	if raw.Len() > 0 {
		if err := event(raw.String()); err != nil {
			return "", nil, "", err
		}
	}
	if scan.Err() != nil || !finished {
		return "", nil, "", errors.New("模型回复中途断开")
	}
	if !gatedTail(gate.tail) {
		appendText(gate.tail)
	}
	flushReasoning()
	if finishErr != nil {
		return text.String(), nil, "", finishErr
	}
	for _, call := range calls {
		if call.ID == "" || call.Function.Name == "" {
			return "", nil, "", errors.New("模型返回不完整的工具调用")
		}
	}
	return text.String(), calls, reasoningFull.String(), nil
}

var (
	errOutputLimit     = errors.New("模型达到单次输出上限。可在模型设置中调高输出上限，或把任务拆成较小的步骤后重试。")
	errContentFiltered = errors.New("模型提供商中止了这次输出（内容过滤）。")
)

// textGate 过滤流式文本中可能跨分片出现的 <ds_safety> 尾部标记，命中后截断后续输出。
type textGate struct {
	tail    string
	stopped bool
}

func gatedTail(tail string) bool { return strings.HasPrefix(strings.ToLower(tail), "<ds_") }

func (g *textGate) push(delta string) string {
	if g.stopped {
		return ""
	}
	text := g.tail + delta
	g.tail = ""
	marker := "<ds_safety>"
	if location := strings.Index(strings.ToLower(text), marker); location >= 0 {
		g.stopped = true
		return text[:location]
	}
	for size := min(len(marker)-1, len(text)); size > 0; size-- {
		if strings.EqualFold(text[len(text)-size:], marker[:size]) {
			g.tail = text[len(text)-size:]
			return text[:len(text)-size]
		}
	}
	return text
}
