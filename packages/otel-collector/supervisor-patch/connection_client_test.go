// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"sync"
	"testing"
)

func TestClicksecClientReplacementIsAtomic(t *testing.T) {
	var slot clicksecClientSlot[any]
	if slot.Load() != nil {
		t.Fatal("uninitialized client must be absent")
	}
	var workers sync.WaitGroup
	for worker := 0; worker < 8; worker++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for iteration := 0; iteration < 500; iteration++ {
				slot.Store(iteration)
				if _, ok := slot.Load().(int); !ok {
					t.Error("torn client interface")
				}
			}
		}()
	}
	workers.Wait()
}
