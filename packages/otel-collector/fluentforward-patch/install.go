// install copies the cached v0.167.0 Fluent Forward receiver and takes its new
// connection limit away again. The module cache is read-only; the output must
// not exist yet.
package main

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"go/format"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const receiverModule = "github.com/open-telemetry/opentelemetry-collector-contrib/receiver/fluentforwardreceiver"
const factorySHA256 = "1899f2e0e7933ab3014bcb952e0496d07620f4e8bfe1a7a3e6e43f7961120982"

// From 0.167.0 this receiver takes at most 100 connections at a time, unless
// the configuration names max_connections. Connection 101 waits until another
// one closes, and Fluent Bit keeps its connections open. 0.155.0 had no limit
// and refuses a configuration that names the setting, so the app cannot send it
// while such a Collector is left. The image cannot name it either: its own file
// is merged with the app's, and the guard refuses the changed receiver.
//
// So the default is 0 again, which means no limit. Remove this change once no
// 0.155.0 Collector is left, and let the app name max_connections itself.
const limitDefault = "\treturn &Config{MaxConnections: defaultMaxConnections}\n"
const limitDefaultRestored = "\t// ClickSec: no limit unless one is named. See fluentforward-patch/install.go.\n\treturn &Config{MaxConnections: 0}\n"

//go:embed limit_default_test.go.txt
var limitDefaultTests []byte

func install(source, output string) error {
	if filepath.Base(source) != "fluentforwardreceiver@v0.167.0" {
		return errors.New("connection limit patch requires cached fluentforwardreceiver v0.167.0")
	}
	if strings.Contains(filepath.ToSlash(output), "/pkg/mod/") {
		return errors.New("connection limit patch output must be outside the module cache")
	}
	if _, err := os.Lstat(output); !errors.Is(err, fs.ErrNotExist) {
		return errors.New("connection limit patch output already exists")
	}
	mod, err := os.ReadFile(filepath.Join(source, "go.mod"))
	if err != nil {
		return err
	}
	if !bytes.HasPrefix(mod, []byte("module "+receiverModule+"\n")) {
		return errors.New("cached receiver module identity changed")
	}
	factory, err := os.ReadFile(filepath.Join(source, "factory.go"))
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(factory)) != factorySHA256 {
		return errors.New("cached v0.167.0 factory fingerprint changed")
	}
	if bytes.Count(factory, []byte(limitDefault)) != 1 {
		return errors.New("cached receiver connection limit changed")
	}
	factory = bytes.Replace(factory, []byte(limitDefault), []byte(limitDefaultRestored), 1)
	tests, err := format.Source(limitDefaultTests)
	if err != nil {
		return err
	}
	// Every check comes before the first write.
	err = filepath.WalkDir(source, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		target := filepath.Join(output, relative)
		if entry.IsDir() {
			return os.MkdirAll(target, 0700)
		}
		if !entry.Type().IsRegular() {
			return errors.New("cached receiver holds something other than files")
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if relative == "factory.go" {
			body = factory
		}
		return os.WriteFile(target, body, 0600)
	})
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(output, "clicksec_limit_default_test.go"), tests, 0600)
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: install CACHED_V0.167.0_RECEIVER OUTPUT")
		os.Exit(2)
	}
	if err := install(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
