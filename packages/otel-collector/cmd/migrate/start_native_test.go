package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const runMainEnv = "CLICKSEC_MIGRATE_TEST_RUN_MAIN"

// The tests below start the real program, as a collector does, by running this
// test binary again.
func TestMain(m *testing.M) {
	if os.Getenv(runMainEnv) == "true" {
		main()
		return
	}
	os.Exit(m.Run())
}

const seedDir = "../../../../docker/otel-collector/schema/seed"

type startFixture struct {
	t        *testing.T
	db       *sql.DB
	endpoint string
	database string
}

// newStartFixture makes a database whose otel_logs has every column the seed
// adds, and three daily partitions of rows written before one of them existed.
func newStartFixture(t *testing.T) *startFixture {
	t.Helper()
	endpoint := os.Getenv("CLICKSEC_MIGRATE_FIXTURE_ENDPOINT")
	if endpoint == "" {
		t.Skip("isolated ClickHouse fixture endpoint not supplied")
	}
	db, err := createClickHouseDB(&Config{Endpoint: endpoint, User: "default"})
	if err != nil {
		t.Fatal(err)
	}
	f := &startFixture{t: t, db: db, endpoint: endpoint, database: fmt.Sprintf("clicksec_start_fixture_%d", time.Now().UnixNano())}
	t.Cleanup(func() {
		if _, err := db.ExecContext(context.Background(), "DROP DATABASE IF EXISTS "+f.database+" SYNC"); err != nil {
			t.Error(err)
		}
		db.Close()
	})
	f.start()
	// The same state as an upgrade that adds a column: the table has it, the
	// stored parts do not. The dotted name is one ClickHouse writes in quotes.
	// The next start makes the view again.
	f.exec("DROP VIEW " + f.database + ".otel_logs_attr_kv_rollup_15m_mv SYNC")
	f.exec("ALTER TABLE %s DROP COLUMN `__hdx_materialized_k8s.pod.name` SETTINGS mutations_sync=2")
	f.exec("INSERT INTO %s (Timestamp, Body, ResourceAttributes) SELECT now() - toIntervalDay(1 + number % 3), 'synthetic', map('k8s.pod.name', 'pod') FROM numbers(300)")
	return f
}

func (f *startFixture) exec(query string) {
	f.t.Helper()
	if _, err := f.db.ExecContext(context.Background(), strings.ReplaceAll(query, "%s", f.database+".otel_logs")); err != nil {
		f.t.Fatal(err)
	}
}

func (f *startFixture) number(query string) (n uint64) {
	f.t.Helper()
	if err := f.db.QueryRowContext(context.Background(), query, f.database).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

// repairs counts the mutations that write a column into stored data.
func (f *startFixture) repairs() uint64 {
	f.t.Helper()
	return f.number("SELECT uniqExact(mutation_id) FROM system.mutations WHERE database=? AND command LIKE '%MATERIALIZE COLUMN%'")
}

func (f *startFixture) partsWithoutColumn() uint64 {
	f.t.Helper()
	return f.number("SELECT count() FROM (SELECT name FROM system.parts_columns WHERE active AND database=? AND table='otel_logs' GROUP BY name HAVING countIf(column='__hdx_materialized_k8s.pod.name')=0)")
}

func (f *startFixture) command() *exec.Cmd {
	cmd := exec.Command(os.Args[0], seedDir)
	cmd.Env = append(os.Environ(), runMainEnv+"=true",
		"CLICKHOUSE_ENDPOINT="+f.endpoint, "HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE="+f.database)
	return cmd
}

func (f *startFixture) start() {
	f.t.Helper()
	if out, err := f.command().CombinedOutput(); err != nil {
		f.t.Fatalf("start failed: %v\n%s", err, out)
	}
}

func (f *startFixture) waitUntilStored() {
	f.t.Helper()
	for deadline := time.Now().Add(20 * time.Second); f.partsWithoutColumn() > 0; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatal("stored parts still lack the column")
		}
	}
}

