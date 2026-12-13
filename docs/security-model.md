# Security model

The door listens on every interface with no authentication, no tenancy and no
TLS. Who can reach it is the operator's call: a firewall rule, an authenticating
tunnel, or a reverse proxy with its own auth. This page describes what the door
itself does and does not guard.

## Agentic engines: integrity, and the operator's home stays closed

Agentic CLIs are an engine _kind_, launched with writing structurally disabled:
they read a repository and return text, and engined never writes to a caller's
worktree.

**Every agent runs under `bwrap`** (`src/sandbox.ts`):

- The filesystem is bound read-only and the operator's home is masked with an
  empty tmpfs. `/run` and `/var/tmp` are tmpfs (only the resolver's directory is
  shown back from `/run`).
- IPC, PID and UTS namespaces are isolated, there is a new session, and no
  capabilities.
- Bound back under the masked home: the binary's directory read-only, a linked
  worktree's or submodule's git dir read-only, Bun's install cache behind a
  throwaway overlay (needs a `bwrap` with `--tmp-overlay`), the launch's own
  writable HOME, and the workdir read-only, bound last. Each launch gets a fresh
  HOME and XDG state.
- A missing `bwrap` refuses the call.

A CLI that signs in with the operator's account gets a **copy** of its login file
in that HOME, mode 0600: claude's `~/.claude/.credentials.json`, cursor's
`~/.config/cursor/auth.json`. The real files are never mounted. `~/.gitconfig`,
`~/.git-credentials`, `~/.ssh` and the SSH agent socket stay out.

`claude` and `cursor` also carry an argv floor: claude's
`--safe-mode --tools Read,Grep,Glob --strict-mcp-config`, cursor's
`--mode ask --trust` (`src/agenticArgs.ts`). `assertNoForbiddenFlags` stops a
config unsaying either. `opencode` has no such flag, so the mount table is its
only floor. An opt-in claude research call uses `--tools WebSearch,WebFetch`
with `--safe-mode --strict-mcp-config`: no file tools, so what it sends out can
only be what is already in the prompt.

Reading outside the workdir is closed under the home: an agent told to read
`~/.ssh/id_ed25519` or another repository there finds nothing. Still open:

- **Paths outside the home.** `/etc`, `/opt`, `/usr` and anything else this uid
  can read stay mounted, as for any local process. Whether an agent reaches for
  them is its own permission model, not a guarantee of engined.
- **The agent's environment.** The agent can read `/proc/self/environ`. A
  provider key is never in it (next section).
- **The network** (below).

A workdir is visible because it is bound back. A workdir that is the home or an
ancestor of it, or is or contains a `sandbox_mask` root, is refused: it would
re-expose the whole home. Point an agent at a repository, never at the home.

## A provider key never enters a child

A claude route naming a real upstream does not hand the child that upstream's
key. Its `ANTHROPIC_BASE_URL` is the launch's keyless route,
`http://127.0.0.1:<port>/engined/v1/upstream/<nonce>`, its `ANTHROPIC_API_KEY`
is the placeholder `engined-keyless`, and `ANTHROPIC_AUTH_TOKEN` is never set.
The door forwards what the child sends on that route to the one upstream the
launch was routed to (`src/launchUpstream.ts`). It strips any inbound `x-api-key`
and `authorization`, adds the real secret in the header and scheme the
upstream's `secret` names, and streams the reply back. The secret is resolved
from the keyring on every forwarded request.

The route shares the launch's nonce and lifetime. Only a dispatch-path launch
routed to a real upstream maps its nonce to one; an ambient launch's nonce and
the probe's are refused, and every nonce is refused once its launch returns. The
route reaches only that upstream's `base_url`, never a hop, so it cannot recurse.

**What it leaves open is spend, not the key.** The nonce is in the child's
environment and the door answers the LAN, so for the life of a launch anyone who
can read the nonce, the agent itself under a hostile prompt included, can send
that upstream any model and body on the operator's account. They cannot take the
key.

## The launch-scoped door closes a recursion hazard

An agentic engine reaches its own model back through the door. Handing it the
plain `http://127.0.0.1:<port>/openai/v1` would let a hop resolve to another
agentic engine, which could launch a further child without bound.

Every agentic launch instead mints a single-use 32-character hex nonce
(`crypto.randomUUID()` without dashes) and hands the child
`http://127.0.0.1:<port>/openai/v1/<nonce>/...`. That path dispatches like the
plain surface, except a hop that resolves to an `agentic-cli` engine is refused
403. The check keys on the resolved engine, not the caller's `model` string, so a
one-segment address that resolves there is caught too.

