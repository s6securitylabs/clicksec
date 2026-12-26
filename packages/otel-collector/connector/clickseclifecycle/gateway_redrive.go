package clickseclifecycle

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"
)

// Keep receipts after raw delivery completes. Once full, refuse new commands
// rather than silently losing idempotence or audit evidence.
const maxRedriveReceipts = 10000

type redrivePreconditionError struct {
	code   string
	detail string
}

func (value *redrivePreconditionError) Error() string { return value.detail }

func refuseRedrive(code, detail string) error {
	return &redrivePreconditionError{code: code, detail: detail}
}

func validRedriveCommand(command RedriveCommand) bool {
	return digestPattern.MatchString(command.CommandID) &&
		command.Owner.TeamID != "" && command.Owner.PipelineID != "" &&
		command.Owner.GatewayID != "" && command.Owner.Incarnation != "" &&
		command.Sequence > 0 && digestPattern.MatchString(command.EventID) &&
		ownerPattern.MatchString(command.Sink) && command.ExpectedAttempts > 0 &&
		objectIDPattern.MatchString(command.ActorUserID) &&
		command.Reason == strings.TrimSpace(command.Reason) &&
		len(command.Reason) > 0 && len(command.Reason) <= 512
}

func redriveReceipt(command RedriveCommand, failure deliveryFailure) RedriveReceipt {
	return RedriveReceipt{
		RedriveCommand:          command,
		PriorRetryAfterUnixNano: failure.RedrivePriorRetryAfterUnixNano,
		DurableAtUnixNano:       failure.RedriveAtUnixNano,
	}
}

// RedriveFailure makes one exact failed destination due without retiring its
// raw event or changing its failure count. A repeated command returns its
// durable receipt and cannot shorten the backoff of a later failed attempt.
func (g *Gateway) RedriveFailure(ctx context.Context, command RedriveCommand, at time.Time) (RedriveReceipt, error) {
	if !validRedriveCommand(command) || at.IsZero() {
		return RedriveReceipt{}, errors.New("invalid redrive command")
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if command.Owner != g.state.Owner || !slices.Contains(g.requiredSinks, command.Sink) {
		return RedriveReceipt{}, refuseRedrive("owner_or_destination", "redrive owner or destination mismatch")
	}
	if prior, found := g.state.RedriveReceipts[command.CommandID]; found {
		if prior.RedriveCommand != command {
			return RedriveReceipt{}, refuseRedrive("command_conflict", "redrive command conflicts with durable receipt")
		}
		return prior, nil
	}
	if len(g.state.RedriveReceipts) >= maxRedriveReceipts {
		return RedriveReceipt{}, refuseRedrive("receipt_capacity", "redrive receipt capacity reached")
	}
	for index, item := range g.state.Events {
		if item.Sequence != command.Sequence {
			continue
		}
		if item.EventID != command.EventID || !item.requires(command.Sink) || item.Terminal[command.Sink] {
			return RedriveReceipt{}, refuseRedrive("event_or_terminal", "redrive event identity or terminal state mismatch")
		}
		failure, found := item.Failures[command.Sink]
		if !found {
			return RedriveReceipt{}, refuseRedrive("no_failure", "redrive destination has no durable failure")
		}
		if failure.Attempts != command.ExpectedAttempts || failure.RetryAfterUnixNano <= at.UnixNano() ||
			at.UnixNano() < failure.LastFailedUnixNano {
			return RedriveReceipt{}, refuseRedrive("failure_changed", "redrive failure evidence changed or is already due")
		}
		next := cloneState(g.state)
		updated := next.Events[index].Failures[command.Sink]
		updated.RedriveCommandID = command.CommandID
		updated.RedriveAtUnixNano = at.UnixNano()
		updated.RedriveAttempts = command.ExpectedAttempts
		updated.RedriveActorUserID = command.ActorUserID
		updated.RedriveReason = command.Reason
		updated.RedrivePriorRetryAfterUnixNano = failure.RetryAfterUnixNano
		updated.RetryAfterUnixNano = 0
		next.Events[index].Failures[command.Sink] = updated
		receipt := redriveReceipt(command, updated)
		next.RedriveReceipts[command.CommandID] = receipt
		// A v1/v2 Collector would erase redrive metadata on its next state write.
		next.Version = max(next.Version, 3)
		if err := g.store.Commit(ctx, next); err != nil {
			return RedriveReceipt{}, err
		}
		g.state = next
		return receipt, nil
	}
	return RedriveReceipt{}, refuseRedrive("sequence_missing", "redrive event sequence not found")
}