func TestNativeUnchangedRestartRewritesNothing(t *testing.T) {
	f := newStartFixture(t)
	f.start()
	f.waitUntilStored()
	if n := f.repairs(); n != 1 {
		t.Fatalf("first start asked for %d rewrites, want 1", n)
	}
	before := f.number("SELECT sum(cityHash64(name)) FROM system.parts WHERE active AND database=?")
	f.start()
	f.start()
	if n := f.repairs(); n != 1 {
		t.Fatalf("unchanged restarts asked for %d more rewrites", n-1)
	}
	if after := f.number("SELECT sum(cityHash64(name)) FROM system.parts WHERE active AND database=?"); after != before {
		t.Fatal("unchanged restarts replaced stored parts")
	}
}

// The collector is stopped while ClickHouse is still rewriting, then started
// again. Paused merges stand in for a rewrite that takes a long time.
func TestNativeInterruptedRepairIsNotRepeated(t *testing.T) {
	f := newStartFixture(t)
	f.exec("SYSTEM STOP MERGES %s")
	for i := 0; i < 3; i++ {
		cmd := f.command()
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		ended := make(chan error, 1)
		go func() { ended <- cmd.Wait() }()
		select {
		case err := <-ended:
			if err != nil {
				t.Fatalf("start %d failed: %v", i+1, err)
			}
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-ended
			t.Errorf("start %d waited for the rewrite, so its collector would accept no logs", i+1)
		}
	}
	if n := f.repairs(); n != 1 {
		t.Errorf("three interrupted starts asked for %d rewrites, want 1", n)
	}
	f.exec("INSERT INTO %s (Timestamp, Body) VALUES (now(), 'accepted during the rewrite')")
	f.exec("SYSTEM START MERGES %s")
	f.waitUntilStored()
	if n := f.number("SELECT countIf(`__hdx_materialized_k8s.pod.name` = 'pod') FROM " + f.database + ".otel_logs WHERE ? != ''"); n != 300 {
		t.Fatalf("%d of 300 old rows have the column's value", n)
	}
}

func TestNativeCollectorsStartingTogetherRepairOnce(t *testing.T) {
	f := newStartFixture(t)
	f.exec("SYSTEM STOP MERGES %s")
	var commands []*exec.Cmd
	for i := 0; i < 4; i++ {
		cmd := f.command()
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		commands = append(commands, cmd)
	}
	time.Sleep(3 * time.Second)
	f.exec("SYSTEM START MERGES %s")
	for _, cmd := range commands {
		if err := cmd.Wait(); err != nil {
			t.Errorf("a collector failed to start: %v", err)
		}
	}
	f.waitUntilStored()
	if n := f.repairs(); n != 1 {
		t.Fatalf("four collectors asked for %d rewrites, want 1", n)
	}
}

// Only the partition that lacks the column is rewritten.
func TestNativeRepairLeavesCompletePartitionsAlone(t *testing.T) {
	f := newStartFixture(t)
	f.exec("ALTER TABLE %s ADD COLUMN `__hdx_materialized_k8s.pod.name` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.pod.name']")
	f.exec("ALTER TABLE %s MATERIALIZE COLUMN `__hdx_materialized_k8s.pod.name` IN PARTITION ID '" + time.Now().UTC().AddDate(0, 0, -1).Format("20060102") + "' SETTINGS mutations_sync=2")
	done := f.repairs()
	f.start()
	f.waitUntilStored()
	if n := f.repairs(); n != done+1 {
		t.Fatalf("start asked for %d rewrites, want 1", n-done)
	}
	if n := f.number("SELECT count() FROM system.mutations WHERE database=? AND mutation_id=(SELECT argMax(mutation_id, create_time) FROM system.mutations WHERE database='" + f.database + "') AND command LIKE '%IN PARTITION ID%'"); n != 2 {
		t.Fatalf("rewrite covers %d column partitions, want the 2 that lack it", n)
	}
}
