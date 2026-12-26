package clicksecarchive

import (
	"encoding/json"
	"errors"
)

type envelopeBuffer struct {
	records        []Envelope
	total          int
	maxBytes       int
	maxRecordBytes int
}

func prepareEnvelopes(cfg Config, count int) (*envelopeBuffer, error) {
	maxRecords, maxBytes, maxRecord := cfg.MaxRecords, cfg.MaxBytes, cfg.MaxRecordBytes
	if maxRecords == 0 {
		maxRecords = 10000
	}
	if maxBytes == 0 {
		maxBytes = 32 * 1024 * 1024
	}
	if maxRecord == 0 {
		maxRecord = 512 * 1024
	}
	if count > maxRecords {
		return nil, errors.New("archive input exceeds record bound")
	}
	return &envelopeBuffer{records: make([]Envelope, 0, count), maxBytes: maxBytes, maxRecordBytes: maxRecord}, nil
}

func (buffer *envelopeBuffer) append(record Envelope) error {
	raw, err := json.Marshal(record)
	if err != nil {
		return err
	}
	if len(raw) > buffer.maxRecordBytes {
		return errors.New("archive record exceeds message bound")
	}
	if len(raw) > buffer.maxBytes-buffer.total {
		return errors.New("archive input exceeds byte bound")
	}
	buffer.total += len(raw)
	buffer.records = append(buffer.records, record)
	return nil
}
