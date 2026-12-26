// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import "testing"

func TestClicksecConnectionEndpointPreservesVerifiedTransport(t *testing.T) {
	for _, after := range []string{"http://example.test/v1/opamp", "ftp://example.test/v1/opamp", "https://user:secret@example.test/v1/opamp", "https://example.test/v1/opamp#fragment", "https:///v1/opamp", "https://example.test/v1/opamp?credential=secret"} {
		if clicksecValidateConnectionEndpoint("https://old.example/v1/opamp", after) == nil {
			t.Fatal("accepted unsafe endpoint")
		}
	}
	for _, after := range []string{"https://new.example/v1/opamp", "wss://new.example/v1/opamp"} {
		if err := clicksecValidateConnectionEndpoint("https://old.example/v1/opamp", after); err != nil {
			t.Fatal(err)
		}
	}
	if err := clicksecValidateConnectionEndpoint("http://old.example/v1/opamp", "https://new.example/v1/opamp"); err != nil {
		t.Fatal(err)
	}
}
