// Package clicksecguard enforces the compiler's contract after all config merges
// and substitutions, before the Collector constructs any telemetry component.
package clicksecguard

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"sync/atomic"

	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/confmap"
	"go.opentelemetry.io/collector/extension"
)

const GuardID = "clicksec_guard/managed"

type ownership struct {
	Signal    string   `json:"signal"`
	Component string   `json:"component"`
	Consumers []string `json:"consumers"`
	Producers []string `json:"producers,omitempty"`
}
type contract struct {
	Version                  int            `json:"version"`
	Pipelines                map[string]any `json:"pipelines"`
	Receivers                map[string]any `json:"receivers"`
	Processors               map[string]any `json:"processors"`
	Exporters                map[string]any `json:"exporters"`
	Extensions               map[string]any `json:"extensions"`
	Connectors               map[string]any `json:"connectors"`
	Ownership                []ownership    `json:"ownership"`
	ReservedPipelinePrefixes []string       `json:"reservedPipelinePrefixes"`
	ReservedExporterTypes    []string       `json:"reservedExporterTypes"`
	ForbiddenPipelineIDs     []string       `json:"forbiddenPipelineIds"`
	ForbiddenExporterTypes   []string       `json:"forbiddenExporterTypes"`
}
type config struct {
	Contracts []map[string]any `mapstructure:"contracts"`
}

// The extension factory advertises guard capability to OpAMP admission; the
// remote contract version is checked by the converter below.
// A packaging mistake that includes only the marker must fail closed as well.
var converterRan atomic.Bool

type marker struct{}

func (*marker) Start(context.Context, component.Host) error { return nil }
func (*marker) Shutdown(context.Context) error              { return nil }
func NewFactory() extension.Factory {
	return extension.NewFactory(component.MustNewType("clicksec_guard"), func() component.Config { return &config{} },
		func(_ context.Context, _ extension.Settings, _ component.Config) (extension.Extension, error) {
			if !converterRan.Load() {
				return nil, fmt.Errorf("clicksec guard converter is missing")
			}
			return &marker{}, nil
		}, component.StabilityLevelAlpha)
}

type converter struct{}

func NewConverterFactory() confmap.ConverterFactory {
	return confmap.NewConverterFactory(func(confmap.ConverterSettings) confmap.Converter { return &converter{} })
}
func object(v any) map[string]any { m, _ := v.(map[string]any); return m }
func contains(v any, expected string) bool {
	switch values := v.(type) {
	case []any:
		for _, value := range values {
			if value == expected {
				return true
			}
		}
	case []string:
		for _, value := range values {
			if value == expected {
				return true
			}
		}
	}
	return false
}
func allowed(values []string, id string) bool {
	for _, v := range values {
		if v == id {
			return true
		}
	}
	return false
}
func canonicalCollectorID(id string) string {
	typeName, name, hasName := strings.Cut(id, "/")
	canonical := strings.TrimSpace(typeName)
	if hasName {
		canonical += "/" + strings.TrimSpace(name)
	}
	return canonical
}
func canonicalReferences(value any) bool {
	switch refs := value.(type) {
	case []any:
		for _, raw := range refs {
			id, ok := raw.(string)
			if !ok || canonicalCollectorID(id) != id {
				return false
			}
		}
	case []string:
		for _, id := range refs {
			if canonicalCollectorID(id) != id {
				return false
			}
		}
	default:
		return false
	}
	return true
}
func managedPipelineMatches(expected, actual any) bool {
	expectedPipeline, expectedOK := expected.(map[string]any)
	actualPipeline, actualOK := actual.(map[string]any)
	if !expectedOK || !actualOK {
		return false
	}
	for _, pipeline := range []map[string]any{expectedPipeline, actualPipeline} {
		for field := range pipeline {
			if field != "receivers" && field != "processors" && field != "exporters" {
				return false
			}
		}
	}
	for _, field := range []string{"receivers", "exporters"} {
		if !reflect.DeepEqual(expectedPipeline[field], actualPipeline[field]) {
			return false
		}
	}
	if expectedProcessors, managed := expectedPipeline["processors"]; managed {
		return reflect.DeepEqual(expectedProcessors, actualPipeline["processors"])
	}
	// Baseline processors are supplied by the bootstrap layer. A remote
	// contract that omits them owns only the pipeline edges above.
	return true
}
func conflict(path string) error { return fmt.Errorf("managed configuration conflict at %s", path) }

