#!/bin/bash
# A stand-in agent session that shrugs off TERM and HUP, with a child in its own session (setsid) as a tool server
# would be. Writes "<pid> <child pid>" to $FAKE_SESSION_OUT, then waits to be killed. Ignored signals survive exec.
trap '' TERM HUP
setsid tail -f /dev/null &
echo "$$ $!" > "$FAKE_SESSION_OUT.tmp" && mv "$FAKE_SESSION_OUT.tmp" "$FAKE_SESSION_OUT"
exec tail -f /dev/null
