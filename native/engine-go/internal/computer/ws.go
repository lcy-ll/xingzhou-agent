// 极简零依赖 RFC 6455 客户端 WebSocket 实现，专用于连接本机 Chrome DevTools Protocol（CDP）。
package computer

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// wsConn 封装一条本地 CDP WebSocket 连接，支持长帧、分片重组与并发安全写入。
type wsConn struct {
	conn   net.Conn
	br     *bufio.Reader
	writeM sync.Mutex
}

// dialWebSocket 建立本地 ws:// 连接并完成 HTTP 101 升级握手。
func dialWebSocket(ctx context.Context, rawURL string) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "ws" {
		return nil, fmt.Errorf("仅支持本机 ws:// CDP 连接，收到 %q", u.Scheme)
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		host += ":80"
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", host)
	if err != nil {
		return nil, err
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}

	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		conn.Close()
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(nonce[:])
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}
	req := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		path, u.Host, key)
	if _, err := io.WriteString(conn, req); err != nil {
		conn.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(conn, 64*1024)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil {
		conn.Close()
		return nil, err
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		conn.Close()
		return nil, fmt.Errorf("WebSocket 握手失败: HTTP %d", resp.StatusCode)
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	want := base64.StdEncoding.EncodeToString(sum[:])
	if strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")) != want {
		conn.Close()
		return nil, errors.New("WebSocket Accept 校验失败")
	}
	_ = conn.SetDeadline(time.Time{})
	return &wsConn{conn: conn, br: br}, nil
}

// Close 关闭底层 TCP 连接。
func (w *wsConn) Close() error {
	return w.conn.Close()
}

// WriteText 发送一帧带随机掩码的文本消息。
func (w *wsConn) WriteText(ctx context.Context, payload []byte) error {
	return w.writeFrame(ctx, 0x1, payload)
}

// writeFrame 按 RFC 6455 编码客户端掩码帧（支持 16 位与 64 位长度）。
func (w *wsConn) writeFrame(ctx context.Context, opcode byte, payload []byte) error {
	w.writeM.Lock()
	defer w.writeM.Unlock()
	if dl, ok := ctx.Deadline(); ok {
		_ = w.conn.SetWriteDeadline(dl)
		defer w.conn.SetWriteDeadline(time.Time{})
	}
	var header [14]byte
	header[0] = 0x80 | (opcode & 0x0f)
	n := len(payload)
	idx := 2
	switch {
	case n < 126:
		header[1] = 0x80 | byte(n)
	case n <= 65535:
		header[1] = 0x80 | 126
		binary.BigEndian.PutUint16(header[2:4], uint16(n))
		idx = 4
	default:
		header[1] = 0x80 | 127
		binary.BigEndian.PutUint64(header[2:10], uint64(n))
		idx = 10
	}
	var mask [4]byte
	if _, err := rand.Read(mask[:]); err != nil {
		return err
	}
	copy(header[idx:idx+4], mask[:])
	idx += 4

	masked := make([]byte, n)
	for i := 0; i < n; i++ {
		masked[i] = payload[i] ^ mask[i%4]
	}
	if _, err := w.conn.Write(header[:idx]); err != nil {
		return err
	}
	if n > 0 {
		if _, err := w.conn.Write(masked); err != nil {
			return err
		}
	}
	return nil
}

// ReadText 读取下一条完整的文本消息（自动响应 Ping、重组分片，单条上限 32 MiB）。
func (w *wsConn) ReadText(ctx context.Context) ([]byte, error) {
	if dl, ok := ctx.Deadline(); ok {
		_ = w.conn.SetReadDeadline(dl)
		defer w.conn.SetReadDeadline(time.Time{})
	}
	const maxMessageBytes = 32 * 1024 * 1024
	var message []byte
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(w.br, hdr[:]); err != nil {
			return nil, err
		}
		fin := hdr[0]&0x80 != 0
		opcode := hdr[0] & 0x0f
		masked := hdr[1]&0x80 != 0
		length := uint64(hdr[1] & 0x7f)
		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > maxMessageBytes || uint64(len(message))+length > maxMessageBytes {
			return nil, errors.New("WebSocket 消息超过体积上限")
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(w.br, mask[:]); err != nil {
				return nil, err
			}
		}
		frame := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(w.br, frame); err != nil {
				return nil, err
			}
		}
		if masked {
			for i := range frame {
				frame[i] ^= mask[i%4]
			}
		}
		switch opcode {
		case 0x8: // Close
			return nil, io.EOF
		case 0x9: // Ping -> Pong
			_ = w.writeFrame(ctx, 0xA, frame)
			continue
		case 0xA: // Pong
			continue
		case 0x0, 0x1, 0x2:
			message = append(message, frame...)
			if fin {
				return message, nil
			}
		}
	}
}
