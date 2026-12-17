// Linux 平台排他重命名实现：通过 renameat2(RENAME_NOREPLACE) 原子发布新文件且不覆盖已有同名文件。
package workspace

import (
	"os"

	"golang.org/x/sys/unix"
)

// renameExclusive 在固定目录句柄内以 RENAME_NOREPLACE 标志执行原子排他重命名。
func renameExclusive(dir *os.Root, from, to string) error {
	handle, err := dir.Open(".")
	if err != nil {
		return err
	}
	defer handle.Close()
	fd := int(handle.Fd())
	return unix.Renameat2(fd, from, fd, to, unix.RENAME_NOREPLACE)
}
