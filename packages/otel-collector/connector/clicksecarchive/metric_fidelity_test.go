package clicksecarchive

import (
	"strconv"
	"testing"

	"go.opentelemetry.io/collector/pdata/pmetric"
)

// Keep a full-copy reference independent of the bounded one-point writer. This
// proves that an allocation optimization cannot silently change v1 payloads.
func assertReferenceMetricPayload(t *testing.T, input pmetric.Metrics, ordinal int, record Envelope) {
	t.Helper()
	single := pmetric.NewMetrics()
	input.CopyTo(single)
	metric := single.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0)
	index := 0
	keep := func() bool { current := index; index++; return current != ordinal }
	switch metric.Type() {
	case pmetric.MetricTypeGauge:
		metric.Gauge().DataPoints().RemoveIf(func(pmetric.NumberDataPoint) bool { return keep() })
	case pmetric.MetricTypeSum:
		metric.Sum().DataPoints().RemoveIf(func(pmetric.NumberDataPoint) bool { return keep() })
	case pmetric.MetricTypeHistogram:
		metric.Histogram().DataPoints().RemoveIf(func(pmetric.HistogramDataPoint) bool { return keep() })
	case pmetric.MetricTypeExponentialHistogram:
		metric.ExponentialHistogram().DataPoints().RemoveIf(func(pmetric.ExponentialHistogramDataPoint) bool { return keep() })
	case pmetric.MetricTypeSummary:
		metric.Summary().DataPoints().RemoveIf(func(pmetric.SummaryDataPoint) bool { return keep() })
	default:
		t.Fatal("reference metric family is unsupported")
	}
	raw, err := (&pmetric.JSONMarshaler{}).MarshalMetrics(single)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != record.OTLPJSON || digest(string(raw)) != record.PayloadHash {
		t.Fatal("bounded serialization changed the complete typed original")
	}
	expectedID := digest(metricIdentityVersion + "\x00" + record.SignalTable + "\x00" + digest(string(raw)) + "\x00" + strconv.Itoa(ordinal))
	if expectedID != record.EventID {
		t.Fatal("bounded serialization changed the existing v1 identity")
	}
}
