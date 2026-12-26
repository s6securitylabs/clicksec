// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

const clicksecStateLimit = 1024 * 1024

func clicksecPrivateDirectory(file string) error {
	if !filepath.IsAbs(file) || filepath.Clean(file) != file {
		return errors.New("ClickSec connection storage requires a canonical absolute path")
	}
	for ancestor := filepath.Dir(file); ; ancestor = filepath.Dir(ancestor) {
		info, err := os.Lstat(ancestor)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return errors.New("ClickSec connection storage ancestors must be real directories")
		}
		if ancestor == filepath.Dir(ancestor) {
			break
		}
	}
	info, err := os.Lstat(filepath.Dir(file))
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || info.Mode().Perm()&0077 != 0 || !ok || stat.Uid != uint32(os.Geteuid()) {
		return errors.New("ClickSec connection storage must be a private owned directory")
	}
	return nil
}

func clicksecReadPrivate(file string) ([]byte, error) {
	if err := clicksecPrivateDirectory(file); err != nil {
		return nil, err
	}
	fd, err := syscall.Open(file, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), file)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || !ok || stat.Uid != uint32(os.Geteuid()) || stat.Nlink != 1 || info.Size() > clicksecStateLimit {
		return nil, errors.New("ClickSec connection state must be a bounded private owned regular file")
	}
	data, err := io.ReadAll(io.LimitReader(f, clicksecStateLimit+1))
	if len(data) > clicksecStateLimit {
		return nil, errors.New("ClickSec connection state too large")
	}
	return data, err
}

func clicksecWritePrivate(file string, data []byte) error {
	if len(data) > clicksecStateLimit {
		return errors.New("ClickSec connection state too large")
	}
	if err := clicksecPrivateDirectory(file); err != nil {
		return err
	}
	if _, err := clicksecReadPrivate(file); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	temporary := filepath.Join(filepath.Dir(file), ".clicksec-"+hex.EncodeToString(random[:]))
	f, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(temporary)
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := os.Rename(temporary, file); err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(file))
	if err != nil {
		return err
	}
	defer directory.Close()
	if err := directory.Sync(); err != nil {
		return fmt.Errorf("connection directory fsync: %w", err)
	}
	return nil
}
