// SSH 服务器主机名与用户名合法性校验：阻止前导连字符或空白字符导致命令行参数注入。
package ssh

import (
	"errors"
	"strings"
)

// ErrInvalidTarget 表示 SSH 主机名或用户名字符不合法。
var ErrInvalidTarget = errors.New("SSH 主机名或用户名字符不合法")

func validHostChars(host string) bool {
	if host == "" || len(host) > 253 || strings.HasPrefix(host, "-") {
		return false
	}
	for _, r := range host {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '.', r == '-', r == '_', r == ':', r == '[', r == ']', r == '%':
		default:
			return false
		}
	}
	return true
}

func validUserChars(user string) bool {
	if user == "" || len(user) > 64 || strings.HasPrefix(user, "-") {
		return false
	}
	for _, r := range user {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '.', r == '-', r == '_':
		default:
			return false
		}
	}
	return true
}

// ValidateHost 校验主机地址（允许域名、IPv4、IPv6 字面量与配置别名，禁止前导 - 与空白/控制字符）。
func ValidateHost(host string) error {
	if !validHostChars(strings.TrimSpace(host)) {
		return ErrInvalidTarget
	}
	return nil
}

// ValidateUser 校验登录用户名；空用户名表示沿用本机默认用户。
func ValidateUser(user string) error {
	u := strings.TrimSpace(user)
	if u == "" {
		return nil
	}
	if !validUserChars(u) {
		return ErrInvalidTarget
	}
	return nil
}