func (*converter) Convert(_ context.Context, conf *confmap.Conf) error {
	// Normalize map/slice types, retaining expanded values. Do not log them.
	data, err := json.Marshal(conf.ToStringMap())
	if err != nil {
		return conflict("configuration")
	}
	var cfg map[string]any
	if json.Unmarshal(data, &cfg) != nil {
		return conflict("configuration")
	}
	service := object(cfg["service"])
	pipelines := object(service["pipelines"])
	raw, exists := object(cfg["extensions"])[GuardID]
	if !exists {
		for id := range pipelines {
			if strings.Contains(id, "/pipe-") {
				return conflict("missing guard")
			}
		}
		return nil // Unmanaged bootstrap and standalone configurations remain valid.
	}
	guardData, _ := json.Marshal(raw)
	var envelope struct {
		Contracts []contract `json:"contracts"`
	}
	decoder := json.NewDecoder(bytes.NewReader(guardData))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&envelope) != nil || len(envelope.Contracts) != 1 {
		return conflict("contract")
	}
	c := envelope.Contracts[0]
	if c.Version != 5 || len(c.Pipelines) == 0 || len(c.Receivers) == 0 || len(c.Ownership) == 0 || len(c.ReservedPipelinePrefixes) == 0 || c.ForbiddenPipelineIDs == nil || c.ForbiddenExporterTypes == nil {
		return conflict("contract version or scope")
	}
	if !contains(service["extensions"], GuardID) {
		return conflict("service.extensions")
	}
	if !canonicalReferences(service["extensions"]) {
		return conflict("service.extensions")
	}
	for id, expected := range c.Pipelines {
		if !managedPipelineMatches(expected, pipelines[id]) {
			return conflict("service.pipelines." + id)
		}
	}
	for id := range pipelines {
		// pipeline.ID.UnmarshalText trims signal and name before resolving the
		// pipeline. Refuse an alias before it can collide with a protected ID.
		canonicalID := canonicalCollectorID(id)
		if canonicalID != id || allowed(c.ForbiddenPipelineIDs, canonicalID) {
			return conflict("service.pipelines." + id)
		}
		pipeline := object(pipelines[id])
		for _, field := range []string{"receivers", "processors", "exporters"} {
			if refs, exists := pipeline[field]; exists && !canonicalReferences(refs) {
				return conflict("service.pipelines." + id + "." + field)
			}
		}
		for _, prefix := range c.ReservedPipelinePrefixes {
			if prefix == "" {
				return conflict("contract reserved pipeline prefixes")
			}
			if strings.HasPrefix(id, prefix) {
				if _, managed := c.Pipelines[id]; !managed {
					return conflict("service.pipelines." + id)
				}
				break
			}
		}
	}
	for _, id := range c.ForbiddenPipelineIDs {
		if id == "" || canonicalCollectorID(id) != id {
			return conflict("contract forbidden pipeline ids")
		}
	}
	for _, exporterType := range c.ForbiddenExporterTypes {
		if exporterType == "" || strings.TrimSpace(exporterType) != exporterType || strings.Contains(exporterType, "/") {
			return conflict("contract forbidden exporter types")
		}
	}
	for id := range object(cfg["exporters"]) {
		// Match component.ID.UnmarshalText, which trims the type before it
		// resolves the exporter factory.
		exporterType := strings.TrimSpace(strings.SplitN(id, "/", 2)[0])
		if allowed(c.ReservedExporterTypes, exporterType) {
			if _, protected := c.Exporters[id]; !protected {
				return conflict("exporters." + id)
			}
		}
		if allowed(c.ForbiddenExporterTypes, exporterType) {
			return conflict("exporters." + id)
		}
	}
	for category, protected := range map[string]map[string]any{"receivers": c.Receivers, "processors": c.Processors, "exporters": c.Exporters, "extensions": c.Extensions, "connectors": c.Connectors} {
		actual := object(cfg[category])
		for id := range actual {
			if canonicalCollectorID(id) != id {
				return conflict(category + "." + id)
			}
		}
		for id, expected := range protected {
			if !reflect.DeepEqual(expected, actual[id]) {
				return conflict(category + "." + id)
			}
		}
	}
	for _, edge := range c.Ownership {
		for id, rawPipeline := range pipelines {
			if strings.SplitN(id, "/", 2)[0] != edge.Signal {
				continue
			}
			pipeline := object(rawPipeline)
			if contains(pipeline["receivers"], edge.Component) && !allowed(edge.Consumers, id) {
				return conflict("service.pipelines." + id + ".receivers")
			}
			if edge.Producers != nil && contains(pipeline["exporters"], edge.Component) && !allowed(edge.Producers, id) {
				return conflict("service.pipelines." + id + ".exporters")
			}
		}
	}
	converterRan.Store(true)
	return nil
}
