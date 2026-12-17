// Package search 提供基于 Bing RSS 与 Brave API 的网页搜索客户端。
package search

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
)

// Result 表示单条清洗后的网页搜索结果。
type Result struct {
	Title       string `json:"title"`
	URL         string `json:"url"`
	Description string `json:"description"`
}

// Client 封装联网搜索服务的端点、鉴权凭据与禁止自动重定向的 HTTP 客户端。
type Client struct {
	endpoint *url.URL
	key      string
	provider string
	http     *http.Client
}

// New 校验搜索服务商、HTTPS 端点（本机允许 HTTP）与凭据，创建安全搜索客户端。
func New(provider, endpoint, key string) (*Client, error) {
	if provider != "bing" && provider != "brave" {
		return nil, errors.New("搜索服务应为 bing 或 brave")
	}
	if provider == "brave" && key == "" {
		return nil, errors.New("Brave 搜索需要 API Key")
	}
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" || u.User != nil || u.Fragment != "" ||
		(u.Scheme != "https" && (u.Scheme != "http" || u.Hostname() != "localhost" && u.Hostname() != "127.0.0.1" && u.Hostname() != "::1")) {
		return nil, errors.New("搜索地址必须使用 HTTPS，本机测试可使用 HTTP")
	}
	return &Client{endpoint: u, key: key, provider: provider, http: &http.Client{
		Timeout:       15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Search 执行网页搜索并对结果做协议校验、去重与上限截断（最多 5 条）。
func (c *Client) Search(ctx context.Context, query string) ([]Result, error) {
	query = strings.TrimSpace(query)
	if query == "" || len(query) > 400 {
		return nil, errors.New("搜索词为空或太长")
	}
	u := *c.endpoint
	params := u.Query()
	params.Set("q", query)
	chinese := strings.ContainsFunc(query, func(r rune) bool { return unicode.Is(unicode.Han, r) })
	if c.provider == "bing" {
		params.Set("format", "rss")
		if chinese {
			params.Set("setlang", "zh-CN")
			params.Set("mkt", "zh-CN")
		}
	} else {
		params.Set("count", "5")
	}
	u.RawQuery = params.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	if c.provider == "bing" {
		req.Header.Set("Accept", "application/rss+xml, text/xml")
		if chinese {
			req.Header.Set("Accept-Language", "zh-CN")
		}
	} else {
		req.Header.Set("Accept", "application/json")
		req.Header.Set("X-Subscription-Token", c.key)
	}
	response, err := c.http.Do(req)
	if err != nil {
		return nil, errors.New("搜索服务不可达或已超时")
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, errors.New("搜索服务返回错误状态")
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 512*1024+1))
	if err != nil || len(data) > 512*1024 {
		return nil, errors.New("无法读取搜索结果或结果超过上限")
	}
	var results []Result
	if c.provider == "bing" {
		results, err = decodeRSS(data)
	} else {
		results, err = decodeBrave(data)
	}
	if err != nil {
		return nil, errors.New("搜索结果格式无效")
	}
	items := make([]Result, 0, 5)
	seen := make(map[string]bool)
	for _, item := range results {
		link, err := url.Parse(item.URL)
		if err != nil || link.Host == "" || link.User != nil || (link.Scheme != "https" && link.Scheme != "http") {
			continue
		}
		item.Title = strings.Join(strings.Fields(item.Title), " ")
		if item.Title == "" || len(item.Title) > 512 || len(item.URL) > 4096 || len(item.Description) > 8192 || seen[item.URL] {
			continue
		}
		seen[item.URL] = true
		items = append(items, item)
		if len(items) == 5 {
			break
		}
	}
	return items, nil
}

// decodeBrave 解析 Brave Search JSON 响应中的网页结果列表。
func decodeBrave(data []byte) ([]Result, error) {
	var result struct {
		Web struct {
			Results []Result `json:"results"`
		} `json:"web"`
	}
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, err
	}
	return result.Web.Results, nil
}

// decodeRSS 解析 Bing 搜索返回的 RSS XML 条目列表。
func decodeRSS(data []byte) ([]Result, error) {
	var result struct {
		XMLName xml.Name `xml:"rss"`
		Items   []struct {
			Title       string `xml:"title"`
			Link        string `xml:"link"`
			Description string `xml:"description"`
		} `xml:"channel>item"`
	}
	if err := xml.Unmarshal(data, &result); err != nil {
		return nil, err
	}
	if result.XMLName.Local != "rss" {
		return nil, errors.New("返回内容不是 RSS")
	}
	items := make([]Result, 0, len(result.Items))
	for _, item := range result.Items {
		items = append(items, Result{Title: item.Title, URL: strings.TrimSpace(item.Link), Description: item.Description})
	}
	return items, nil
}
