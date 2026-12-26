package main

import (
	"os/exec"
	"strings"
	"testing"
	"time"
)

func (f *startFixture) rowsWithoutArrivalIndex() (rows uint64) {
	f.t.Helper()
	err := f.db.QueryRow(strings.ReplaceAll(
		"SELECT sum(rows) FROM (EXPLAIN ESTIMATE SELECT sum(__clicksec_ingest_version) FROM %s WHERE __clicksec_ingest_version < 1) SETTINGS use_statistics_for_part_pruning = 0",
		"%s", f.database+".otel_logs")).Scan(&rows)
	if err != nil {
		f.t.Fatal(err)
	}
	return rows
}

func (f *startFixture) arrivalMutations() uint64 {
	f.t.Helper()
	return f.number("SELECT count() FROM system.mutations WHERE database=? AND (command LIKE '%idx_clicksec_arrival%' OR command LIKE '%UPDATE __clicksec_ingest_version%')")
}

func (f *startFixture) waitForArrivalIndex() {
	f.t.Helper()
	for deadline := time.Now().Add(20 * time.Second); f.rowsWithoutArrivalIndex() > 0; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatal("stored logs still lack the arrival index")
		}
	}
}

// A table from the release before: it has the arrival time, but no index.
func newTableWithoutArrivalIndex(t *testing.T) *startFixture {
	f := newStartFixture(t)
	f.start()
	f.waitUntilStored()
	f.waitForArrivalIndex()
	f.exec("ALTER TABLE %s DROP INDEX idx_clicksec_arrival SETTINGS mutations_sync=2")
	f.exec("INSERT INTO %s (Timestamp, Body, __clicksec_ingest_version) SELECT now() - toIntervalHour(number % 48), 'before', toUnixTimestamp64Nano(now64(9) - toIntervalHour(number % 48)) FROM numbers(20000)")
	// Live tables consist of merged parts, which also carry statistics.
	f.exec("OPTIMIZE TABLE %s FINAL")
	return f
}

func TestNativeArrivalIndexIsBuiltOnceWhileLogsArrive(t *testing.T) {
	f := newTableWithoutArrivalIndex(t)
	sum := "SELECT sum(cityHash64(Timestamp, Body, __clicksec_ingest_version)) FROM " + f.database + ".otel_logs WHERE Body = 'before' AND ? != ''"
	before, asked := f.number(sum), f.arrivalMutations()

	stop, stopped := make(chan struct{}), make(chan int)
	go func() {
		inserted := 0
		for {
			select {
			case <-stop:
				stopped <- inserted
				return
			default:
				if _, err := f.db.Exec("INSERT INTO " + f.database + ".otel_logs (Timestamp, Body) VALUES (now(), 'during')"); err != nil {
					t.Error(err)
				}
				inserted++
			}
		}
	}()
	f.start()
	f.waitForArrivalIndex()
	close(stop)
	inserted := <-stopped

	if after := f.number(sum); after != before {
		t.Fatal("building the index changed stored logs")
	}
	if n := f.number("SELECT count() FROM " + f.database + ".otel_logs WHERE Body = 'during' AND ? != ''"); inserted == 0 || n != uint64(inserted) {
		t.Fatalf("stored %d of the %d logs that arrived meanwhile", n, inserted)
	}
	f.start()
	f.start()
	if n := f.arrivalMutations() - asked; n != 1 {
		t.Fatalf("asked %d times to build the index, want 1", n)
	}

	// It can be undone, and logs are still stored and read afterwards.
	// ClickHouse can use the index a moment before it lists the build as
	// finished, and it refuses to drop the index until then.
	for deadline := time.Now().Add(20 * time.Second); f.number("SELECT count() FROM system.mutations WHERE database=? AND NOT is_done") > 0; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("ClickHouse still lists the build as unfinished")
		}
	}
	f.exec("ALTER TABLE %s DROP INDEX idx_clicksec_arrival SETTINGS mutations_sync=2")
	f.exec("INSERT INTO %s (Timestamp, Body) VALUES (now(), 'after')")
	if after := f.number(sum); after != before {
		t.Fatal("dropping the index changed stored logs")
	}
}

func TestNativeInterruptedArrivalIndexIsNotRepeated(t *testing.T) {
	f := newTableWithoutArrivalIndex(t)
	asked := f.arrivalMutations()
	f.exec("SYSTEM STOP MERGES %s")
	for range 3 {
		f.start()
	}
	if n := f.arrivalMutations() - asked; n != 1 {
		t.Fatalf("asked %d times to build the index, want 1", n)
	}
	f.exec("SYSTEM START MERGES %s")
	f.waitForArrivalIndex()
}

func TestNativeCollectorsStartingTogetherBuildTheArrivalIndexOnce(t *testing.T) {
	f := newTableWithoutArrivalIndex(t)
	asked := f.arrivalMutations()
	commands := []*exec.Cmd{f.command(), f.command(), f.command()}
	for _, command := range commands {
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
	}
	for _, command := range commands {
		if err := command.Wait(); err != nil {
			t.Fatal(err)
		}
	}
	f.waitForArrivalIndex()
	if n := f.arrivalMutations() - asked; n != 1 {
		t.Fatalf("asked %d times to build the index, want 1", n)
	}
}

// Logs stored before the arrival column existed must not look as if they had
// just arrived, neither now nor after a later merge.
func TestNativeOldLogsKeepTheirOwnTimeAsArrivalTime(t *testing.T) {
	f := newTableWithoutArrivalIndex(t)
	f.exec("TRUNCATE TABLE %s")
	f.exec("ALTER TABLE %s DROP COLUMN __clicksec_ingest_version SETTINGS mutations_sync=2")
	f.exec("INSERT INTO %s (Timestamp, Body) SELECT now64(9) - toIntervalHour(1 + number % 48), 'old' FROM numbers(1000)")
	f.start()
	f.exec("INSERT INTO %s (Timestamp, Body) SELECT now64(9) - toIntervalHour(1), 'new' FROM numbers(10)")
	f.waitForArrivalIndex()
	f.exec("OPTIMIZE TABLE %s FINAL")
	if n := f.number("SELECT count() FROM " + f.database + ".otel_logs WHERE Body = 'old' AND __clicksec_ingest_version = toUnixTimestamp64Nano(Timestamp) AND ? != ''"); n != 1000 {
		t.Fatalf("%d of 1000 old logs kept their own time", n)
	}
	if n := f.number("SELECT count() FROM " + f.database + ".otel_logs WHERE Body = 'new' AND __clicksec_ingest_version > toUnixTimestamp64Nano(now64(9) - toIntervalMinute(5)) AND ? != ''"); n != 10 {
		t.Fatalf("%d of 10 new logs have their real arrival time", n)
	}
}
