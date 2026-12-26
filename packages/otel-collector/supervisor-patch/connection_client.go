// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import "sync/atomic"

// Health/config producers can keep using a stopped client safely while the
// serialized control-plane worker replaces it; interface publication is atomic.
type clicksecClientValue[T any] struct{ client T }
type clicksecClientSlot[T any] struct {
	value atomic.Pointer[clicksecClientValue[T]]
}

func (s *clicksecClientSlot[T]) Store(client T) {
	s.value.Store(&clicksecClientValue[T]{client: client})
}
func (s *clicksecClientSlot[T]) Load() T {
	if value := s.value.Load(); value != nil {
		return value.client
	}
	var absent T
	return absent
}
