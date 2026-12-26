package main

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"
)

// Opt-in native test: owns only a uniquely named database on the supplied fixture.
func TestNativeMaterializedRepairRestartAndExpressionPreservation(t *testing.T) {
	endpoint := os.Getenv("CLICKSEC_MIGRATE_FIXTURE_ENDPOINT")
	if endpoint == "" {
		t.Skip("isolated ClickHouse fixture endpoint not supplied")
	}
	db, err := createClickHouseDB(&Config{Endpoint: endpoint, User: "default"})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	database := fmt.Sprintf("clicksec_migrate_fixture_%d", time.Now().UnixNano())
	exec := func(q string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE DATABASE " + quoteClickHouseIdentifier(database))
	defer func() {
		if _, err := db.ExecContext(context.Background(), "DROP DATABASE "+quoteClickHouseIdentifier(database)); err != nil {
			t.Error(err)
		}
	}()
	table := quoteClickHouseIdentifier(database) + ".otel_logs"
	exec("CREATE TABLE " + table + " (id UInt64, attrs Map(String,String)) ENGINE=MergeTree ORDER BY id")
	exec("INSERT INTO " + table + " VALUES (1,map('key','legacy'))")
	exec("ALTER TABLE " + table + " ADD COLUMN projected String MATERIALIZED attrs['key']")
	store := clickHouseMaterializedColumnsStore{db: db, database: database}
	missing, err := store.missingColumns(ctx, []string{"projected"})
	if err != nil || len(missing) != 1 {
		t.Fatalf("legacy missing columns = %v, %v", missing, err)
	}
	if err := ensureMaterializedColumns(ctx, store, []string{"projected"}); err != nil {
		t.Fatal(err)
	}
	countMutations := func() uint64 {
		var n uint64
		if err := db.QueryRowContext(ctx, "SELECT count() FROM system.mutations WHERE database=?", database).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	first := countMutations()
	if first != 1 {
		t.Fatalf("repair mutations = %d, want 1", first)
	}
	for i := 0; i < 3; i++ {
		if err := ensureMaterializedColumns(ctx, store, []string{"projected"}); err != nil {
			t.Fatal(err)
		}
	}
	if n := countMutations(); n != first {
		t.Fatalf("restart created %d extra mutations", n-first)
	}
	// An existing expression must not be replaced by a bootstrap ADD IF NOT EXISTS.
	exec("ALTER TABLE " + table + " ADD COLUMN IF NOT EXISTS projected String MATERIALIZED 'wrong'")
	exec("INSERT INTO " + table + " (id,attrs) VALUES (2,map('key','fresh'))")
	var values string
	if err := db.QueryRowContext(ctx, "SELECT arrayStringConcat(arraySort(groupArray(projected)),',') FROM "+table).Scan(&values); err != nil {
		t.Fatal(err)
	}
	if values != "fresh,legacy" {
		t.Fatalf("projection values = %q", values)
	}
	// Fresh installs and empty tables already carrying the projection are no-ops.
	exec("TRUNCATE TABLE " + table)
	freshBaseline := countMutations()
	if err := ensureMaterializedColumns(ctx, store, []string{"projected"}); err != nil {
		t.Fatal(err)
	}
	exec("INSERT INTO " + table + " (id,attrs) VALUES (3,map('key','new'))")
	if err := ensureMaterializedColumns(ctx, store, []string{"projected"}); err != nil {
		t.Fatal(err)
	}
	if n := countMutations(); n != freshBaseline {
		t.Fatalf("fresh install mutated physical columns: %d", n)
	}
}
