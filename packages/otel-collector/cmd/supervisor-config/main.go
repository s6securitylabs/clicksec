// supervisor-config serializes the fixed supervisor configuration as JSON,
// a YAML subset, so environment values cannot introduce YAML syntax.
package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strings"
)

func renderConfig(lookup func(string) string) ([]byte, error) {
	// Supervisor's confmap resolver expands ${...} after parsing YAML/JSON.
	// Escape dollars at that layer as well; confmap restores each $$ to $.
	env := func(key string) string { return strings.ReplaceAll(lookup(key), "$", "$$") }
	role := env("CLICKSEC_AGENT_ROLE")
	managed := role == "edge" || role == "gateway"
	boolean := func(key string, fallback bool) (bool, error) {
		switch lookup(key) {
		case "":
			return fallback, nil
		case "true":
			return true, nil
		case "false":
			return false, nil
		default:
			return false, fmt.Errorf("%s must be true or false", key)
		}
	}
	connections, err := boolean("OPAMP_AGENT_CONNECTION_SETTINGS", managed)
	if err != nil {
		return nil, err
	}
	certificates, err := boolean("OPAMP_AGENT_CERTIFICATES", false)
	if err != nil {
		return nil, err
	}
	if certificates {
		endpoint, err := url.Parse(lookup("OPAMP_SERVER_URL"))
		if err != nil || !managed || !connections || endpoint.Host == "" || endpoint.User != nil || (endpoint.Scheme != "https" && endpoint.Scheme != "wss") || lookup("OPAMP_TLS_INSECURE_SKIP_VERIFY") == "true" {
			return nil, fmt.Errorf("OPAMP_AGENT_CERTIFICATES requires managed verified TLS and connection settings")
		}
	}
	tls := map[string]any{"insecure_skip_verify": false}
	switch env("OPAMP_TLS_INSECURE_SKIP_VERIFY") {
	case "", "false":
	case "true":
		tls["insecure_skip_verify"] = true
	default:
		return nil, fmt.Errorf("OPAMP_TLS_INSECURE_SKIP_VERIFY must be true or false")
	}
	optional := func(target map[string]any, key, variable string) {
		if value := env(variable); value != "" {
			target[key] = value
		}
	}
	optional(tls, "ca_file", "OPAMP_TLS_CA_FILE")
	optional(tls, "cert_file", "OPAMP_TLS_CLIENT_CERT_FILE")
	optional(tls, "key_file", "OPAMP_TLS_CLIENT_KEY_FILE")
	optional(tls, "server_name_override", "OPAMP_TLS_SERVER_NAME")
	server := map[string]any{"endpoint": env("OPAMP_SERVER_URL") + "/v1/opamp", "tls": tls}
	if value := env("OPAMP_AGENT_AUTH"); value != "" {
		server["headers"] = map[string]string{"Authorization": value}
	}
	files := []string{"/etc/otelcol-contrib/config.yaml"}
	if value := env("CUSTOM_OTELCOL_CONFIG_FILE"); value != "" {
		files = append(files, value)
	}
	agent := map[string]any{"executable": "/otelcontribcol", "config_files": files}
	optional(agent, "instance_id", "OPAMP_AGENT_INSTANCE_ID")
	if value := env("OTEL_AGENT_FEATURE_GATE_ARG"); value != "" {
		agent["args"] = []string{value}
	}
	if role != "" {
		attributes := map[string]any{"clicksec.agent.role": role}
		if connections {
			attributes["clicksec.supervisor.connection.version"] = "1"
		}
		if certificates {
			attributes["clicksec.supervisor.certificates"] = "enabled"
		}
		optional(attributes, "clicksec.label.compose-service", "CLICKSEC_COMPOSE_SERVICE")
		optional(attributes, "clicksec.label.gateway-id", "CLICKSEC_GATEWAY_ID")
		optional(attributes, "clicksec.label.gateway-incarnation", "CLICKSEC_GATEWAY_INCARNATION")
		description := map[string]any{"include_resource_attributes": true, "non_identifying_attributes": attributes}
		if value := env("CLICKSEC_IMAGE_SERVICE_VERSION"); value != "" {
			description["identifying_attributes"] = map[string]string{"service.version": value}
		}
		agent["description"] = description
	}
	capabilities := map[string]bool{
		"reports_effective_config": true, "reports_own_metrics": true,
		"reports_own_logs": true, "reports_own_traces": true,
		"reports_health": true, "accepts_remote_config": true,
		// The supervisor also reports remote config status when it accepts remote
		// config. It refuses to start if given the old reports_remote_config key.
		"reports_available_components": true,
		"reports_heartbeat":            true,
	}
	if connections {
		capabilities["accepts_opamp_connection_settings"] = true
	}
	config := map[string]any{
		"server": server, "capabilities": capabilities,
		"agent":   agent,
		"storage": map[string]string{"directory": "/etc/otel/supervisor-data/"},
		// The separate FIFO tailer owns Collector stdout; keep supervisor records
		// on stderr so two processes cannot splice JSON records into that stream.
		"telemetry": map[string]any{"logs": map[string]any{"output_paths": []string{"stderr"}}},
	}
	if certificates {
		config["clicksec_certificates"] = true
	}
	return json.MarshalIndent(config, "", "  ")
}

func main() {
	data, err := renderConfig(os.Getenv)
	if err == nil {
		_, err = os.Stdout.Write(append(data, '\n'))
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "supervisor-config:", err)
		os.Exit(1)
	}
}
