package clickseclifecycle

import (
	"context"
	"errors"
	"fmt"
	"time"

	"go.opentelemetry.io/collector/consumer/consumererror"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
	"go.opentelemetry.io/otel/attribute"
	otelcodes "go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var errDurablePayload = errors.New("decode durable lifecycle event")
var errTerminalCommit = errors.New("persist lifecycle terminal result")

func oneLog(resource plog.ResourceLogs, scope plog.ScopeLogs, record plog.LogRecord) plog.Logs {
	logs := plog.NewLogs()
	resourceOut := logs.ResourceLogs().AppendEmpty()
	resource.Resource().CopyTo(resourceOut.Resource())
	resourceOut.SetSchemaUrl(resource.SchemaUrl())
	scopeOut := resourceOut.ScopeLogs().AppendEmpty()
	scope.Scope().CopyTo(scopeOut.Scope())
	scopeOut.SetSchemaUrl(scope.SchemaUrl())
	record.CopyTo(scopeOut.LogRecords().AppendEmpty())
	return logs
}

func removeReplayMarkers(logs plog.Logs) {
	for i := 0; i < logs.ResourceLogs().Len(); i++ {
		resource := logs.ResourceLogs().At(i)
		for j := 0; j < resource.ScopeLogs().Len(); j++ {
			records := resource.ScopeLogs().At(j).LogRecords()
			for k := 0; k < records.Len(); k++ {
				records.At(k).Attributes().RemoveIf(func(key string, _ pcommon.Value) bool {
					return key == "clicksec.replay_command_id"
				})
			}
		}
	}
}

func rebindDurableLogIdentity(logs plog.Logs, eventID, teamID, pipelineID string) error {
	if !digestPattern.MatchString(eventID) || logs.LogRecordCount() != 1 || logs.ResourceLogs().Len() != 1 || logs.ResourceLogs().At(0).ScopeLogs().Len() != 1 {
		return consumererror.NewPermanent(fmt.Errorf("%w: expected one owned log record", errDurablePayload))
	}
	resource := logs.ResourceLogs().At(0)
	scope := resource.ScopeLogs().At(0)
	record := scope.LogRecords().At(0)
	attributes := record.Attributes()
	// Older durable anchors may contain repeated caller-owned identity fields.
	// Rebind only the decoded delivery copy; retries still compare the original raw.
	attributes.RemoveIf(func(key string, _ pcommon.Value) bool {
		return reservedRecordAttribute(key)
	})
	canonicalID, canonicalErr := canonicalLogEventID(teamID, pipelineID, resource, scope, record)
	// A sender may also put our reserved names on the resource or scope, for
	// example another team's ID. Remove them from the delivered copy only: the
	// identity above has always covered them, so removing them any earlier
	// would change it.
	for _, outer := range []pcommon.Map{resource.Resource().Attributes(), scope.Scope().Attributes(), attributes} {
		outer.RemoveIf(func(key string, _ pcommon.Value) bool {
			return reservedRecordAttribute(key) || key == "clicksec.source_name"
		})
	}
	attributes.PutStr("clicksec.event_id", eventID)
	attributes.PutStr("clicksec.team_id", teamID)
	attributes.PutStr("clicksec.pipeline_id", pipelineID)
	// A pre-versioned anchor may use another identity algorithm. Do not claim
	// the current version unless its durable ID matches the current canonical ID.
	if canonicalErr == nil && canonicalID == eventID {
		attributes.PutStr("clicksec.event_id_version", eventIDVersion)
	}
	return nil
}

// ConsumeLogs acknowledges durable raw admission, not remote delivery. Keeping
// network waits out of ingress lets upstream receivers stop before this
// connector, as required by the Collector's topological shutdown order.
//
// A record that can never be saved is refused on its own: the rest of its batch
// is still saved, and the sender is told not to retry. A fault that may pass,
// such as full storage, stops the batch and asks the sender to retry all of it.
func (c *logsConnector) ConsumeLogs(ctx context.Context, logs plog.Logs) error {
	c.operationMu.RLock()
	defer c.operationMu.RUnlock()
	if c.gateway == nil || c.stopped {
		return errors.New("lifecycle connector is not started")
	}
	if err := c.initializeDeliveryTargets(); err != nil {
		return err
	}
	refused := 0
	for i := 0; i < logs.ResourceLogs().Len(); i++ {
		resource := logs.ResourceLogs().At(i)
		for j := 0; j < resource.ScopeLogs().Len(); j++ {
			scope := resource.ScopeLogs().At(j)
			for k := 0; k < scope.LogRecords().Len(); k++ {
				record := scope.LogRecords().At(k)
				identity, err := canonicalLogEventID(c.config.TeamID, c.config.PipelineID, resource, scope, record)
				if errors.Is(err, errIdentityDomain) {
					return fmt.Errorf("lifecycle connector event identity: %w", err)
				}
				if err != nil {
					refused++
					continue
				}
				single := oneLog(resource, scope, record)
				// Input may be read-only and shared with other pipeline consumers.
				// Stamp only our private durable copy before destination fan-out.
				attributes := single.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes()
				attributes.PutStr("clicksec.event_id", identity)
				attributes.PutStr("clicksec.event_id_version", eventIDVersion)
				attributes.PutStr("clicksec.team_id", c.config.TeamID)
				attributes.PutStr("clicksec.pipeline_id", c.config.PipelineID)
				single.ResourceLogs().At(0).Resource().Attributes().Remove("clicksec.pipeline_id")
				single.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes().Remove("clicksec.pipeline_id")
				// Only the application's direct replay writer can stamp a replay
				// command. Ingress metadata must never satisfy its receipt lookup.
				removeReplayMarkers(single)
				if err := normalizeLogMaps(single); err != nil {
					refused++
					continue
				}
				raw, err := plogotlp.NewExportRequestFromLogs(single).MarshalProto()
				if err != nil {
					refused++
					continue
				}
				sinks := append([]string{}, c.config.Sinks...)
				if c.config.Routes != nil {
					sinks = selectSinks(c.config.Routes, resource, record)
				}
				accepted, err := c.gateway.AcceptDurable(ctx, Event{EventID: identity, RawOTLP: raw, Sinks: sinks})
				if err != nil {
					return err
				}
				if accepted.Epoch != EpochHeld {
					c.notifyDelivery()
				}
			}
		}
	}
	if refused == 0 {
		return nil
	}
	total := logs.LogRecordCount()
	if c.settings.Logger != nil {
		c.settings.Logger.Warn("refused log records that cannot be saved",
			zap.Int("refused", refused), zap.Int("saved", total-refused))
	}
	// OTLP asks for 400 / InvalidArgument when the data itself is at fault.
	return consumererror.NewPermanent(status.Errorf(codes.InvalidArgument,
		"refused %d of %d log records: repeated attribute keys or values that cannot be encoded; the others were saved, do not retry", refused, total))
}

func (c *logsConnector) deliver(ctx context.Context, event Event, target *deliveryTarget) error {
	request := plogotlp.NewExportRequest()
	if err := request.UnmarshalProto(event.RawOTLP); err != nil {
		return consumererror.NewPermanent(errDurablePayload)
	}
	// Old durable anchors may predate ingress sanitation. Keep their raw bytes
	// for retry equivalence; bind delivery metadata to the durable obligation.
	if err := rebindDurableLogIdentity(request.Logs(), event.EventID, c.config.TeamID, c.config.PipelineID); err != nil {
		return err
	}
	if err := target.next.ConsumeLogs(ctx, request.Logs()); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := c.gateway.MarkTerminal(ctx, event.Sequence, target.sinks); err != nil {
		return fmt.Errorf("%w: %w", errTerminalCommit, err)
	}
	return nil
}

func (c *logsConnector) recoverTarget(ctx context.Context, target *deliveryTarget) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if c.deliveryContext != nil {
		stop := context.AfterFunc(c.deliveryContext, cancel)
		defer stop()
	}
	// Commands and the destination's worker share its drain; an acknowledged
	// sink must not be replayed by an overlapping caller with an old snapshot.
	target.mu.Lock()
	defer target.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	through := c.gateway.PendingBoundary()
	event, found := c.gateway.NextDuePending(target.sinks, 0, through, time.Now())
	if !found {
		if c.gateway.HasDeferredFailures(target.sinks, through, time.Now()) {
			return consumererror.NewPermanent(errDeferredPermanentDelivery)
		}
		return nil
	}
	var span trace.Span
	if c.settings.TracerProvider != nil {
		ctx, span = c.settings.TracerProvider.Tracer("clicksec_lifecycle").Start(ctx, "clicksec.lifecycle.recover",
			trace.WithAttributes(
				attribute.String("hyperdx.team.id", c.config.TeamID),
				attribute.String("clicksec.pipeline.id", c.config.PipelineID),
				attribute.String("clicksec.gateway.id", c.config.GatewayID),
				attribute.String("clicksec.destination.id", target.name),
			))
		defer span.End()
	}
	var permanent error
	for found {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := c.deliver(ctx, event, target); err != nil {
			if span != nil {
				span.SetStatus(otelcodes.Error, "delivery remains pending")
			}
			if !consumererror.IsPermanent(err) {
				return err
			}
			if err := c.gateway.MarkPermanentFailure(ctx, event.Sequence, target.sinks, recoveryFailureReason(err), time.Now()); err != nil {
				return err
			}
			// Keep the rejected raw obligation, but do not let a corrupt or
			// permanently rejected record prevent later valid records delivering.
			if permanent == nil {
				permanent = err
			}
		}
		event, found = c.gateway.NextDuePending(target.sinks, event.Sequence, through, time.Now())
	}
	if permanent == nil && c.gateway.HasDeferredFailures(target.sinks, through, time.Now()) {
		return consumererror.NewPermanent(errDeferredPermanentDelivery)
	}
	return permanent
}
