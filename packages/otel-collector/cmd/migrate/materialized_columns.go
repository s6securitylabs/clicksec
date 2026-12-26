package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
)

// Adding a MATERIALIZED column does not write it into the data that is already
// stored. The functions here write it, once, by asking ClickHouse for a
// mutation. What has been done is read from the table itself:
//
//   - system.parts_columns says which stored parts lack a column;
//   - system.mutations says which of those ClickHouse is already working on.
//
// ClickHouse keeps an accepted mutation on disk and finishes it after its own
// restart, so nothing here waits for the rewrite. The collector can start and
// accept logs while it runs, and a collector that is stopped half-way leaves
// nothing to repeat.

const (
	// The lock query ends by itself after this time if its owner hangs.
	repairLockLifetime = 60 * time.Second
	// Long enough for one hung owner to lose the lock.
	repairLockWait = 90 * time.Second
	// Keeps each ALTER well below ClickHouse's 256 KiB query size limit.
	maxMaterializeClauses = 1000

	clickHouseQueryIDInUse = 216
)

var errRepairLockBusy = errors.New("another collector is still checking the stored columns")

// missingColumn is one column that at least one active part of a partition
// does not store. An empty partition means every partition of the table.
type missingColumn struct {
	partitionID string
	column      string
}

func (m missingColumn) clause() string {
	clause := "MATERIALIZE COLUMN " + quoteClickHouseIdentifier(m.column)
	if m.partitionID != "" {
		clause += " IN PARTITION ID " + quoteClickHouseString(m.partitionID)
	}
	return clause
}

type materializedColumnsStore interface {
	// missingColumns leaves out what an unfinished mutation already covers.
	missingColumns(context.Context, []string) ([]missingColumn, error)
	materializeColumns(context.Context, []missingColumn) error
	// withRepairLock runs the function while no other collector can.
	withRepairLock(context.Context, func(context.Context) error) error
	// logUnfinishedRepairs reports rewrites that are still running or failing.
	logUnfinishedRepairs(context.Context) error
}

func ensureMaterializedColumns(
	ctx context.Context,
	store materializedColumnsStore,
	columns []string,
) error {
	missing, err := store.missingColumns(ctx, columns)
	if err != nil {
		return fmt.Errorf("inspect stored columns: %w", err)
	}
	if len(missing) > 0 {
		err = store.withRepairLock(ctx, func(ctx context.Context) error {
			// Another collector may have asked for the work since the first look.
			missing, err := store.missingColumns(ctx, columns)
			if err != nil {
				return fmt.Errorf("inspect stored columns again: %w", err)
			}
			if len(missing) == 0 {
				return nil
			}
			if err := store.materializeColumns(ctx, missing); err != nil {
				return fmt.Errorf("materialize columns: %w", err)
			}
			log.Printf("Asked ClickHouse to write %d missing column entries into stored log data", len(missing))
			return nil
		})
		if errors.Is(err, errRepairLockBusy) {
			// Not a reason to refuse logs. The next start looks again.
			log.Printf("WARNING: %v", err)
		} else if err != nil {
			return err
		}
	}
	if err := store.logUnfinishedRepairs(ctx); err != nil {
		return fmt.Errorf("inspect unfinished repairs: %w", err)
	}
	return nil
}

type clickHouseMaterializedColumnsStore struct {
	db       *sql.DB
	database string
}

func (s clickHouseMaterializedColumnsStore) missingColumns(
	ctx context.Context,
	columns []string,
) ([]missingColumn, error) {
	// Read the mutations before the parts. A mutation that ends in between has
	// then already written its parts, so it is never mistaken for missing work.
	pending, err := s.unfinishedCommands(ctx)
	if err != nil {
		return nil, err
	}

	literals := make([]string, 0, len(columns))
	for _, column := range columns {
		literals = append(literals, quoteClickHouseString(column))
	}
	rows, err := s.db.QueryContext(ctx, fmt.Sprintf(`
WITH parts AS
(
  SELECT partition_id, name, groupArray(column) AS stored
  FROM system.parts_columns
  WHERE active AND database = ? AND table = 'otel_logs'
  GROUP BY partition_id, name
)
SELECT
  partition_id,
  missing,
  uniqExact(partition_id) OVER (PARTITION BY missing) = (SELECT uniqExact(partition_id) FROM parts)
FROM
(
  SELECT DISTINCT partition_id, arrayJoin(arrayFilter(c -> NOT has(stored, c), [%s])) AS missing
  FROM parts
)
ORDER BY missing, partition_id`, strings.Join(literals, ", ")), s.database)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var missing []missingColumn
	for rows.Next() {
		var item missingColumn
		var everyPartition bool
		if err := rows.Scan(&item.partitionID, &item.column, &everyPartition); err != nil {
			return nil, err
		}
		if pending[commandKey(item.clause())] || pending[commandKey(missingColumn{column: item.column}.clause())] {
			continue
		}
		if everyPartition {
			// One short command instead of one for each partition.
			item.partitionID = ""
		}
		if !slices.Contains(missing, item) {
			missing = append(missing, item)
		}
	}
	return missing, rows.Err()
}

