package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
)

// Alert rules pick logs by the time they arrived. The seed adds an index on
// that time, which ClickHouse fills only for new data. The functions here
// prepare the logs that are already stored, in the background and only if it
// is needed. See docs/clicksec/alert-arrival-time.md.

const (
	arrivalColumn = "__clicksec_ingest_version"
	arrivalIndex  = "idx_clicksec_arrival"
)

type arrivalIndexStore struct {
	clickHouseMaterializedColumnsStore
}

func (s arrivalIndexStore) table() string {
	return quoteClickHouseIdentifier(s.database) + "." + quoteClickHouseIdentifier("otel_logs")
}

// commands returns what still has to be asked of ClickHouse.
func (s arrivalIndexStore) commands(ctx context.Context) ([]string, error) {
	// Read the mutations first, for the same reason as missingColumns.
	unfinished, err := s.unfinishedCommands(ctx)
	if err != nil {
		return nil, err
	}
	pending := func(prefix string) bool {
		for command := range unfinished {
			if strings.HasPrefix(command, prefix) {
				return true
			}
		}
		return false
	}

	var commands []string
	// A part from before the column was added has no arrival time. ClickHouse
	// would make one up whenever it reads or merges the part, and the logs would
	// look new. Use the time written in the log instead. Only these parts can
	// hold a value later than now, so only they are rewritten.
	missing, err := s.missingColumns(ctx, []string{arrivalColumn})
	if err != nil {
		return nil, err
	}
	if len(missing) > 0 && !pending("UPDATE "+arrivalColumn) {
		var now uint64
		if err := s.db.QueryRowContext(ctx, "SELECT toUInt64(toUnixTimestamp64Nano(now64(9)))").Scan(&now); err != nil {
			return nil, err
		}
		commands = append(commands, fmt.Sprintf(
			"UPDATE %s = toUInt64(greatest(toUnixTimestamp64Nano(Timestamp), 1)) WHERE %s >= %d",
			arrivalColumn, arrivalColumn, now,
		))
	}

	// No log arrived before 1. So the only rows ClickHouse would read for this
	// question are those in parts without the index. It can also skip whole
	// parts through its own statistics, which says nothing about the index.
	var pruning uint64
	if err := s.db.QueryRowContext(ctx,
		"SELECT count() FROM system.settings WHERE name = 'use_statistics_for_part_pruning'",
	).Scan(&pruning); err != nil {
		return nil, err
	}
	settings := ""
	if pruning > 0 {
		settings = " SETTINGS use_statistics_for_part_pruning = 0"
	}
	rows, err := s.db.QueryContext(ctx, fmt.Sprintf(
		"SELECT rows FROM (EXPLAIN ESTIMATE SELECT sum(%s) FROM %s WHERE %s < 1)%s",
		arrivalColumn, s.table(), arrivalColumn, settings,
	))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var withoutIndex uint64
	for rows.Next() {
		var count uint64
		if err := rows.Scan(&count); err != nil {
			return nil, err
		}
		withoutIndex += count
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if withoutIndex > 0 && !pending("MATERIALIZE INDEX "+arrivalIndex) {
		commands = append(commands, "MATERIALIZE INDEX "+arrivalIndex)
	}
	return commands, nil
}

func ensureArrivalIndex(ctx context.Context, store arrivalIndexStore) error {
	commands, err := store.commands(ctx)
	if err != nil {
		return fmt.Errorf("inspect the arrival index: %w", err)
	}
	if len(commands) == 0 {
		return nil
	}
	err = store.withRepairLock(ctx, func(ctx context.Context) error {
		// Another collector may have asked for the work since the first look.
		commands, err := store.commands(ctx)
		if err != nil {
			return fmt.Errorf("inspect the arrival index again: %w", err)
		}
		// One statement for each command: they run in this order.
		for _, command := range commands {
			if _, err := store.db.ExecContext(ctx, fmt.Sprintf(
				"ALTER TABLE %s %s SETTINGS mutations_sync = 0", store.table(), command,
			)); err != nil {
				return fmt.Errorf("prepare stored logs for the arrival index: %w", err)
			}
			log.Printf("Asked ClickHouse to prepare stored logs for alerts by arrival time: %s", command)
		}
		return nil
	})
	if errors.Is(err, errRepairLockBusy) {
		log.Printf("WARNING: %v", err)
		return nil
	}
	return err
}
