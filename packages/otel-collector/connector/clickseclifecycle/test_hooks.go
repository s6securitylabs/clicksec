package clickseclifecycle

import "sync"

type hookGate struct {
	reached chan struct{}
	release chan struct{}
}
type TestHooks struct {
	mu    sync.Mutex
	gates map[Hook]*hookGate
}

func NewTestHooks() *TestHooks { return &TestHooks{gates: map[Hook]*hookGate{}} }
func (h *TestHooks) Pause(hook Hook) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.gates[hook] = &hookGate{reached: make(chan struct{}), release: make(chan struct{})}
}
func (h *TestHooks) Reach(hook Hook) {
	h.mu.Lock()
	gate := h.gates[hook]
	h.mu.Unlock()
	if gate == nil {
		return
	}
	close(gate.reached)
	<-gate.release
}
func (h *TestHooks) Wait(hook Hook) {
	h.mu.Lock()
	gate := h.gates[hook]
	h.mu.Unlock()
	<-gate.reached
}
func (h *TestHooks) Release(hook Hook) {
	h.mu.Lock()
	gate := h.gates[hook]
	h.mu.Unlock()
	close(gate.release)
}
