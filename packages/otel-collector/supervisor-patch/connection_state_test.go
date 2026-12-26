// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func clicksecPrivateTestDir(t *testing.T) string {
	t.Helper()
	directory := t.TempDir()
	if err := os.Chmod(directory, 0700); err != nil {
		t.Fatal(err)
	}
	return directory
}

func TestClicksecPrivateStateDurableAndBounded(t *testing.T) {
	file := filepath.Join(clicksecPrivateTestDir(t), "connection.json")
	want := []byte(`{"credential":"p$$q ${env:SECRET}"}`)
	if err := clicksecWritePrivate(file, want); err != nil {
		t.Fatal(err)
	}
	got, err := clicksecReadPrivate(file)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("private bytes changed: %v", err)
	}
	info, _ := os.Stat(file)
	if info.Mode().Perm() != 0600 {
		t.Fatal("connection credential exposed")
	}
	if err := clicksecWritePrivate(file, []byte("replacement")); err != nil {
		t.Fatal(err)
	}
	got, _ = clicksecReadPrivate(file)
	if string(got) != "replacement" {
		t.Fatal("replacement was not published")
	}
	if err := os.Chmod(file, 0640); err != nil {
		t.Fatal(err)
	}
	if _, err := clicksecReadPrivate(file); err == nil {
		t.Fatal("accepted group-readable state")
	}
	if err := clicksecWritePrivate(file, want); err == nil {
		t.Fatal("overwrote unsafe state")
	}
}

func TestClicksecPrivateStateRejectsSymlinkAndOversize(t *testing.T) {
	directory := clicksecPrivateTestDir(t)
	target := filepath.Join(directory, "target")
	link := filepath.Join(directory, "connection.json")
	if err := os.WriteFile(target, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := clicksecReadPrivate(link); err == nil {
		t.Fatal("read a symlink")
	}
	if err := clicksecWritePrivate(link, []byte("changed")); err == nil {
		t.Fatal("replaced a symlink")
	}
	got, _ := os.ReadFile(target)
	if string(got) != "keep" {
		t.Fatal("changed target")
	}
	large := filepath.Join(directory, "large")
	if err := os.WriteFile(large, bytes.Repeat([]byte("x"), clicksecStateLimit+1), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := clicksecReadPrivate(large); err == nil {
		t.Fatal("accepted oversized state")
	}
}

func TestClicksecPrivateStateRejectsSymlinkAncestor(t *testing.T) {
	directory := clicksecPrivateTestDir(t)
	child := filepath.Join(directory, "owned")
	if err := os.Mkdir(child, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(directory, "link")
	if err := os.Symlink(child, link); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(child, "state"), 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(link, "state", "connection.json")
	if err := clicksecWritePrivate(file, []byte("credential")); err == nil {
		t.Fatal("accepted a symlink ancestor")
	}
}
