package clicksecarchive

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
)

const contractVersion = "clicksec-otlp-archive.v1"
const metricIdentityVersion = "clicksec.otlp-archive-point.v1"

type Config struct {
	TeamID         string `mapstructure:"team_id"`
	PipelineID     string `mapstructure:"pipeline_id"`
	MaxRecords     int    `mapstructure:"max_records"`
	MaxBytes       int    `mapstructure:"max_bytes"`
	MaxRecordBytes int    `mapstructure:"max_record_bytes"`
}
type Envelope struct {
	Contract         string `json:"archive_contract"`
	Signal           string `json:"signal"`
	SignalTable      string `json:"signal_table"`
	TeamToken        string `json:"team_token"`
	PipelineToken    string `json:"pipeline_token"`
	EventID          string `json:"event_id"`
	IdentityVersion  string `json:"identity_version"`
	EventTime        string `json:"event_time"`
	EventDay         string `json:"event_day"`
	TimeUnixNano     string `json:"time_unix_nano"`
	PayloadHash      string `json:"payload_sha256"`
	DuplicateOrdinal uint64 `json:"duplicate_ordinal"`
	OTLPJSON         string `json:"otlp_json"`
}

func digest(value string) string { h := sha256.Sum256([]byte(value)); return hex.EncodeToString(h[:]) }
func ownerTokens(cfg Config) (string, string) {
	return digest("clicksec.lake.team.v1\x00" + cfg.TeamID)[:24], digest("clicksec.lake.pipeline.v1\x00" + cfg.TeamID + "\x00" + cfg.PipelineID)[:24]
}
func validateOwner(cfg Config, attrs pcommon.Map) error {
	team, ok := attrs.Get("clicksec.team_id")
	if !ok || team.Type() != pcommon.ValueTypeStr || team.Str() != cfg.TeamID {
		return errors.New("archive record has no authenticated team marker")
	}
	pipeline, ok := attrs.Get("clicksec.pipeline_id")
	if !ok || pipeline.Type() != pcommon.ValueTypeStr || pipeline.Str() != cfg.PipelineID {
		return errors.New("archive record has no authenticated pipeline marker")
	}
	return nil
}
func transportIdentity(attrs pcommon.Map, signal string) (string, string, error) {
	id, ok := attrs.Get("clicksec.event_id")
	if !ok || id.Type() != pcommon.ValueTypeStr || len(id.Str()) != 64 {
		return "", "", errors.New("archive transport identity is missing")
	}
	if _, err := hex.DecodeString(id.Str()); err != nil || id.Str() != strings.ToLower(id.Str()) {
		return "", "", errors.New("archive transport identity is invalid")
	}
	version, ok := attrs.Get("clicksec.event_id_version")
	if !ok || version.Type() != pcommon.ValueTypeStr {
		return "", "", errors.New("archive transport identity version is missing")
	}
	if version.Str() != "clicksec.transport-id.v0" && (signal != "logs" || version.Str() != "clicksec.event-id.v1") {
		return "", "", errors.New("archive transport identity version is unsupported")
	}
	return id.Str(), version.Str(), nil
}
func newEnvelope(cfg Config, signal, table, id, version string, ts pcommon.Timestamp, raw []byte, ordinal uint64) Envelope {
	team, pipeline := ownerTokens(cfg)
	instant := time.Unix(int64(uint64(ts)/1_000_000_000), int64(uint64(ts)%1_000_000_000)).UTC()
	return Envelope{Contract: contractVersion, Signal: signal, SignalTable: table, TeamToken: team, PipelineToken: pipeline, EventID: id, IdentityVersion: version, EventTime: instant.Format(time.RFC3339Nano), EventDay: instant.Format("2006-01-02"), TimeUnixNano: strconv.FormatUint(uint64(ts), 10), PayloadHash: digest(string(raw)), DuplicateOrdinal: ordinal, OTLPJSON: string(raw)}
}
