package clicksecarchive

import (
	"encoding/json"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"
)

func TestRecordBoundsPrecedeAllocationCloningAndAttributeValidation(t *testing.T) {
	cfg := owner
	cfg.MaxRecords = 2
	logs := plog.NewLogs()
	logRecords := logs.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	traces := ptrace.NewTraces()
	spans := traces.ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans()
	metrics := pmetric.NewMetrics()
	points := metrics.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty().SetEmptyGauge().DataPoints()
	for i := 0; i < 3; i++ {
		logRecords.AppendEmpty()
		spans.AppendEmpty()
		points.AppendEmpty()
	}
	for signal, encode := range map[string]func() ([]Envelope, error){
		"logs":    func() ([]Envelope, error) { return encodeLogs(cfg, logs) },
		"traces":  func() ([]Envelope, error) { return encodeTraces(cfg, traces) },
		"metrics": func() ([]Envelope, error) { return encodeMetrics(cfg, metrics) },
	} {
		t.Run(signal, func(t *testing.T) {
			records, err := encode()
			if err == nil || !strings.Contains(err.Error(), "record bound") || len(records) != 0 {
				t.Fatal("oversized input traversed records before rejecting count", err)
			}
		})
	}
}

func metricAllocationFixture(count int) pmetric.Metrics {
	data := pmetric.NewMetrics()
	m := data.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	m.SetName("bounded-allocation")
	m.SetDescription("exact typed point")
	m.SetUnit("s")
	m.Metadata().PutStr("metadata", "retained")
	points := m.SetEmptyGauge().DataPoints()
	for i := 0; i < count; i++ {
		point := points.AppendEmpty()
		stamp(point.Attributes(), "clicksec.transport-id.v0")
		point.SetIntValue(9007199254740993)
	}
	return data
}

func TestMetricPointSerializationAllocationIsLinear(t *testing.T) {
	measure := func(count int) float64 {
		input := metricAllocationFixture(count)
		return testing.AllocsPerRun(2, func() {
			records, err := encodeMetrics(owner, input)
			if err != nil || len(records) != count {
				panic("bounded metric fixture failed")
			}
		})
	}
	small, large := measure(16), measure(64)
	t.Logf("allocations: 16 points=%.0f, 64 points=%.0f", small, large)
	if large > small*6 {
		t.Fatalf("fourfold point count caused superlinear allocations: small=%.0f large=%.0f", small, large)
	}
}

func TestByteBoundsStopBeforeLaterRecordsWithoutPartialDelivery(t *testing.T) {
	input := plog.NewLogs()
	records := input.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	first := records.AppendEmpty()
	stamp(first.Attributes(), "clicksec.transport-id.v0")
	first.Body().SetStr("bounded payload")
	encoded, err := encodeLogs(owner, input)
	if err != nil {
		t.Fatal(err)
	}
	message, err := json.Marshal(encoded[0])
	if err != nil {
		t.Fatal(err)
	}
	first.CopyTo(records.AppendEmpty())
	records.AppendEmpty() // Invalid later owner must never be traversed.
	cfg := owner
	cfg.MaxBytes = len(message) + 1
	result, err := encodeLogs(cfg, input)
	if err == nil || !strings.Contains(err.Error(), "byte bound") || len(result) != 0 {
		t.Fatal("byte bound allowed later traversal or partial delivery", err)
	}
	cfg.MaxBytes = 0
	cfg.MaxRecordBytes = 1
	result, err = encodeLogs(cfg, input)
	if err == nil || !strings.Contains(err.Error(), "message bound") || len(result) != 0 {
		t.Fatal("message bound allowed later traversal or partial delivery", err)
	}
}
