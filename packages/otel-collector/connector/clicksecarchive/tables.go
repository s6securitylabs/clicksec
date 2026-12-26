package clicksecarchive

import "go.opentelemetry.io/collector/pdata/pmetric"

func metricArchiveTable(family pmetric.MetricType) string {
	switch family {
	case pmetric.MetricTypeGauge:
		return "metrics_gauge_v1"
	case pmetric.MetricTypeSum:
		return "metrics_sum_v1"
	case pmetric.MetricTypeHistogram:
		return "metrics_histogram_v1"
	case pmetric.MetricTypeExponentialHistogram:
		return "metrics_exponential_histogram_v1"
	case pmetric.MetricTypeSummary:
		return "metrics_summary_v1"
	default:
		return ""
	}
}
