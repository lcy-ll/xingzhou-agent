package workspace

import (
	"os"

	"golang.org/x/sys/unix"
)

func renameExclusive(dir *os.Root, from, to string) error {
	handle, err := dir.Open(".")
	if err != nil {
		return err
	}
	defer handle.Close()
	fd := int(handle.Fd())
	return unix.RenameatxNp(fd, from, fd, to, unix.RENAME_EXCL)
}
