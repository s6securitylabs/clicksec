// Package corelogidentity stamps stateless, complete log identities only in
// the verified single-node core writer pipeline. It has no storage or network IO.
package corelogidentity

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"hash"
	"math"
	"regexp"
	"sort"

	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/processor"
)

// Version is deliberately distinct from the frozen transport-v0 and event-v1
// contracts. Never relabel an old queued row or change those contracts' frames.
const Version = "clicksec.core-log-id.v1"

var reservedKeys = []string{"clicksec.event_id", "clicksec.event_id_version", "clicksec.team_id", "clicksec.pipeline_id", "clicksec.source_name", "clicksec.replay_command_id"}
var teamPattern = regexp.MustCompile(`^[a-f0-9]{24}$`)

type Config struct {
	TeamID     string `mapstructure:"team_id"`
	PipelineID string `mapstructure:"pipeline_id"`
	SourceName string `mapstructure:"source_name"`
}

func (c *Config) Validate() error {
	if !teamPattern.MatchString(c.TeamID) || c.PipelineID != "clicksec-baseline-"+c.TeamID || c.SourceName != "baseline" {
		return errors.New("core log identity requires its verified baseline domain")
	}
	return nil
}

type logProcessor struct {
	component.StartFunc
	component.ShutdownFunc
	consumer.Logs
}

func NewFactory() processor.Factory {
	return processor.NewFactory(component.MustNewType("clicksec_core_log_identity"), func() component.Config { return &Config{} }, processor.WithLogs(createLogs, component.StabilityLevelAlpha))
}
func createLogs(_ context.Context, _ processor.Settings, cfg component.Config, next consumer.Logs) (processor.Logs, error) {
	c := *cfg.(*Config)
	if err := c.Validate(); err != nil {
		return nil, err
	}
	logs, err := consumer.NewLogs(func(ctx context.Context, ld plog.Logs) error { stamp(ld, c); return next.ConsumeLogs(ctx, ld) }, consumer.WithCapabilities(consumer.Capabilities{MutatesData: true}))
	if err != nil {
		return nil, err
	}
	return &logProcessor{Logs: logs}, nil
}

// The frame is a version/domain prefix followed by typed, length-delimited
// retained fields. Integers and IEEE doubles never pass through JSON. All NaN
// payloads canonicalize; infinities, bytes, empty values and list order survive.
// Maps sort UTF-8 keys recursively. SHA256.Write cannot fail.
type encoder struct{ h hash.Hash }

func (e encoder) raw(b []byte)    { _, _ = e.h.Write(b) }
func (e encoder) tag(b byte)      { e.raw([]byte{b}) }
func (e encoder) uint(n uint64)   { var b [8]byte; binary.BigEndian.PutUint64(b[:], n); e.raw(b[:]) }
func (e encoder) bytes(b []byte)  { e.tag('b'); e.uint(uint64(len(b))); e.raw(b) }
func (e encoder) str(s string)    { e.tag('s'); e.uint(uint64(len(s))); _, _ = e.h.Write([]byte(s)) }
func (e encoder) number(n uint64) { e.tag('u'); e.uint(n) }
func (e encoder) attributes(m pcommon.Map) {
	e.tag('m')
	e.uint(uint64(m.Len()))
	pairs := make([]struct {
		key   string
		value pcommon.Value
	}, 0, m.Len())
	m.Range(func(k string, v pcommon.Value) bool {
		pairs = append(pairs, struct {
			key   string
			value pcommon.Value
		}{k, v})
		return true
	})
	// Preserve all repeated-key values and their relative order. The native
	// exporter can retain the last value; re-looking up a key would alias it
	// with the first value and could let different retained content collide.
	sort.SliceStable(pairs, func(i, j int) bool { return pairs[i].key < pairs[j].key })
	for _, pair := range pairs {
		e.str(pair.key)
		e.value(pair.value)
	}

}
func (e encoder) value(v pcommon.Value) {
	switch v.Type() {
	case pcommon.ValueTypeEmpty:
		e.tag('e')
	case pcommon.ValueTypeStr:
		e.str(v.Str())
	case pcommon.ValueTypeBool:
		e.tag('?')
		if v.Bool() {
			e.tag(1)
		} else {
			e.tag(0)
		}
	case pcommon.ValueTypeInt:
		e.tag('i')
		e.uint(uint64(v.Int()))
	case pcommon.ValueTypeDouble:
		e.tag('d')
		bits := math.Float64bits(v.Double())
		if math.IsNaN(v.Double()) {
			bits = 0x7ff8000000000000
		}
		e.uint(bits)
	case pcommon.ValueTypeBytes:
		e.bytes(v.Bytes().AsRaw())
	case pcommon.ValueTypeMap:
		e.attributes(v.Map())
	case pcommon.ValueTypeSlice:
		e.tag('a')
		a := v.Slice()
		e.uint(uint64(a.Len()))
		for i := 0; i < a.Len(); i++ {
			e.value(a.At(i))
		}
	}
}
func sanitize(m pcommon.Map) {
	m.RemoveIf(func(k string, _ pcommon.Value) bool {
		for _, key := range reservedKeys {
			if k == key {
				return true
			}
		}
		return false
	})
}
func stamp(ld plog.Logs, c Config) {
	// Preserve producer times, including absent zero values. The pinned native
	// exporter uses observed time when event time is zero, and zero otherwise.
	for _, r := range ld.ResourceLogs().All() {
		sanitize(r.Resource().Attributes())
		for _, s := range r.ScopeLogs().All() {
			sanitize(s.Scope().Attributes())
			for _, l := range s.LogRecords().All() {
				sanitize(l.Attributes())

				h := sha256.New()
				e := encoder{h: h}
				e.raw([]byte(Version + "\x00"))
				e.str(c.TeamID)
				e.str(c.PipelineID)
				e.str("logs")
				e.str("otel")
				e.str(c.SourceName)
				e.number(uint64(l.Timestamp()))
				e.number(uint64(l.ObservedTimestamp()))
				traceID := l.TraceID()
				spanID := l.SpanID()
				e.bytes(traceID[:])
				e.bytes(spanID[:])
				e.number(uint64(l.Flags()))
				e.number(uint64(l.SeverityNumber()))
				e.str(l.SeverityText())
				e.value(l.Body())
				e.str(r.SchemaUrl())
				e.attributes(r.Resource().Attributes())
				e.str(s.SchemaUrl())
				e.str(s.Scope().Name())
				e.str(s.Scope().Version())
				e.attributes(s.Scope().Attributes())
				e.attributes(l.Attributes())
				e.str(l.EventName())
				a := l.Attributes()
				a.PutStr("clicksec.event_id", hex.EncodeToString(h.Sum(nil)))
				a.PutStr("clicksec.event_id_version", Version)
				a.PutStr("clicksec.team_id", c.TeamID)
				a.PutStr("clicksec.pipeline_id", c.PipelineID)
				a.PutStr("clicksec.source_name", c.SourceName)
			}
		}
	}
}
