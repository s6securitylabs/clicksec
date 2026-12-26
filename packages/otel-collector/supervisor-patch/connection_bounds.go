// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"errors"
	"net/url"
)

func clicksecValidateConnectionEndpoint(beforeValue, afterValue string) error {
	before, beforeErr := url.Parse(beforeValue)
	after, afterErr := url.Parse(afterValue)
	if beforeErr != nil || afterErr != nil || after.Host == "" || after.User != nil || after.Fragment != "" || after.RawQuery != "" {
		return errors.New("ClickSec connection offer endpoint is invalid")
	}
	switch after.Scheme {
	case "http", "https", "ws", "wss":
	default:
		return errors.New("ClickSec connection offer transport is unsupported")
	}
	if (before.Scheme == "https" || before.Scheme == "wss") && after.Scheme != "https" && after.Scheme != "wss" {
		return errors.New("ClickSec connection offer cannot downgrade TLS")
	}
	return nil
}

func clicksecValidateCertificateConnection(endpoint string, insecure, skipVerification bool) error {
	if err := clicksecValidateConnectionEndpoint("https://clicksec.invalid", endpoint); err != nil {
		return err
	}
	if insecure || skipVerification {
		return errors.New("ClickSec certificate connection requires verified TLS")
	}
	return nil
}
