//go:build !unix

package api

import (
	"errors"
	"os"
)

func openPatrolFileNoFollow(path string) (*os.File, bool, error) {
	for attempt := 0; attempt < 2; attempt++ {
		linfo, err := os.Lstat(path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, false, nil
			}
			return nil, true, errors.New("SNAPSHOT_UNREADABLE")
		}
		if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
			return nil, true, errors.New("SNAPSHOT_INVALID")
		}
		f, err := os.Open(path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, false, nil
			}
			return nil, true, errors.New("SNAPSHOT_UNREADABLE")
		}
		finfo, err := f.Stat()
		if err != nil {
			_ = f.Close()
			return nil, true, errors.New("SNAPSHOT_INVALID")
		}
		if !finfo.Mode().IsRegular() {
			_ = f.Close()
			return nil, true, errors.New("SNAPSHOT_INVALID")
		}
		if os.SameFile(linfo, finfo) {
			return f, true, nil
		}
		_ = f.Close()
	}
	return nil, true, errors.New("SNAPSHOT_INVALID")
}
