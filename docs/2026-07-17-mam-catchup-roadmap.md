# Archive catch-up design goals

The July 2026 redesign separated two questions. The read marker tells the client
which messages the user has read. Local archive coverage tells this device which
messages it still needs to download. A second device can advance the first
without filling gaps on this one.

When reviewing changes, check that reconnecting preserves unread messages,
that a gap can be filled without moving the reader, and that replaying a page
does not duplicate messages. See [MAM catch-up](MAM_CATCHUP.md) for the current
behavior and [room read markers](ROOM_READ_MARKERS.md) for marker handling.