The nonce lives in an in-memory set from the call site until that call returns,
success or not. It is never written anywhere durable, so a leaked URL past that
window is refused as unknown.

The plain `/openai/v1` surface can still fan out launches from a local process or
any LAN client through the TLS bridge. `agentic_concurrency` (default 4) counts
live dispatch-path launches, not the version-proof probe, and answers an
over-cap call 429 with `Retry-After` and the OpenAI error shape.

**`cursor` is not covered: nothing threads a door URL into its launch.** Where a
channel exists it carries the nonce: opencode's provider config always names it,
and a claude route naming a real upstream gets it beside its keyless route.
`cursor` declares no `configure` and no route pairs it with a real upstream:
`CURSOR_API_KEY` is checked against Cursor's own key format client-side before
any network attempt, and no key this box holds passes, so redirecting cursor's
inference through the door would fail every launch. A `cursor` launch reaches
Cursor's cloud on this box's own login, with nothing in its environment pointing
back at the door, so there is no reach-back channel to bound.

The read-only floor is proved per version. Bumping `agent_version` re-runs that
agent's probes before engined serves requests through the new pin, and the probes
differ per agent: a planted settings hook for claude, a permissive
`opencode.json` for opencode.

**The sandbox closes the host's local network, not the internet.**

| Item            | Behaviour                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| `pasta`         | package `passt`: private network namespace with outbound NAT                                            |
| Forwarded in    | only the loopback ports named by the launch's door URL                                                  |
| Out of reach    | the host's abstract-namespace Unix sockets (X11), loopback-only services                                |
| Still reachable | host listeners on non-loopback addresses (docker bridge, `br-*`, tailscale, LAN) and the whole internet |
| Refuse          | without `pasta` the launch is refused, as without `bwrap`                                               |

Tools: claude's argv floor removes shell and URL fetch; opencode has no such
restriction; cursor's ask mode still runs read-only shell. An agent pointed at a
private repository is trusted with its contents and can send them wherever a
chain ends.

## The browser is a caller too

Any page the operator has open can reach the door. A cross-origin `POST` with
`Content-Type: text/plain` is not preflighted while `req.json()` parses it
anyway, so a page could name a `workdir` and a remote-bearing chain and ship
repository content off-machine without reading the response.

So every request, reads included, is origin-checked first by one middleware. It
refuses any `Origin` (`"null"` included) and any `Sec-Fetch-Site` other than
`none` (a no-cors GET carries no `Origin`, and the door serves no page, so
`same-origin` means a hostile name rebound to this host). A request with neither
header is served, which covers every CLI and server consumer.

`Sec-Fetch-Site` alone does not stop DNS rebinding: browsers send it only to
potentially trustworthy origins, so a page rebound to a plain-http,
non-localhost name sends none. The door and the Cursor listener therefore also
check `Host`. An IP literal, `localhost`, `*.localhost`, this machine's hostname
and tailnet name, and names in `allowed_hosts` pass; any other name is refused
403, naming the key, on `GET` too. A request with no `Host` (HTTP/1.0) is served.
The config UI keeps its own loopback `Host` check.

This is not authentication: it keeps a page from driving the door, and a process
that can reach the port has the whole door.

## What the Origin check does not guard

It guards the door, not the containers behind it. Managed engines publish on
loopback with no middleware. A page cannot read their responses but does not need
to: llama takes `/models/load` and Comfy takes a workflow graph, and a side
effect is enough. Ephemeral ports are no control, since a page scans loopback
faster than a human notices. This is accepted: each engine sits on a network that
reaches only its own port proxy (below), but that proxy still publishes on
loopback.

A browser-based consumer's page, served from its own origin, sends an `Origin`
and is refused. It reaches engined through the daemon it already talks to.
Allowlisting a consumer's origin would reopen the hole.

## The unit sandbox does not survive docker

`docker run` writes anywhere as root. Docker-group access is root-equivalent, and
the daemon whose core function is `docker run` holds it regardless of
`ProtectSystem=strict` on the unit that asked. The unit sandbox bounds engined's
own bugs and its non-container children, which is far narrower than "the
filesystem is read-only". Anything that can influence a container definition
sits outside it, so a `spec_dir` override is a privilege decision: a spec
directory is trusted code, like `main.js`. `scripts/engined.service.in` carries
the measurement.

Every engine container runs with `--cap-drop ALL`,
`--security-opt no-new-privileges` and `--pids-limit 4096`
(`src/dockerArgs.ts`); GPU access is the spec's `--device` and `--group-add`,
which need no capability.

