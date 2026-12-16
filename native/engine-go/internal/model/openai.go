package model

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Function struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type Call struct {
	ID       string   `json:"id"`
	Type     string   `json:"type"`
	Function Function `json:"function"`
}

type Message struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
	Calls   []Call `json:"tool_calls,omitempty"`
	CallID  string `json:"tool_call_id,omitempty"`
}

type Part struct {
	Type     string    `json:"type"`
	Text     string    `json:"text,omitempty"`
	ImageURL *ImageURL `json:"image_url,omitempty"`
}

type ImageURL struct {
	URL string `json:"url"`
}

type Tool struct {
	Type     string         `json:"type"`
	Function ToolDefinition `json:"function"`
}

type ToolDefinition struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

type Client struct {
	endpoint string
	key      string
	http     *http.Client
}

func New(base, key string) (*Client, error) {
	base = strings.TrimRight(base, "/")
	if !strings.HasSuffix(base, "/chat/completions") {
		base += "/chat/completions"
	}
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		(parsed.Scheme != "https" && (parsed.Scheme != "http" || !loopback(parsed.Hostname()))) {
		return nil, errors.New("模型地址必须使用 HTTPS，本机测试可使用 HTTP")
	}
	return &Client{endpoint: base, key: key, http: &http.Client{
		Timeout:       120 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func loopback(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

type chunk struct {
	Error   json.RawMessage `json:"error"`
	Choices []struct {
		Finish string `json:"finish_reason"`
		Delta  struct {
			Content string `json:"content"`
			Calls   []struct {
				Call
				Index int `json:"index"`
			} `json:"tool_calls"`
		} `json:"delta"`
	} `json:"choices"`
}

func (c *Client) Stream(ctx context.Context, id string, messages []Message, tools []Tool, emit func(string)) (string, []Call, error) {
	payload, err := json.Marshal(struct {
		Model    string    `json:"model"`
		Messages []Message `json:"messages"`
		Tools    []Tool    `json:"tools,omitempty"`
		Stream   bool      `json:"stream"`
	}{Model: id, Messages: messages, Tools: tools, Stream: true})
	if err != nil {
		return "", nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(payload))
	if err != nil {
		return "", nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	response, err := c.http.Do(req)
	if err != nil {
		return "", nil, errors.New("无法连接模型服务")
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return "", nil, errors.New("模型服务返回 HTTP " + http.StatusText(response.StatusCode))
	}
	return readStream(response.Body, emit)
}

func readStream(reader io.Reader, emit func(string)) (string, []Call, error) {
	scan := bufio.NewScanner(reader)
	scan.Buffer(make([]byte, 4096), 1024*1024)
	gate := textGate{}
	var text strings.Builder
	var calls []Call
	var raw strings.Builder
	var pending strings.Builder
	var lastFlush time.Time
	finished := false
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
			if pending.Len() >= 1024 || time.Since(lastFlush) >= 35*time.Millisecond {
				flush()
			}
		}
	}
	event := func(data string) error {
		if data == "[DONE]" {
			finished = true
			return nil
		}
		var item chunk
		if json.Unmarshal([]byte(data), &item) != nil || len(item.Error) > 0 && string(item.Error) != "null" {
			return errors.New("模型返回无法处理的流式事件")
		}
		if len(item.Choices) == 0 {
			return nil
		}
		choice := item.Choices[0]
		if choice.Finish != "" {
			finished = true
		}
		if text.Len()+len(choice.Delta.Content) > 256*1024 {
			return errors.New("模型文本输出超过单轮上限")
		}
		appendText(gate.push(choice.Delta.Content))
		for _, fragment := range choice.Delta.Calls {
			if fragment.Index < 0 || fragment.Index >= 8 {
				return errors.New("模型工具调用超出单轮上限")
			}
			for len(calls) <= fragment.Index {
				calls = append(calls, Call{Type: "function"})
			}
			call := &calls[fragment.Index]
			call.ID += fragment.ID
			call.Function.Name += fragment.Function.Name
			call.Function.Arguments += fragment.Function.Arguments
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
				return "", nil, err
			}
			raw.Reset()
			if finished {
				break
			}
		}
		if data, ok := strings.CutPrefix(line, "data:"); ok {
			if raw.Len() > 0 {
				raw.WriteByte('\n')
			}
			raw.WriteString(strings.TrimPrefix(data, " "))
			if raw.Len() > 1024*1024 {
				return "", nil, errors.New("模型事件超过上限")
			}
		}
	}
	if raw.Len() > 0 {
		if err := event(raw.String()); err != nil {
			return "", nil, err
		}
	}
	if scan.Err() != nil || !finished {
		return "", nil, errors.New("模型回复中途断开")
	}
	if !gatedTail(gate.tail) {
		appendText(gate.tail)
	}
	for _, call := range calls {
		if call.ID == "" || call.Function.Name == "" {
			return "", nil, errors.New("模型返回不完整的工具调用")
		}
	}
	return text.String(), calls, nil
}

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
