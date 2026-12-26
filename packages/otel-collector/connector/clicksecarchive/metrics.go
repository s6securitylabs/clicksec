package clicksecarchive

import (
	"errors"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"strconv"
)

func pointCount(metric pmetric.Metric) int {
	switch metric.Type() {
	case pmetric.MetricTypeGauge:
		return metric.Gauge().DataPoints().Len()
	case pmetric.MetricTypeSum:
		return metric.Sum().DataPoints().Len()
	case pmetric.MetricTypeHistogram:
		return metric.Histogram().DataPoints().Len()
	case pmetric.MetricTypeExponentialHistogram:
		return metric.ExponentialHistogram().DataPoints().Len()
	case pmetric.MetricTypeSummary:
		return metric.Summary().DataPoints().Len()
	default:
		return 0
	}
}
func copyMetricPoint(metric, output pmetric.Metric, index int) (pcommon.Map, pcommon.Timestamp, error) {
	output.SetName(metric.Name())
	output.SetDescription(metric.Description())
	output.SetUnit(metric.Unit())
	metric.Metadata().CopyTo(output.Metadata())
	switch metric.Type() {
	case pmetric.MetricTypeGauge:
		point := output.SetEmptyGauge().DataPoints().AppendEmpty()
		metric.Gauge().DataPoints().At(index).CopyTo(point)
		return point.Attributes(), point.Timestamp(), nil
	case pmetric.MetricTypeSum:
		family := output.SetEmptySum()
		family.SetAggregationTemporality(metric.Sum().AggregationTemporality())
		family.SetIsMonotonic(metric.Sum().IsMonotonic())
		point := family.DataPoints().AppendEmpty()
		metric.Sum().DataPoints().At(index).CopyTo(point)
		return point.Attributes(), point.Timestamp(), nil
	case pmetric.MetricTypeHistogram:
		family := output.SetEmptyHistogram()
		family.SetAggregationTemporality(metric.Histogram().AggregationTemporality())
		point := family.DataPoints().AppendEmpty()
		metric.Histogram().DataPoints().At(index).CopyTo(point)
		return point.Attributes(), point.Timestamp(), nil
	case pmetric.MetricTypeExponentialHistogram:
		family := output.SetEmptyExponentialHistogram()
		family.SetAggregationTemporality(metric.ExponentialHistogram().AggregationTemporality())
		point := family.DataPoints().AppendEmpty()
		metric.ExponentialHistogram().DataPoints().At(index).CopyTo(point)
		return point.Attributes(), point.Timestamp(), nil
	case pmetric.MetricTypeSummary:
		point := output.SetEmptySummary().DataPoints().AppendEmpty()
		metric.Summary().DataPoints().At(index).CopyTo(point)
		return point.Attributes(), point.Timestamp(), nil
	default:
		return pcommon.Map{}, 0, errors.New("archive metric family is unsupported")
	}
}
func encodeMetrics(cfg Config, input pmetric.Metrics) ([]Envelope, error) {
	buffer, err := prepareEnvelopes(cfg, input.DataPointCount())
	if err != nil {
		return nil, err
	}
	marshal := &pmetric.JSONMarshaler{}
	occurrences := map[string]uint64{}
	for i := 0; i < input.ResourceMetrics().Len(); i++ {
		resource := input.ResourceMetrics().At(i)
		for j := 0; j < resource.ScopeMetrics().Len(); j++ {
			scope := resource.ScopeMetrics().At(j)
			for k := 0; k < scope.Metrics().Len(); k++ {
				metric := scope.Metrics().At(k)
				if metric.Type() == pmetric.MetricTypeEmpty {
					return nil, errors.New("archive metric family is empty")
				}
				for point := 0; point < pointCount(metric); point++ {
					single := pmetric.NewMetrics()
					r := single.ResourceMetrics().AppendEmpty()
					resource.Resource().CopyTo(r.Resource())
					r.SetSchemaUrl(resource.SchemaUrl())
					s := r.ScopeMetrics().AppendEmpty()
					scope.Scope().CopyTo(s.Scope())
					s.SetSchemaUrl(scope.SchemaUrl())
					m := s.Metrics().AppendEmpty()
					attrs, ts, err := copyMetricPoint(metric, m, point)
					if err != nil {
						return nil, err
					}
					if err = validateOwner(cfg, attrs); err != nil {
						return nil, err
					}
					raw, err := marshal.MarshalMetrics(single)
					if err != nil {
						return nil, err
					}
					table := metricArchiveTable(metric.Type())
					pointHash := digest(string(raw))
					ordinal := occurrences[pointHash]
					occurrences[pointHash]++
					id := digest(metricIdentityVersion + "\x00" + table + "\x00" + pointHash + "\x00" + strconv.FormatUint(ordinal, 10))
					if err = buffer.append(newEnvelope(cfg, "metrics", table, id, metricIdentityVersion, ts, raw, ordinal)); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	return buffer.records, nil
}
