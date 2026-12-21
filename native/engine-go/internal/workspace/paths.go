package workspace

import "path/filepath"

// ResolveRealPath 解析目标路径的真实物理路径（展开符号链接）；目标尚不存在时，
// 沿父目录向上解析最近的已存在目录后再拼回剩余路径，避免 /var 与 /private/var 等别名误判。
func ResolveRealPath(p string) string {
	cleaned := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved)
	}
	var tail []string
	cur := cleaned
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleaned
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved)
		}
	}
}
