package clicksecarchive

import (
	"go.opentelemetry.io/collector/pdata/pmetric"
	"testing"
)

func TestStaticMetricTables(t *testing.T) {
	expected := []string{"metrics_gauge_v1", "metrics_sum_v1", "metrics_histogram_v1", "metrics_exponential_histogram_v1", "metrics_summary_v1"}
	for index, family := range []pmetric.MetricType{pmetric.MetricTypeGauge, pmetric.MetricTypeSum, pmetric.MetricTypeHistogram, pmetric.MetricTypeExponentialHistogram, pmetric.MetricTypeSummary} {
		if got := metricArchiveTable(family); got != expected[index] {
			t.Fatalf("static metric table: got %s want %s", got, expected[index])
		}
	}
}
