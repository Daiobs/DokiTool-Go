//go:build unix

package api

import (
	"errors"
	"os"
	"syscall"
)

// openPatrolFileNoFollow opens path atomically without following symlinks and
// without blocking on FIFOs, eliminating Lstat->Open TOCTOU and avoiding
// false-positive inode mismatches during concurrent atomic os.replace updates.
func openPatrolFileNoFollow(path string) (*os.File, bool, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return nil, false, nil
		}
		if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.EISDIR) || errors.Is(err, syscall.ENXIO) {
			return nil, true, errors.New("SNAPSHOT_INVALID")
		}
		return nil, true, errors.New("SNAPSHOT_UNREADABLE")
	}
	return os.NewFile(uintptr(fd), path), true, nil
}
