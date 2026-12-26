// This fixture reads a STOPPED, uniquely owned Collector ledger. Build it from
// the exact generated OCB module to reuse its pinned bbolt dependency. It is not
// shipped in production images or exposed by an API.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"go.etcd.io/bbolt"
)

const maxSnapshotBytes = 64 * 1024 * 1024

type snapshot struct {
	State    json.RawMessage   `json:"state"`
	Payloads map[string][]byte `json:"payloads"`
}

func readSnapshot(path string) (snapshot, error) {
	result := snapshot{Payloads: map[string][]byte{}}
	info, err := os.Lstat(path)
	if err != nil || !filepath.IsAbs(path) || !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 || info.Size() > 512*1024*1024 {
		return result, errors.New("fixture reader requires an existing private regular bounded ledger")
	}
	db, err := bbolt.Open(path, 0o600, &bbolt.Options{ReadOnly: true, Timeout: time.Second})
	if err != nil {
		return result, err
	}
	defer db.Close()
	err = db.View(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket([]byte("default")) // Pinned maintained file_storage contract.
		if bucket == nil {
			return errors.New("maintained storage bucket is absent")
		}
		state := bucket.Get([]byte("clicksec-lifecycle-state-v1"))
		if len(state) == 0 || len(state) > maxSnapshotBytes || !json.Valid(state) {
			return errors.New("current lifecycle metadata is absent/invalid")
		}
		result.State = append([]byte(nil), state...)
		total, count := len(state), 0
		cursor := bucket.Cursor()
		for key, value := cursor.First(); key != nil; key, value = cursor.Next() {
			if !bytes.HasPrefix(key, []byte("clicksec-lifecycle-event-v1-")) && !bytes.HasPrefix(key, []byte("clicksec-lifecycle-origin-v1-")) {
				continue
			}
			count++
			if count > 20000 || len(value) > maxSnapshotBytes-total {
				return errors.New("fixture snapshot exceeds record/byte bound")
			}
			total += len(value)
			result.Payloads[string(key)] = append([]byte(nil), value...)
		}
		return nil
	})
	return result, err
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: lifecycle-state-reader <stopped-private-ledger>")
		os.Exit(1)
	}
	value, err := readSnapshot(os.Args[1])
	if err == nil {
		err = json.NewEncoder(os.Stdout).Encode(value)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
