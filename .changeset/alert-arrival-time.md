---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

The page of an alert rule now says which time decides whether an event is
counted. In this version that is still the time written in the event, so an
event that arrives after its window was checked is not counted. Nothing changes
in how rules run, or when they alert.

This version also prepares for counting logs when they arrive. That stays off
until a later version, in which rules can catch up on a long stop.
