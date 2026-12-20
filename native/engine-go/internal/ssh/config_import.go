// SSH 配置文件解析与批量导入：解析 ~/.ssh/config，自动跳过通配符项并关联本地私钥凭据。
package ssh

import (
	"bufio"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ParsedConfigHost 表示从 ~/.ssh/config 中解析出的单台主机条目。
type ParsedConfigHost struct {
	Alias        string
	HostName     string
	User         string
	Port         int
	IdentityFile string
}

// ImportConfigResult 描述从 ~/.ssh/config 导入服务器的结果。
type ImportConfigResult struct {
	Imported []Server `json:"imported"`
	Skipped  int      `json:"skipped"`
	Path     string   `json:"path"`
}

func hasWildcard(alias string) bool {
	return strings.ContainsAny(alias, "*?!")
}

// ParseSSHConfig 解析 OpenSSH config 文本，返回具体主机列表（自动跳过包含通配符的 Host 块）。
func ParseSSHConfig(r io.Reader) ([]ParsedConfigHost, int, error) {
	scanner := bufio.NewScanner(r)
	var out []ParsedConfigHost
	var currentIdx []int
	skipped := 0

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// 去掉行内注释
		if idx := strings.Index(line, "#"); idx >= 0 {
			line = strings.TrimSpace(line[:idx])
			if line == "" {
				continue
			}
		}
		// 支持 "Key Value" 或 "Key=Value"
		var key, val string
		if eqIdx := strings.Index(line, "="); eqIdx >= 0 && !strings.ContainsAny(line[:eqIdx], " \t") {
			key = strings.TrimSpace(line[:eqIdx])
			val = strings.TrimSpace(line[eqIdx+1:])
		} else {
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			key = fields[0]
			val = strings.TrimSpace(line[len(fields[0]):])
		}
		val = strings.Trim(val, `"'`)

		switch strings.ToLower(key) {
		case "host":
			currentIdx = nil
			for _, alias := range strings.Fields(val) {
				if hasWildcard(alias) {
					skipped++
					continue
				}
				out = append(out, ParsedConfigHost{Alias: alias, Port: 22})
				currentIdx = append(currentIdx, len(out)-1)
			}
		case "match":
			currentIdx = nil
		case "hostname":
			for _, idx := range currentIdx {
				if out[idx].HostName == "" {
					out[idx].HostName = val
				}
			}
		case "user":
			for _, idx := range currentIdx {
				if out[idx].User == "" {
					out[idx].User = val
				}
			}
		case "port":
			if p, err := strconv.Atoi(val); err == nil && p > 0 && p <= 65535 {
				for _, idx := range currentIdx {
					out[idx].Port = p
				}
			}
		case "identityfile":
			for _, idx := range currentIdx {
				if out[idx].IdentityFile == "" {
					out[idx].IdentityFile = expandHomePath(val)
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, skipped, err
	}
	// 兜底：若 Host 块未显式写 HostName，则使用 Alias 作为 HostName
	filtered := make([]ParsedConfigHost, 0, len(out))
	for _, h := range out {
		if h.HostName == "" {
			h.HostName = h.Alias
		}
		if h.HostName != "" {
			filtered = append(filtered, h)
		}
	}
	return filtered, skipped, nil
}

// ImportFromConfig 读取指定 SSH config（默认 ~/.ssh/config）并幂等导入服务器列表。
func (s *Store) ImportFromConfig(configPath string) (ImportConfigResult, error) {
	if strings.TrimSpace(configPath) == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return ImportConfigResult{}, err
		}
		configPath = filepath.Join(home, ".ssh", "config")
	} else {
		configPath = expandHomePath(configPath)
	}
	f, err := os.Open(configPath)
	if err != nil {
		return ImportConfigResult{Imported: []Server{}, Path: configPath}, err
	}
	defer f.Close()

	parsed, skipped, err := ParseSSHConfig(f)
	if err != nil {
		return ImportConfigResult{Imported: []Server{}, Path: configPath}, err
	}

	existingServers, _ := s.ListServers()
	byNameHost := make(map[string]Server, len(existingServers))
	for _, sv := range existingServers {
		byNameHost[strings.ToLower(sv.Name+"|"+sv.Host)] = sv
	}

	existingCreds, _ := s.ListCredentials()
	credByPath := make(map[string]string, len(existingCreds))
	for _, c := range existingCreds {
		if c.Kind == "key_file" && c.StorageRef != "" {
			credByPath[c.StorageRef] = c.ID
		}
	}

	imported := make([]Server, 0, len(parsed))
	for _, h := range parsed {
		credID := ""
		if h.IdentityFile != "" {
			if abs, aErr := filepath.Abs(h.IdentityFile); aErr == nil {
				if id, ok := credByPath[abs]; ok {
					credID = id
				} else if created, cErr := s.CreateCredential(CreateCredentialInput{
					Label:   filepath.Base(abs) + " (" + h.Alias + ")",
					Kind:    "key_file",
					KeyPath: abs,
				}); cErr == nil {
					credByPath[abs] = created.ID
					credID = created.ID
				}
			}
		}

		if ValidateHost(h.HostName) != nil || ValidateUser(h.User) != nil {
			continue
		}
		sv := Server{
			Name:         h.Alias,
			Host:         h.HostName,
			Port:         h.Port,
			User:         h.User,
			CredentialID: credID,
			Notes:        "从 ~/.ssh/config 导入",
		}
		if prev, ok := byNameHost[strings.ToLower(h.Alias+"|"+h.HostName)]; ok {
			sv.ID = prev.ID
			sv.Production = prev.Production
			sv.Notes = prev.Notes
			if sv.CredentialID == "" {
				sv.CredentialID = prev.CredentialID
			}
		}
		saved, uErr := s.UpsertServer(sv)
		if uErr != nil {
			skipped++
			continue
		}
		byNameHost[strings.ToLower(saved.Name+"|"+saved.Host)] = saved
		imported = append(imported, saved)
	}
	return ImportConfigResult{
		Imported: imported,
		Skipped:  skipped,
		Path:     configPath,
	}, nil
}
