// install adds pre-admission JSON validation to the copied v0.167.0 exporter,
// and puts back the queue default of 0.155.0.
// Run it on a writable copy of the module; never write the module cache.
package main

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"go/format"
	"os"
	"path/filepath"
	"strings"
)

const exporterModule = "github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter"
const factorySHA256 = "81eb0c3c091030dfed10e06807213640b7cb08e8ca73e766b3cc1fe1dc5b142e"
const configSHA256 = "e34da0d99e8341885e1158408e5b35713e15dc89034b98ec9ae992bceb0437cf"

// From 0.167.0 this exporter merges queued requests into batches when the
// configuration names no batch option, with at least 8192 records in a batch.
// A queue of 1000 records, as our app has always set it, is then refused. The
// app now turns batching off by name, but an agent starts with the last
// configuration it saved. If an older app wrote that one, the Collector would
// not start until the app answers, and it would take in nothing.
//
// So batching is on only when it is named, as in 0.155.0. Remove this change
// when no agent can still hold a configuration saved from an app older than the
// release that brought Collector 0.167.0. This includes agents that were
// switched off since then, and going back to such an app.
//
// Two of the exporter's own tests fail with this change, because they check for
// the new default: TestComponentDefaultQueueBatchSender (batch-feature-gate-false)
// and TestLoadConfig (clickhouse/full). The batch default is the only difference
// they report. Any other failure is a real one. The image build runs neither.
const queueDefault = "\t\tQueueSettings:     metadata.NewDefaultSendingQueueConfig(),\n"
const queueDefaultRestored = "\t\t// ClickSec: batching only when it is named. See install.go.\n\t\tQueueSettings:     configoptional.Some(exporterhelper.NewDefaultQueueConfig()),\n"

//go:embed standard_json.go.txt
var standardJSON []byte

//go:embed standard_json_test.go.txt
var standardJSONTests []byte

//go:embed queue_default_test.go.txt
var queueDefaultTests []byte

func realDirectory(path string) (string, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || resolved != path {
		return "", errors.New("exporter directory must have an unlinked path")
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return "", errors.New("exporter directory must be a real directory")
	}
	return path, nil
}

func readRegular(path string, writable bool) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0111 != 0 || info.Mode().Perm()&0444 == 0 || (writable && info.Mode().Perm()&0200 == 0) {
		return nil, errors.New("exporter file mode is invalid")
	}
	return os.ReadFile(path)
}

func install(source, output string) error {
	source, err := realDirectory(source)
	if err != nil {
		return err
	}
	output, err = realDirectory(output)
	if err != nil {
		return err
	}
	if filepath.Base(source) != "clickhouseexporter@v0.167.0" {
		return errors.New("standard JSON patch requires cached clickhouseexporter v0.167.0")
	}
	if output == source || strings.HasPrefix(output, source+string(filepath.Separator)) || strings.Contains(filepath.ToSlash(output), "/pkg/mod/") {
		return errors.New("standard JSON patch output must be a writable copy outside the module cache")
	}
	for name, want := range map[string]string{"factory.go": factorySHA256, "config.go": configSHA256} {
		original, err := readRegular(filepath.Join(source, name), false)
		if err != nil {
			return err
		}
		if fmt.Sprintf("%x", sha256.Sum256(original)) != want {
			return fmt.Errorf("cached v0.167.0 %s fingerprint changed", name)
		}
	}
	for _, root := range []string{source, output} {
		mod, err := readRegular(filepath.Join(root, "go.mod"), false)
		if err != nil {
			return err
		}
		if !bytes.HasPrefix(mod, []byte("module "+exporterModule+"\n")) {
			return errors.New("copied exporter module identity changed")
		}
	}
	factoryPath := filepath.Join(output, "factory.go")
	factory, err := readRegular(factoryPath, true)
	if err != nil {
		return err
	}
	// Only these final factory registrations change. create*Exporter stays as
	// upstream wrote it.
	for _, signal := range []string{"Logs", "Traces"} {
		hook := "\t\txexporter.With" + signal + "(create" + signal + "Exporter, metadata." + signal + "Stability)"
		if bytes.Count(factory, []byte(hook)) != 1 {
			return errors.New("copied exporter factory registration hook changed")
		}
		factory = bytes.Replace(factory, []byte(hook), []byte("\t\txexporter.With"+signal+"(createStandardJSON"+signal+"Exporter, metadata."+signal+"Stability)"), 1)
	}
	if _, err = format.Source(factory); err != nil {
		return fmt.Errorf("copied factory is invalid: %w", err)
	}
	configPath := filepath.Join(output, "config.go")
	config, err := readRegular(configPath, true)
	if err != nil {
		return err
	}
	if bytes.Count(config, []byte(queueDefault)) != 1 {
		return errors.New("copied exporter queue default changed")
	}
	// The generated default was the only use of this package in the file.
	const metadataImport = "\t\"github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter/internal/metadata\"\n"
	config = bytes.Replace(config, []byte(queueDefault), []byte(queueDefaultRestored), 1)
	if bytes.Count(config, []byte(metadataImport)) != 1 || bytes.Contains(config, []byte("metadata.")) {
		return errors.New("copied exporter use of its metadata changed")
	}
	config = bytes.Replace(config, []byte(metadataImport), nil, 1)
	if _, err = format.Source(config); err != nil {
		return fmt.Errorf("copied config is invalid: %w", err)
	}
	files := map[string][]byte{
		"clicksec_standard_json.go":      standardJSON,
		"clicksec_standard_json_test.go": standardJSONTests,
		"clicksec_queue_default_test.go": queueDefaultTests,
	}
	for name, body := range files {
		if _, err = os.Lstat(filepath.Join(output, name)); !os.IsNotExist(err) {
			return errors.New("standard JSON patch output already exists")
		}
		files[name], err = format.Source(body)
		if err != nil {
			return err
		}
	}
	// All version, hash, hook, and mode checks precede any write.
	for name, body := range files {
		if err = os.WriteFile(filepath.Join(output, name), body, 0600); err != nil {
			return err
		}
	}
	if err = os.WriteFile(configPath, config, 0600); err != nil {
		return err
	}
	return os.WriteFile(factoryPath, factory, 0600)
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: install CACHED_V0.167.0_EXPORTER COPIED_EXPORTER")
		os.Exit(2)
	}
	if err := install(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
