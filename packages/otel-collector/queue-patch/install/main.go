// install copies and patches only the exact exporterhelper v0.167.0 source.
// The module cache is read-only; the output must not already exist.
package main

import (
	"crypto/sha256"
	"fmt"
	"go/format"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const (
	version      = "v0.167.0"
	sourceHash   = "76de7083403d83918c8577559ce5a4110f9424f16d298ad038518b372d04ad7e"
	testHash     = "8360d17f62395f5e6dba6836ea752f79cd31c4f065e0dd9cecb90f9497d89a26"
	modHash      = "20e74676f6b5c2326975f8caed25de466dc09f978c21658fa5dd57b956779404"
	condHash     = "a5b969854694aefe68960b1fee77eeb59ceaba7b6783ea7b6a910568306ef6cf"
	condTestHash = "1588ecf14d1b5b4b0588a42b09afb7b54e3b52b2968e64b25e19e1d056dc82d9"
)

func pinnedRead(path, hash string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != hash {
		return nil, fmt.Errorf("exporterhelper %s source checksum changed: %s", version, path)
	}
	return data, nil
}

func replaceOne(source, before, after string) (string, error) {
	if strings.Count(source, before) != 1 {
		return "", fmt.Errorf("pinned exporterhelper integration hook changed: %q", before)
	}
	return strings.Replace(source, before, after, 1), nil
}

func removeFunctions(source string, start, end string) (string, error) {
	if strings.Count(source, start) != 1 || strings.Count(source, end) != 1 {
		return "", fmt.Errorf("pinned exporterhelper function boundary changed")
	}
	first, last := strings.Index(source, start), strings.Index(source, end)
	if first >= last {
		return "", fmt.Errorf("invalid exporterhelper function boundaries")
	}
	return source[:first] + source[last:], nil
}

func patchSource(source string) (string, error) {
	var err error
	for _, bounds := range [][2]string{
		{"func (pq *persistentQueue[T]) initClient(", "// loadQueueMetadata loads"},
		{"// Offer inserts", "func toStorageClient("},
	} {
		source, err = removeFunctions(source, bounds[0], bounds[1])
		if err != nil {
			return "", err
		}
	}
	for _, replacement := range [][2]string{
		{"\t\"fmt\"\n", ""},
		{"\t\"go.opentelemetry.io/collector/exporter/exporterhelper/internal/experr\"\n", ""},
		{"\tencoding    Encoding[T]", "\tencoding    Encoding[T]\n\tretryDispatch *cond"},
		{"pq.hasMoreSpace = newCond(&pq.mu)", "pq.hasMoreSpace = newCond(&pq.mu)\n pq.retryDispatch = newCond(&pq.mu)"},
		{"pq.hasMoreElements.Broadcast()", "pq.hasMoreElements.Broadcast()\n pq.retryDispatch.Broadcast()\n pq.hasMoreSpace.Broadcast()"},
		{"\tpq.initClient(ctx, storageClient)\n\treturn nil", `	if err := pq.initClient(ctx, storageClient); err != nil {
  // Consumers have not started; release the acquired client on failed startup.
  closeErr := storageClient.Close(ctx)
  pq.client = nil
  pq.refClient = 0
  return errors.Join(err, closeErr)
 }
 return nil`},
	} {
		source, err = replaceOne(source, replacement[0], replacement[1])
		if err != nil {
			return "", err
		}
	}
	return source, nil
}

func patchTests(source string) (string, error) {
	// The upstream test explicitly expected corrupted dispatched requests and
	// metadata to be silently discarded. Preserve its cases, but require refusal.
	var err error
	source, err = replaceOne(source, "\t\t\tname:           \"bytes_capacity\",\n\t\t\tsizerType:      request.SizerTypeBytes,\n\t\t\tcapacity:       550,\n\t\t\tsizeMultiplier: 100,", "\t\t\tname:           \"bytes_capacity\",\n\t\t\tsizerType:      request.SizerTypeBytes,\n\t\t\tcapacity:       10,\n\t\t\tsizeMultiplier: 2, // serialized intRequest(10), not its synthetic telemetry size")
	if err != nil {
		return "", err
	}
	source, err = patchTransitionTests(source)
	if err != nil {
		return "", err
	}
	return replaceOne(source, `			// Reload
			newPs := createTestPersistentQueueWithRequestsSizer(t, ext, 1000)
			assert.Equal(t, c.desiredQueueSize, newPs.Size())
			require.NoError(t, newPs.Shutdown(context.Background()))`, `			// Startup must refuse corrupted durable obligations, never drop them.
   newPs := newPersistentQueue[intRequest](newSettingsWithStorage(request.SizerTypeRequests, 1000))
   err := newPs.Start(context.Background(), hosttest.NewHost(map[component.ID]component.Component{{}: ext}))
   if c.corruptAllData || c.corruptSomeData || c.corruptMetadataKey {
    require.Error(t, err)
   } else {
    require.NoError(t, err)
    assert.Equal(t, c.desiredQueueSize, newPs.Size())
   }
   require.NoError(t, newPs.Shutdown(context.Background()))`)
}

// Keep upstream disk-full/error cases, replacing only expectations of the bugs
// being removed: phantom rejected-Offer reservations and split completion writes.
func patchTransitionTests(source string) (string, error) {
	start := strings.Index(source, "func TestPersistentQueue_StorageFull(")
	end := strings.Index(source, "func TestPersistentQueue_ItemDispatchingFinish_ErrorHandling(")
	after := strings.Index(source, "func TestPersistentQueue_ItemsCapacityUsageRestoredOnShutdown(")
	if start < 0 || end <= start || after <= end {
		return "", fmt.Errorf("pinned transition test boundaries changed")
	}
	disk := source[start:end]
	var err error
	disk, err = replaceOne(disk, "require.EqualValues(t, reqCount, ps.Size(), \"Size must be equal to the number of items inserted\")", "require.EqualValues(t, reqCount-1, ps.Size(), \"Only successfully committed offers reserve capacity\")")
	if err != nil {
		return "", err
	}
	disk, err = replaceOne(disk, "// Take out all the items except last. Last one is there only in metadata because the data write failed.", "// Drain all accepted items; the failed offer creates no phantom metadata slot.")
	if err != nil {
		return "", err
	}
	disk, err = replaceOne(disk, "require.Equal(t, int64(1), ps.Size())", "require.Equal(t, int64(0), ps.Size())")
	if err != nil {
		return "", err
	}
	completion := source[end:after]
	completion, err = replaceOne(completion, "name: \"error on first transaction, success afterwards\",\n\t\t\tstorageErrors: []error{\n\t\t\t\terrUpdatingDispatched,\n\t\t\t},\n\t\t\texpectedError: nil,", "name: \"error on atomic transaction, no split fallback\",\n storageErrors: []error{errUpdatingDispatched},\n expectedError: errUpdatingDispatched,")
	if err != nil {
		return "", err
	}
	completion, err = replaceOne(completion, "expectedError: errDeletingItem,", "expectedError: errUpdatingDispatched, // no second transaction")
	if err != nil {
		return "", err
	}
	completion, err = replaceOne(completion, "client.Reset()", "client.Reset()\n ps.metadata.ReadIndex = 1\n ps.metadata.WriteIndex = 1\n ps.metadata.CurrentlyDispatchedItems = []uint64{0}")
	if err != nil {
		return "", err
	}
	return source[:start] + disk + completion + source[after:], nil
}

// Upstream lets a waiter that was signalled and then canceled report success.
// Ours reports the cancellation and passes the signal to the next waiter, so no
// free space goes unnoticed. clicksec_cond_test.go covers that; only this one
// upstream case is removed, and every other upstream condition test still runs.
func patchCondTests(source string) (string, error) {
	return replaceOne(source, "\t\t{name: \"signal_then_cancel\", cancelled: 3, live: 3, notifyFirst: true},\n", "")
}

func install(patch, module, output string) error {
	module, err := filepath.Abs(module)
	if err != nil {
		return err
	}
	output, err = filepath.Abs(output)
	if err != nil {
		return err
	}
	// The path gate supplements content hashes; do not repurpose the patch for a
	// differently versioned module or overwrite any source/cache directory.
	if filepath.Base(module) != "exporterhelper@"+version {
		return fmt.Errorf("expected exporterhelper@%s source directory", version)
	}
	resolved, err := filepath.EvalSymlinks(module)
	if err != nil {
		return err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(output))
	if err != nil {
		return err
	}
	output = filepath.Join(parent, filepath.Base(output))
	if output == resolved || strings.HasPrefix(output, resolved+string(os.PathSeparator)) {
		return fmt.Errorf("output must be outside pinned source")
	}
	if _, err := os.Lstat(output); !os.IsNotExist(err) {
		return fmt.Errorf("output must not exist: %s", output)
	}
	source, err := pinnedRead(filepath.Join(module, "internal", "queue", "persistent_queue.go"), sourceHash)
	if err != nil {
		return err
	}
	tests, err := pinnedRead(filepath.Join(module, "internal", "queue", "persistent_queue_test.go"), testHash)
	if err != nil {
		return err
	}
	mod, err := pinnedRead(filepath.Join(module, "go.mod"), modHash)
	if err != nil {
		return err
	}
	if _, err := pinnedRead(filepath.Join(module, "internal", "queue", "cond.go"), condHash); err != nil {
		return err
	}
	condTests, err := pinnedRead(filepath.Join(module, "internal", "queue", "cond_test.go"), condTestHash)
	if err != nil {
		return err
	}
	patched, err := patchSource(string(source))
	if err != nil {
		return err
	}
	patchedTests, err := patchTests(string(tests))
	if err != nil {
		return err
	}
	patchedCondTests, err := patchCondTests(string(condTests))
	if err != nil {
		return err
	}
	outputs := map[string][]byte{
		"internal/queue/cond_test.go":             []byte(patchedCondTests),
		"internal/queue/persistent_queue.go":      []byte(patched),
		"internal/queue/persistent_queue_test.go": []byte(patchedTests),
	}
	for _, name := range []string{"persistent_restore.go", "persistent_restore_test.go", "persistent_bytes.go", "persistent_bytes_test.go", "persistent_transitions.go", "persistent_transitions_test.go", "cond.go", "cond_test.go"} {
		data, err := os.ReadFile(filepath.Join(patch, name+".txt"))
		if err != nil {
			return err
		}
		destination := "internal/queue/clicksec_" + name
		if name == "cond.go" {
			destination = "internal/queue/cond.go"
		}
		outputs[destination] = data
	}
	for name, data := range outputs {
		formatted, err := format.Source(data)
		if err != nil {
			return fmt.Errorf("invalid patch %s: %w", name, err)
		}
		outputs[name] = formatted
	}
	// Published modules include monorepo-relative replaces. Remove only those
	// pinned directives so isolated tests use the already pinned require versions.
	var modLines []string
	for _, line := range strings.Split(string(mod), "\n") {
		if strings.HasPrefix(line, "replace ") {
			if !strings.Contains(line, " => ../") {
				return fmt.Errorf("unexpected pinned module replacement")
			}
			continue
		}
		modLines = append(modLines, line)
	}
	outputs["go.mod"] = []byte(strings.TrimSpace(strings.Join(modLines, "\n")) + "\n")
	stage, err := os.MkdirTemp(parent, ".exporterhelper-queue-patch-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	err = filepath.WalkDir(module, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(module, path)
		if err != nil {
			return err
		}
		dst := filepath.Join(stage, rel)
		if entry.IsDir() {
			return os.MkdirAll(dst, 0755)
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("non-regular module entry: %s", path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(dst, data, 0644)
	})
	if err != nil {
		return err
	}
	for name, data := range outputs {
		if err := os.WriteFile(filepath.Join(stage, filepath.FromSlash(name)), data, 0644); err != nil {
			return err
		}
	}
	if err := os.Rename(stage, output); err != nil {
		return err
	}
	return nil
}

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: install PATCH_DIR PINNED_EXPORTERHELPER_MODULE NEW_OUTPUT_DIR")
		os.Exit(2)
	}
	if err := install(os.Args[1], os.Args[2], os.Args[3]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