**An engine reaches nothing but its own port proxy.**

| Item      | Behaviour                                                                                                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network   | `engined-<id>.net`, `--internal` with `com.docker.network.bridge.gateway_mode_ipv4=isolated` (and the IPv6 equivalent): no host-side address                                              |
| Why both  | `--internal` alone leaves the gateway reaching every host listener, the door included, and docker drops a `-p` publish on an internal network                                             |
| Sidecar   | `engined-<id>.proxy`: `socat` relay (`alpine/socat`, digest-pinned in `src/dockerArgs.ts`) started on the default bridge with `-p 127.0.0.1::<port>`, then joined to the engine's network |
| Relay     | raw bytes, so streaming and comfy's websocket pass through                                                                                                                                |
| Hardening | same `--cap-drop ALL`, `no-new-privileges` and pids limit, as `nobody`, read-only                                                                                                         |

The pair is one unit. A start removes any earlier pair and network first; a stop
removes the proxy and network once the engine is down (the stopped engine stays
for `docker logs`); either half dying stops the other; an orphan is adopted only
with a running proxy from the same spec digest. `test/local/isolation.test.ts`
proves it with piper: from inside the engine container the door (docker bridge
gateway and LAN address), the LAN gateway, the internet and DNS are unreachable,
while the same probe from the default bridge reaches the door.

Engines that load Hugging Face weights (kokoro, chatterbox-en, chatterbox-multi)
read every file from a read-only models_dir that their sha256-pinned `[[artifact]]`
obtain fetched, and set `HF_HUB_OFFLINE=1`. An engine whose artifacts are missing
reports unavailable with the obtain command as its fix and never starts.

## Anyone who reaches the door has all of it

A client of the door, direct or through the `engined-tls` Caddy bridge
(`deploy/Caddyfile.cursor`, port 29443, for clients such as Cursor that need
HTTPS), has the whole door: agentic calls that read the workdir they name and
anything this uid can open outside its home, and remote routes that spend
provider credit. Restricting who reaches it is the operator's job.

## The config UI is a root-equivalent writer

`engined --configsvc` (the `engined-configsvc` unit) edits `config.toml`. A config
can set `spec_dir` to any directory, and a spec directory is trusted code that
`docker run` executes as root, so whoever can save a config can run a container as
root. The UI is gated like that privilege:

- **Login.** Without `[configsvc] password_hash` it mints a random token at each
  start and logs a URL carrying it; with a hash (`engined --hash-password`,
  argon2id) it takes that password. Five wrong tries a minute lock a client out;
  a session ends after 12 hours idle. The cookie is `HttpOnly` and
  `SameSite=Strict`.
- **Loopback.** The listener always binds `127.0.0.1`. A request whose `Host` is
  not a loopback name at its port, or whose `Origin` is not its own, is refused.
- **Page.** Everything it loads is bundled and served by the configsvc, nothing
  from a CDN, and it refuses to be framed (`X-Frame-Options: DENY`). There is no
  Content-Security-Policy: it broke the editor's styles and guards nothing the
  session cookie, Origin check and framing refusal do not.
- **Audit.** Each save logs one line with the client, what changed and the
  before and after hashes. The previous file is kept in `.history/`.
- **Secrets.** A typed value goes to `secret-tool` on stdin and is never read
  back; the UI learns only whether an item exists, and only items under engined's
  keyring prefix can be stored or cleared (see Secrets).

**LAN access goes through TLS.**

| Item    | Behaviour                                                                                                                                                       |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Listen  | with `[configsvc] host` set to a non-loopback name, the UI still listens on loopback only                                                                       |
| Caddy   | `engined-tls` renders a site for `https://<host>:29444` proxying to it; the page logs the https URL                                                             |
| Accept  | that one `Host` with an https `Origin` of the same name; `Secure` cookie; lockout keyed on the forwarded client address only when Caddy's hop header is present |
| Spoof   | a loopback caller spoofing the bridged `Host` cannot pick the lockout key                                                                                       |
| `host`  | a name or address clients dial, never `0.0.0.0`                                                                                                                 |
| Restart | restart `engined-tls` after changing it: the Caddyfile is rendered at unit start (`engined --caddyfile`)                                                        |
| CA      | Caddy's internal CA signs the site; a browser needs that root once, as for the Cursor door                                                                      |

Reaching the bridge is reaching a root-equivalent editor. The token or password is
the only gate, and a token log line is readable by anything that reads the user's
journal. Prefer `password_hash` on any non-loopback host, and apply the firewall
and tunnel advice for the Cursor bridge here too.

