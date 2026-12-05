# Plannotator session gateway

One port, many sessions. Sessions keep running on loopback and register in
`~/.plannotator/sessions/<pid>.json` (plannotator already writes this). The
gateway reads that registry and proxies

    /s/<reviewId>/...  ->  http://127.0.0.1:<session-port>/...

so a single port (and a single tailscale serve mapping) fronts every live
session.

    bun run gateway            # PLANNOTATOR_GATEWAY_PORT=19432

Then expose only this port (e.g. `tailscale serve`) and open
`https://<host>:<port>/s/<pn-xxxxxx>/`.

This is the first slice of the single-port hub: external surface is one port
while session processes stay unchanged. A later slice moves session serving
in-process.
