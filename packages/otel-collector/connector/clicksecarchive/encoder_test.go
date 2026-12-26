package clicksecarchive

import (
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"
	"reflect"
	"strings"
	"testing"
)

var owner = Config{TeamID: "64b000000000000000000001", PipelineID: "64b000000000000000000002"}

func stamp(attrs pcommon.Map, version string) {
	attrs.PutStr("clicksec.team_id", owner.TeamID)
	attrs.PutStr("clicksec.pipeline_id", owner.PipelineID)
	attrs.PutStr("clicksec.event_id", strings.Repeat("a", 64))
	attrs.PutStr("clicksec.event_id_version", version)
}
func TestLogsPreserveTypedOriginalAndRefuseForgedOwner(t *testing.T) {
	data := plog.NewLogs()
	r := data.ResourceLogs().AppendEmpty()
	r.Resource().Attributes().PutStr("service.name", "archive")
	s := r.ScopeLogs().AppendEmpty()
	s.Scope().SetName("scope")
	l := s.LogRecords().AppendEmpty()
	stamp(l.Attributes(), "clicksec.event-id.v1")
	l.SetTimestamp(pcommon.Timestamp(1790000000123456789))
	l.Body().SetEmptyBytes().FromRaw([]byte{0, 255, 1})
	l.SetFlags(plog.LogRecordFlags(257))
	raw, _ := (&plog.JSONMarshaler{}).MarshalLogs(data)
	records, err := encodeLogs(owner, data)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 {
		t.Fatal("lost record")
	}
	if records[0].IdentityVersion != "clicksec.event-id.v1" || records[0].TimeUnixNano != "1790000000123456789" {
		t.Fatal(records[0])
	}
	decoded, err := (&plog.JSONUnmarshaler{}).UnmarshalLogs([]byte(records[0].OTLPJSON))
	if err != nil {
		t.Fatal(err)
	}
	again, _ := (&plog.JSONMarshaler{}).MarshalLogs(decoded)
	if string(raw) != string(again) {
		t.Fatalf("payload changed %s %s", raw, again)
	}
	l.Attributes().PutStr("clicksec.team_id", "foreign")
	if _, err = encodeLogs(owner, data); err == nil {
		t.Fatal("accepted foreign owner")
	}
}
func TestTracesRetainTransportVersionEventsAndLinks(t *testing.T) {
	data := ptrace.NewTraces()
	r := data.ResourceSpans().AppendEmpty()
	s := r.ScopeSpans().AppendEmpty()
	span := s.Spans().AppendEmpty()
	stamp(span.Attributes(), "clicksec.transport-id.v0")
	span.SetName("native")
	span.SetStartTimestamp(pcommon.Timestamp(1790000000123456789))
	span.SetEndTimestamp(pcommon.Timestamp(1790000000123456799))
	span.Events().AppendEmpty().SetName("exception")
	span.Links().AppendEmpty().Attributes().PutStr("link", "retained")
	raw, _ := (&ptrace.JSONMarshaler{}).MarshalTraces(data)
	records, err := encodeTraces(owner, data)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || records[0].IdentityVersion != "clicksec.transport-id.v0" {
		t.Fatal(records)
	}
	decoded, err := (&ptrace.JSONUnmarshaler{}).UnmarshalTraces([]byte(records[0].OTLPJSON))
	if err != nil {
		t.Fatal(err)
	}
	again, _ := (&ptrace.JSONMarshaler{}).MarshalTraces(decoded)
	if string(raw) != string(again) {
		t.Fatal("events or links changed")
	}
}
func TestEventTimeAndDayPreserveUnsignedNanosecondsWithoutSignedWrap(t *testing.T) {
	data := plog.NewLogs()
	record := data.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	stamp(record.Attributes(), "clicksec.transport-id.v0")
	record.SetTimestamp(pcommon.Timestamp(18446744073709551615))
	encoded, err := encodeLogs(owner, data)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) != 1 || encoded[0].EventTime != "2554-07-21T23:34:33.709551615Z" || encoded[0].EventDay != "2554-07-21" || encoded[0].TimeUnixNano != "18446744073709551615" {
		t.Fatal("unsigned timestamp or partition day changed", encoded)
	}
}
func TestMetricFamiliesTypedValuesAndMultiplicityStayOutsideLabels(t *testing.T) {
	payloads := []string{
		`"gauge":{"dataPoints":[{"timeUnixNano":"1790000000123456789","asInt":"9007199254740993","flags":1}]}`,
		`"sum":{"aggregationTemporality":2,"isMonotonic":true,"dataPoints":[{"timeUnixNano":"1790000000123456789","asInt":"9007199254740993"}]}`,
		`"histogram":{"aggregationTemporality":2,"dataPoints":[{"timeUnixNano":"1790000000123456789","count":"9007199254740993","sum":2.5,"bucketCounts":["9007199254740992","1"],"explicitBounds":[2.5],"min":1,"max":4}]}`,
		`"exponentialHistogram":{"aggregationTemporality":2,"dataPoints":[{"timeUnixNano":"1790000000123456789","count":"9007199254740993","sum":2.5,"scale":-2,"zeroCount":"1","positive":{"offset":-4,"bucketCounts":["9007199254740992"]},"negative":{"offset":2,"bucketCounts":["0"]},"min":1,"max":4,"zeroThreshold":0.1}]}`,
		`"summary":{"dataPoints":[{"timeUnixNano":"1790000000123456789","count":"9007199254740993","sum":2.5,"quantileValues":[{"quantile":0.99,"value":4}]}]}`,
	}
	for _, payload := range payloads {
		t.Run(strings.Split(payload, ":")[0], func(t *testing.T) {
			input := `{"resourceMetrics":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"typed"}}]},"scopeMetrics":[{"scope":{"name":"scope"},"metrics":[{"name":"fixture","unit":"s",` + payload + `}]}]}]}`
			data, err := (&pmetric.JSONUnmarshaler{}).UnmarshalMetrics([]byte(input))
			if err != nil {
				t.Fatal(err)
			}
			metric := data.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0)
			resource := data.ResourceMetrics().At(0)
			resource.SetSchemaUrl("https://fixture.invalid/resource-schema")
			resource.Resource().SetDroppedAttributesCount(3)
			resource.Resource().Attributes().PutEmptyBytes("typed-bytes").FromRaw([]byte{0, 255})
			scope := resource.ScopeMetrics().At(0)
			scope.SetSchemaUrl("https://fixture.invalid/scope-schema")
			scope.Scope().SetVersion("scope-version")
			scope.Scope().SetDroppedAttributesCount(4)
			metric.SetDescription("complete original metadata")
			metric.Metadata().PutStr("metadata", "retained")
			duplicateAndStamp(metric)
			before, _ := (&pmetric.JSONMarshaler{}).MarshalMetrics(data)
			records, err := encodeMetrics(owner, data)
			if err != nil {
				t.Fatal(err)
			}
			if len(records) != 2 || records[0].EventID == records[1].EventID || records[0].DuplicateOrdinal != 0 || records[1].DuplicateOrdinal != 1 {
				t.Fatal("metric duplicate multiplicity lost", records)
			}
			after, _ := (&pmetric.JSONMarshaler{}).MarshalMetrics(data)
			if string(before) != string(after) {
				t.Fatal("input metric labels mutated")
			}
			retry, _ := encodeMetrics(owner, data)
			if !reflect.DeepEqual(records, retry) {
				t.Fatal("retry encoding changed")
			}
			for ordinal, record := range records {
				assertReferenceMetricPayload(t, data, ordinal, record)
				decoded, err := (&pmetric.JSONUnmarshaler{}).UnmarshalMetrics([]byte(record.OTLPJSON))
				if err != nil {
					t.Fatal(err)
				}
				if decoded.DataPointCount() != 1 || record.IdentityVersion != "clicksec.otlp-archive-point.v1" {
					t.Fatal("point type or version lost")
				}
				if !strings.Contains(record.OTLPJSON, "9007199254740993") {
					t.Fatal("UInt64 lost")
				}
			}
		})
	}
}
func duplicateAndStamp(m pmetric.Metric) {
	switch m.Type() {
	case pmetric.MetricTypeGauge:
		p := m.Gauge().DataPoints()
		stamp(p.At(0).Attributes(), "clicksec.transport-id.v0")
		p.At(0).CopyTo(p.AppendEmpty())
	case pmetric.MetricTypeSum:
		p := m.Sum().DataPoints()
		stamp(p.At(0).Attributes(), "clicksec.transport-id.v0")
		p.At(0).CopyTo(p.AppendEmpty())
	case pmetric.MetricTypeHistogram:
		p := m.Histogram().DataPoints()
		stamp(p.At(0).Attributes(), "clicksec.transport-id.v0")
		p.At(0).CopyTo(p.AppendEmpty())
	case pmetric.MetricTypeExponentialHistogram:
		p := m.ExponentialHistogram().DataPoints()
		stamp(p.At(0).Attributes(), "clicksec.transport-id.v0")
		p.At(0).CopyTo(p.AppendEmpty())
	case pmetric.MetricTypeSummary:
		p := m.Summary().DataPoints()
		stamp(p.At(0).Attributes(), "clicksec.transport-id.v0")
		p.At(0).CopyTo(p.AppendEmpty())
	}
}