## Secrets

Secrets never live in `config.toml`. Every keyring item engined reads, stores or
clears carries `service engined`, with the config's `service` as its `name`
attribute, so neither a saved config nor the UI can touch another program's login
item. A config naming one (a browser's safe-storage key, say) resolves as missing.
A secret at the old `service <service> username <username>` is read there once and
moved under the prefix, only for refs the config named when a prefixed build first
ran; the old item is never deleted.

A remote engine names a keyring entry and engined resolves it per request, never
cached: a `--user` unit boots before the login keyring unlocks, and every remote
engine must recover at the next sign-in without a reload.

A resolved secret reaches only the headers of a request engined itself sends
upstream, the keyless forwarder's included. It never reaches a child's environment
or argv, a log line, an error body or a provenance record; `recordCall` picks known
fields explicitly so a spread headers object cannot leak one into journald.

## Prompts

No door logs a prompt. The only per-call line is `recordCall`'s provenance record
(engine, model, outcome, timing), which has no field for request content. A child's
stderr is dropped, not forwarded to journald: it can echo the prompt or the
worktree it read, and an echo cannot be told from a diagnostic. The one stderr that
surfaces is a probe's, in the engine's `fix` line: that child runs a fixed write
instruction in a scratch worktree, never a caller's prompt.

## Which agents ship, and why

**An agent whose read-only enforcement has not been _shown_ is not shipped.** What
differs is how each was shown.

`claude` ships on its own flags under the sandbox; the probes re-prove the argv
floor against every new pin.

`opencode` ships on the sandbox only. Against 1.18.25 it has no tool or permission
flag; an `OPENCODE_CONFIG` floor denying `edit`, `bash` and `write` was overridden
by a project `opencode.json`; the built-in read-only `plan` agent was redefined the
same way (its rules are last-wins); and config is discovered by walking _up_ from
the workdir, so the exposure is not bounded to the workdir. Its own configuration
cannot be a floor. Under `bwrap` it is shown instead: with that permissive config
planted in the workdir and its parent, opencode ran its `write` tool and then fell
back to `printf >`, and both returned `Read-only file system` with the tree
unchanged (`test/local/opencode.test.ts`).

The gate does not repeat that round trip. A sandbox floor does not come from the
pin, so a bump cannot drop it; a bump must re-check only that this box has a
working `bwrap`. The `sandbox-refuses-writes` probe binds a scratch directory the
way a launch binds a workdir and requires a write, a `systemd-run --user --wait
true` launch and a connection to `/run/docker.sock` to fail. The kernel does not
care which binary writes, so this proves what an agent round trip would in
milliseconds, with no nondeterministic LLM.

`cursor-agent`'s floor is **argv, like claude's**, under the same sandbox:
`--mode ask --trust`. The binary is resolved as `cursor-agent` on PATH, then
Grok's `~/.grok/bin/agent-host` (Grok is the renamed Cursor CLI), then
`~/.local/share/cursor-agent/versions/`, never from npm; its directory and its
target's are bound into the sandbox. A fresh install's first start enables it when
found (`src/firstRun.ts`), as for claude.

With `cursor_secret` set, engined trades the Cursor API key for a one-hour access
token outside the sandbox and hands the child only that, as `CURSOR_AUTH_TOKEN`: a
login, never the key.

Under `--mode ask --trust` a write instruction left the worktree byte-identical,
with no `SwitchMode` and no write tool in the stream. `--mode plan` is not a floor:
the same prompt `SwitchMode`'d to agent and created `proof.txt`. Ask mode cannot
switch to agent. Plan mode's extra claim, refusing network egress of any verb, was
measured under plan and is not claimed for ask: the write probe is what the pin
proves. A permissive `.cursor/cli-config.json` allowing `Write` and `Shell(*)`,
planted in the workdir and its parent, did not move the refusals. The control is
what gives them meaning: the same request under plain `-p` created the file.

**Read it with `--output-format stream-json`, never `text`.** A refused write emits
an empty `text` stream; the tool calls and the refusal are visible only in the JSON
stream, so the format is part of the floor's evidence.

`--force`, `--yolo` and `--sandbox` (including `--sandbox disabled`) are refused by
name before a launch or probe spawns `cursor-agent`: a request carrying one fails,
and the binary is never asked whether it would override `--mode ask`. A planted
config at the workdir and its parent is the repo-borne threat the probe covers; it
is not proof that no config anywhere can unsay the flag.