// unfinishedCommands returns the mutation commands ClickHouse has accepted for
// otel_logs and not completed.
func (s clickHouseMaterializedColumnsStore) unfinishedCommands(ctx context.Context) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT command
FROM system.mutations
WHERE database = ? AND table = 'otel_logs' AND NOT is_done AND NOT is_killed`, s.database)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	commands := map[string]bool{}
	for rows.Next() {
		var command string
		if err := rows.Scan(&command); err != nil {
			return nil, err
		}
		commands[commandKey(command)] = true
	}
	return commands, rows.Err()
}

// commandKey removes what differs between a clause we send and the same clause
// in system.mutations, which adds brackets and quotes only the names that need it.
func commandKey(command string) string {
	command = strings.TrimSuffix(strings.TrimPrefix(command, "("), ")")
	return strings.ReplaceAll(command, "`", "")
}

func (s clickHouseMaterializedColumnsStore) materializeColumns(
	ctx context.Context,
	missing []missingColumn,
) error {
	for chunk := range slices.Chunk(missing, maxMaterializeClauses) {
		clauses := make([]string, 0, len(chunk))
		for _, item := range chunk {
			clauses = append(clauses, item.clause())
		}
		if _, err := s.db.ExecContext(ctx, fmt.Sprintf(
			"ALTER TABLE %s.%s\n  %s\nSETTINGS mutations_sync = 0",
			quoteClickHouseIdentifier(s.database),
			quoteClickHouseIdentifier("otel_logs"),
			strings.Join(clauses, ",\n  "),
		)); err != nil {
			return err
		}
	}
	return nil
}

// withRepairLock uses the rule that ClickHouse never runs two queries with the
// same ID at once. The lock is a sleeping query with a fixed ID, so it goes
// away when its owner finishes, dies or hangs, and no lock is left to clean up.
// Query IDs belong to one server: collectors that reach different replicas do
// not exclude each other.
func (s clickHouseMaterializedColumnsStore) withRepairLock(
	ctx context.Context,
	run func(context.Context) error,
) error {
	queryID := "clicksec-materialize-columns-" + s.database
	deadline := time.Now().Add(repairLockWait)
	for {
		release, err := s.tryRepairLock(ctx, queryID)
		if err == nil {
			defer release()
			// Stop before the lock can end by itself.
			ctx, cancel := context.WithTimeout(ctx, repairLockLifetime/2)
			defer cancel()
			return run(ctx)
		}
		var exception *clickhouse.Exception
		if !errors.As(err, &exception) || exception.Code != clickHouseQueryIDInUse {
			return fmt.Errorf("take the repair lock: %w", err)
		}
		if time.Now().After(deadline) {
			return errRepairLockBusy
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
}

func (s clickHouseMaterializedColumnsStore) tryRepairLock(
	ctx context.Context,
	queryID string,
) (release func(), err error) {
	token := rand.Text()
	lockCtx, cancel := context.WithCancel(ctx)
	ended := make(chan error, 1)
	go func() {
		_, err := s.db.ExecContext(
			clickhouse.Context(lockCtx, clickhouse.WithQueryID(queryID), clickhouse.WithSettings(clickhouse.Settings{
				"max_block_size": 1,
				"max_threads":    1,
				"cancel_http_readonly_queries_on_client_close": 1,
			})),
			fmt.Sprintf(
				"SELECT sleepEachRow(0.1), '%s' FROM numbers(%d) FORMAT Null",
				token, repairLockLifetime/(100*time.Millisecond),
			),
		)
		ended <- err
	}()
	release = func() {
		cancel()
		<-ended
	}

	// The lock is held once the server lists this very query as running.
	for {
		var running uint64
		err := s.db.QueryRowContext(ctx,
			"SELECT count() FROM system.processes WHERE query_id = ? AND position(query, ?) > 0",
			queryID, token,
		).Scan(&running)
		if err != nil {
			release()
			return nil, err
		}
		if running > 0 {
			return release, nil
		}
		select {
		case err := <-ended:
			cancel()
			if err == nil {
				err = errors.New("the lock query ended early")
			}
			return nil, err
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func (s clickHouseMaterializedColumnsStore) logUnfinishedRepairs(ctx context.Context) error {
	var mutations, parts uint64
	var failure string
	if err := s.db.QueryRowContext(ctx, `
SELECT uniqExact(mutation_id), max(parts_to_do), anyIf(latest_fail_reason, latest_fail_reason != '')
FROM system.mutations
WHERE database = ? AND table = 'otel_logs' AND NOT is_done AND NOT is_killed
  AND position(command, 'MATERIALIZE COLUMN') > 0`, s.database,
	).Scan(&mutations, &parts, &failure); err != nil {
		return err
	}
	if mutations > 0 {
		log.Printf("ClickHouse is writing missing columns into stored log data: %d parts left", parts)
	}
	if failure != "" {
		log.Printf("WARNING: ClickHouse could not write a missing column and keeps trying: %s", failure)
	}
	return nil
}

func quoteClickHouseIdentifier(identifier string) string {
	return "`" + strings.ReplaceAll(identifier, "`", "``") + "`"
}

func quoteClickHouseString(value string) string {
	escaped := strings.ReplaceAll(value, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `'`, `\'`)
	return `'` + escaped + `'`
}
