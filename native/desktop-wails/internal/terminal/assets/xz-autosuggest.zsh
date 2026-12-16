# Xingzhou terminal smart suggestions (auto-generated)
# 路径补全策略：对 cd/ls/cat/open 等路径参数做文件系统补全（大小写不敏感），
# 历史建议只在非路径命令上使用；匹配到大小写不同的路径时自动把已输入部分纠正为真实大小写。

_zsh_autosuggest_strategy_xz() {
  emulate -L zsh
  setopt EXTENDED_GLOB
  typeset -g suggestion=
  local line="$1"

  # 光标在行尾且有未输入完的参数时才提示；行尾空格时不猜目录。
  [[ -n "$line" ]] || return
  [[ "$line" == *[[:space:]] ]] && return
  local token="${line##*[[:space:]]}"
  local prefix="${line%$token}"
  [[ -n "$prefix" ]] || return

  local cmd="${prefix%%[[:space:]]*}"
  cmd="${cmd:t}"
  local -a path_cmds
  path_cmds=(cd pushd ls cat open mkdir rmdir rm cp mv less head tail touch chmod chown code vim nano find)
  local dir_only=0
  if [[ "$cmd" == "cd" || "$cmd" == "pushd" || "$cmd" == "rmdir" ]]; then
    dir_only=1
  elif (( ${path_cmds[(Ie)$cmd]} == 0 )); then
    # 其他命令只在参数明显是路径时补全（含 /、~ 或以 . 开头）。
    [[ "$token" != */* && "$token" != \~* && "$token" != .* ]] && return
  fi

  if [[ "$token" == "~" ]]; then
    [[ -d "$HOME" ]] && suggestion="${prefix}~/"
    return
  fi
  if [[ "$token" == "." || "$token" == ".." ]]; then
    suggestion="${prefix}${token}/"
    return
  fi

  # 输入已带结尾斜杠时（如 cd users/），把最后一级目录名纠正为真实大小写。
  if [[ "$token" == */ ]]; then
    local trimmed="${token%/}"
    [[ -n "$trimmed" && "$trimmed" != "." && "$trimmed" != ".." && "$trimmed" != "~" ]] || return
    local tparent="" tbase="$trimmed"
    if [[ "$trimmed" == */* ]]; then
      tparent="${trimmed%/*}/"
      tbase="${trimmed##*/}"
    fi
    local texpanded="$tparent"
    if [[ "$texpanded" == "~/"* ]]; then
      texpanded="$HOME/${texpanded#\~/}"
    elif [[ "$texpanded" == "~" ]]; then
      texpanded="$HOME/"
    fi
    local tpat="${(b)texpanded}(#i)${(b)tbase}"
    local -a tmatches
    tmatches=(${~tpat}(N/))
    (( ${#tmatches} )) || return
    local tname="${tmatches[1]##*/}"
    suggestion="${prefix}${tparent}${tname}/"
    return
  fi

  local display_dir="" base="$token" search_dir=""
  if [[ "$token" == */* ]]; then
    display_dir="${token%/*}/"
    base="${token##*/}"
    search_dir="$display_dir"
    if [[ "$search_dir" == "~/"* ]]; then
      search_dir="$HOME/${search_dir#\~/}"
    elif [[ "$search_dir" == "~" ]]; then
      search_dir="$HOME/"
    fi
  fi
  [[ -n "$base" ]] || return

  local pat="${(b)search_dir}(#i)${(b)base}*"
  local -a entries exact folded
  entries=(${~pat}(N))
  local entry name
  for entry in $entries; do
    name="${entry##*/}"
    if (( dir_only )) && [[ ! -d "$entry" ]]; then
      continue
    fi
    if [[ "$name" == "$base"* ]]; then
      exact+=("$entry")
    elif [[ "${name:l}" == "${base:l}"* ]]; then
      folded+=("$entry")
    fi
  done

  local pick=""
  if (( ${#exact} )); then
    pick="$exact[1]"
  elif (( ${#folded} )); then
    pick="$folded[1]"
  else
    return
  fi
  name="${pick##*/}"
  local suffix=""
  [[ -d "$pick" ]] && suffix="/"
  suggestion="${prefix}${display_dir}${name}${suffix}"
}

# 允许 xz 策略返回大小写不同的建议（用于纠正路径大小写），其余策略仍要求严格前缀匹配。
_zsh_autosuggest_fetch_suggestion() {
  typeset -g suggestion
  local -a strategies
  local strategy
  strategies=(${=ZSH_AUTOSUGGEST_STRATEGY})
  for strategy in $strategies; do
    _zsh_autosuggest_strategy_$strategy "$1"
    if [[ -n "$suggestion" && "$suggestion" != "$1"* ]]; then
      if [[ "$strategy" != "xz" || "${suggestion:l}" != "${1:l}"* ]]; then
        unset suggestion
      fi
    fi
    [[ -n "$suggestion" ]] && break
  done
}

# 显示建议：如果真实路径大小写与输入不同，把已输入部分自动纠正为真实大小写，
# 剩余部分作为灰色行内建议；接受建议（→/End/Ctrl+E）后补全为真实路径。
_zsh_autosuggest_suggest() {
  emulate -L zsh
  local suggestion="$1"
  if [[ -n "$suggestion" ]] && (( $#BUFFER )); then
    if [[ "$suggestion" == "$BUFFER"* ]]; then
      POSTDISPLAY="${suggestion#"$BUFFER"}"
    elif [[ "${suggestion:l}" == "${BUFFER:l}"* && $CURSOR -eq $#BUFFER ]]; then
      local corrected="${suggestion:0:$#BUFFER}"
      BUFFER="$corrected"
      CURSOR=$#BUFFER
      POSTDISPLAY="${suggestion#"$BUFFER"}"
    else
      POSTDISPLAY=
    fi
  else
    POSTDISPLAY=
  fi
}
