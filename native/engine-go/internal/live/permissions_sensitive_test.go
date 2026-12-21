package live

import (
	"path/filepath"
	"testing"
)

func TestIsSensitivePath(t *testing.T) {
	root := t.TempDir()
	cases := []struct {
		rel  string
		want bool
	}{
		{".env", true},
		{".env.local", true},
		{".env.example", false},
		{".env.sample", false},
		{".env.template", false},
		{"config/.env.production", true},
		{"src/main.go", false},
		{"tests/fixtures/data.json", false},
		{".ssh/config", true},
		{".ssh/id_ed25519", true},
		{".aws/credentials", true},
		{".kube/config", true},
		{".gnupg/pubring.kbx", true},
		{".config/gcloud/credentials.db", true},
		{".config/gh/hosts.yml", true},
		{".netrc", true},
		{".npmrc", true},
		{".git-credentials", true},
		{".zsh_history", true},
		{"certs/server.pem", true},
		{"certs/server.key", true},
		{"certs/client.p12", true},
		{"secrets/credentials.json", true},
		{"ssh-secrets.json", true},
		{"Library/Keychains/login.keychain-db", true},
		{"old.html", false},
	}
	for _, tc := range cases {
		path := filepath.Join(root, filepath.FromSlash(tc.rel))
		if got := isSensitivePath(path); got != tc.want {
			t.Errorf("isSensitivePath(%s) = %v, 期望 %v", tc.rel, got, tc.want)
		}
	}
}
