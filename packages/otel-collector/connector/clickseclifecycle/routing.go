package clickseclifecycle

import (
	"errors"
	"regexp"
	"slices"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
)

// Routing is evaluated on raw input before revision transforms. These are data
// predicates, never an executable expression or user-supplied regular expression.
type RouteCondition struct {
	Scope     string   `mapstructure:"scope"`
	Attribute string   `mapstructure:"attribute"`
	Values    []string `mapstructure:"values"`
}
type Route struct {
	Sink string          `mapstructure:"sink"`
	When *RouteCondition `mapstructure:"when"`
	Stop bool            `mapstructure:"stop"`
}

var routeKey = regexp.MustCompile(`^[A-Za-z_$][A-Za-z0-9_.$:{}-]{0,127}$`)
var routeValue = regexp.MustCompile(`^[A-Za-z0-9 _.:/@+=,${}-]{1,256}$`)

func validateRoutes(routes []Route, sinks []string) error {
	if len(routes) > 8 {
		return errors.New("route limit exceeded")
	}
	for _, route := range routes {
		if !slices.Contains(sinks, route.Sink) {
			return errors.New("route destination is not configured")
		}
		if route.When == nil {
			continue
		}
		when := route.When
		if (when.Scope != "record" && when.Scope != "resource") || !routeKey.MatchString(when.Attribute) || strings.HasPrefix(strings.ToLower(when.Attribute), "clicksec.") || len(when.Values) < 1 || len(when.Values) > 16 {
			return errors.New("invalid bounded route condition")
		}
		seen := map[string]bool{}
		for _, value := range when.Values {
			if !routeValue.MatchString(value) || seen[value] {
				return errors.New("invalid bounded route values")
			}
			seen[value] = true
		}
	}
	return nil
}

func selectSinks(routes []Route, resource plog.ResourceLogs, record plog.LogRecord) []string {
	selected := []string{}
	for _, route := range routes {
		if route.When != nil {
			attributes := record.Attributes()
			if route.When.Scope == "resource" {
				attributes = resource.Resource().Attributes()
			}
			value, found := attributes.Get(route.When.Attribute)
			if !found || value.Type() != pcommon.ValueTypeStr || !slices.Contains(route.When.Values, value.Str()) {
				continue
			}
		}
		if !slices.Contains(selected, route.Sink) {
			selected = append(selected, route.Sink)
		}
		if route.Stop {
			break
		}
	}
	return selected
}

// Nil membership is the historical all-destinations contract. An explicit
// membership survives restarts and processing revision changes unchanged.
func (event storedEvent) requires(sink string) bool {
	return event.Sinks == nil || slices.Contains(event.Sinks, sink)
}
