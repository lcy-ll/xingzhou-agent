// 终端 Zsh Shell 集成脚本：通过包装 ZDOTDIR 注入 OSC 钩子、Tab 补全与行内灰字建议。
package terminal

import (
	_ "embed"
	"os"
	"path/filepath"
)

//go:embed assets/zsh-autosuggestions.zsh
var zshAutosuggestionsScript string

//go:embed assets/xz-autosuggest.zsh
var xzAutosuggestScript string

// zsh 集成脚本：在不覆盖用户配置的前提下，通过 ZDOTDIR 包装注入 OSC 133/633/7 标记，
// 让前端可以获知命令开始/结束、退出码与当前工作目录，用于历史记忆、自动补全和标签标题。
const zshEnvFile = `# Xingzhou terminal shell integration (auto-generated)
if [[ -n "$XZ_ORIG_ZDOTDIR" ]]; then
  [[ -f "$XZ_ORIG_ZDOTDIR/.zshenv" ]] && source "$XZ_ORIG_ZDOTDIR/.zshenv"
else
  [[ -f "$HOME/.zshenv" ]] && source "$HOME/.zshenv"
fi
if [[ -n "$XZ_WRAPPER_ZDOTDIR" ]]; then
  ZDOTDIR="$XZ_WRAPPER_ZDOTDIR"
fi
`

const zshProfileFile = `# Xingzhou terminal shell integration (auto-generated)
if [[ -n "$XZ_ORIG_ZDOTDIR" ]]; then
  [[ -f "$XZ_ORIG_ZDOTDIR/.zprofile" ]] && source "$XZ_ORIG_ZDOTDIR/.zprofile"
else
  [[ -f "$HOME/.zprofile" ]] && source "$HOME/.zprofile"
fi
`

const zshRcFile = `# Xingzhou terminal shell integration (auto-generated)
if [[ -n "$XZ_ORIG_ZDOTDIR" ]]; then
  [[ -f "$XZ_ORIG_ZDOTDIR/.zshrc" ]] && source "$XZ_ORIG_ZDOTDIR/.zshrc"
else
  [[ -f "$HOME/.zshrc" ]] && source "$HOME/.zshrc"
fi

__xz_osc_precmd() {
  local __xz_status=$?
  printf '\033]133;D;%s\007\033]133;A\007\033]7;file://%s%s\007' "$__xz_status" "${HOST:-localhost}" "$PWD"
}
__xz_osc_preexec() {
  local __xz_cmd="${1//$'\n'/ }"
  __xz_cmd="${__xz_cmd//$'\a'/ }"
  printf '\033]133;C\007\033]633;E;%s\007' "$__xz_cmd"
}
if whence -w add-zsh-hook >/dev/null 2>&1; then
  add-zsh-hook precmd __xz_osc_precmd 2>/dev/null
  add-zsh-hook preexec __xz_osc_preexec 2>/dev/null
else
  typeset -ga precmd_functions preexec_functions
  precmd_functions+=(__xz_osc_precmd)
  preexec_functions+=(__xz_osc_preexec)
fi

# Tab completion: case-insensitive matching and menu selection (unless user configured)
if (( ! $+functions[compdef] )); then
  autoload -Uz compinit && compinit -C 2>/dev/null
fi
() {
  local -a xz_matchers
  zstyle -a ':completion:*' matcher-list xz_matchers 2>/dev/null
  if (( ${#xz_matchers} == 0 )); then
    zstyle ':completion:*' matcher-list 'm:{a-zA-Z}={A-Za-z}' 'm:{a-z}={A-Z}'
  elif [[ "${(j:|:)xz_matchers}" != *"A-Za-z"* ]]; then
    zstyle ':completion:*' matcher-list $xz_matchers 'm:{a-zA-Z}={A-Za-z}'
  fi
}
if [[ -z "$(zstyle -L ':completion:*' menu 2>/dev/null)" ]]; then
  zstyle ':completion:*' menu select
fi

# Inline gray suggestions (vendored zsh-autosuggestions, MIT) + smart path suggestions
if [[ -r "$XZ_WRAPPER_ZDOTDIR/zsh-autosuggestions.zsh" ]] && (( ! $+functions[_zsh_autosuggest_start] )); then
  ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE='fg=#9aa4b5'
  ZSH_AUTOSUGGEST_STRATEGY=(xz history)
  ZSH_AUTOSUGGEST_HISTORY_IGNORE='(cd *|pushd *)'
  ZSH_AUTOSUGGEST_BUFFER_MAX_SIZE=80
  source "$XZ_WRAPPER_ZDOTDIR/zsh-autosuggestions.zsh"
  [[ -r "$XZ_WRAPPER_ZDOTDIR/xz-autosuggest.zsh" ]] && source "$XZ_WRAPPER_ZDOTDIR/xz-autosuggest.zsh"
fi
`

// writeZshIntegration 将包装启动脚本及内嵌的自动建议脚本写入指定临时配置目录。
func writeZshIntegration(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	files := map[string]string{
		".zshenv":   zshEnvFile,
		".zprofile": zshProfileFile,
		".zshrc":    zshRcFile,
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			return err
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "zsh-autosuggestions.zsh"), []byte(zshAutosuggestionsScript), 0600); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "xz-autosuggest.zsh"), []byte(xzAutosuggestScript), 0600); err != nil {
		return err
	}
	return nil
}
