package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func fixture(t *testing.T) (source, output string) {
	t.Helper()
	cache, err := exec.Command("go", "env", "GOMODCACHE").Output()
	must(t, err)
	root := t.TempDir()
	source = filepath.Join(root, "fluentforwardreceiver@v0.167.0")
	must(t, os.MkdirAll(filepath.Join(source, "internal"), 0700))
	for _, name := range []string{"factory.go", "go.mod", "config.go"} {
		body, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(cache)), receiverModule+"@v0.167.0", name))
		must(t, err)
		must(t, os.WriteFile(filepath.Join(source, name), body, 0600))
	}
	must(t, os.WriteFile(filepath.Join(source, "internal", "kept.go"), []byte("package internal\n"), 0444))
	return source, filepath.Join(root, "patched")
}

func TestInstallChangesOnlyTheDefaultLimit(t *testing.T) {
	source, output := fixture(t)
	before, err := os.ReadFile(filepath.Join(source, "factory.go"))
	must(t, err)
	must(t, install(source, output))
	after, err := os.ReadFile(filepath.Join(output, "factory.go"))
	must(t, err)
	if string(after) != strings.Replace(string(before), limitDefault, limitDefaultRestored, 1) || bytes.Equal(before, after) {
		t.Fatal("installer changed more than the default limit")
	}
	for _, name := range []string{"go.mod", "config.go", "internal/kept.go"} {
		want, err := os.ReadFile(filepath.Join(source, name))
		must(t, err)
		got, err := os.ReadFile(filepath.Join(output, name))
		must(t, err)
		if !bytes.Equal(want, got) {
			t.Fatalf("%s was changed", name)
		}
	}
	if _, err := os.Stat(filepath.Join(output, "clicksec_limit_default_test.go")); err != nil {
		t.Fatal(err)
	}
	if err := install(source, output); err == nil {
		t.Fatal("installer must refuse an output that exists")
	}
}

func TestInstallRefusesBeforeAnyWrite(t *testing.T) {
	for name, alter := range map[string]func(source, output string) (string, string){
		"other version": func(source, output string) (string, string) {
			other := strings.Replace(source, "v0.167.0", "v0.155.0", 1)
			must(t, os.Rename(source, other))
			return other, output
		},
		"changed factory": func(source, output string) (string, string) {
			must(t, os.WriteFile(filepath.Join(source, "factory.go"), []byte("package changed\n"), 0600))
			return source, output
		},
		"other module": func(source, output string) (string, string) {
			must(t, os.WriteFile(filepath.Join(source, "go.mod"), []byte("module other\n"), 0600))
			return source, output
		},
		"output in the module cache": func(source, output string) (string, string) {
			return source, filepath.Join(filepath.Dir(output), "pkg", "mod", "patched")
		},
	} {
		t.Run(name, func(t *testing.T) {
			source, output := alter(fixture(t))
			if err := install(source, output); err == nil {
				t.Fatal("installer accepted changed input")
			}
			if _, err := os.Lstat(output); !os.IsNotExist(err) {
				t.Fatal("refused installer wrote something")
			}
		})
	}
}
