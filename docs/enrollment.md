# Frictionless agent enrollment

Goal: adding an agent should be **one command**, where the only thing the user
touches is the enrollment code. Server URL, certificate fingerprint and the
source-bundle checksum are all supplied by the server — never typed by hand.

This builds on the existing enrollment-code → opaque-token flow (it does **not**
replace it):

- `enrollment_codes` (short-lived, now optionally multi-use) → `POST /agents/enroll`
  exchanges a code for an opaque agent token (hash stored, plaintext returned once).
- The agent then connects over the existing `/ws/agent` WebSocket and reports in.

## The flow

1. Operator opens **Enrollment → Add agent** and clicks *Generate code & command*.
   The UI calls `GET /api/enroll/command`.
2. The operator copies the one-liner and runs it on the target machine.
3. The script downloads the agent **source bundle from this server**, verifies its
   SHA-256, then installs it — **native Node + systemd by default**, Docker opt-in:
   - **Node ≥18** (default): lays the agent out under `/opt/blueeye-agent/releases/<v>`
     with a `current` symlink (state in `/var/lib/blueeye-agent`, logs in
     `/var/log/blueeye-agent`), fetches + pins the release public key, runs
     `blueeye-agent enroll --code …`, and installs a systemd service running from
     `current`. Enrollment runs *before* the service starts, so a bad/expired code
     fails the install cleanly instead of leaving a crash-looping service.
   - **Docker** (opt-in, `BLUEEYE_RUNTIME=docker`): `docker build` + `docker run`
     (host networking); the container enrolls itself from the embedded code and
     persists its token on a named volume. (Docker agents don't self-update — the
     host rebuilds them.)
   - else (no Node, and Docker not requested) it prints how to install a runtime
     and stops — it never dead-ends.
4. The agent connects; the enrollment screen flips **”Waiting for agent…” →
   “Connected ✓”** live (over the dashboard WebSocket).

**No pre-built binaries are published or required.** The agent is plain Node, so
the installer ships its *source* and runs it on the target. The Node path produces
the **same versioned `releases/<v>` + `current` layout** as
`scripts/install-systemd.sh`, so install / upgrade / uninstall behave identically
however the agent was installed.

## Agent signing key (set this first)

The server signs agent releases with an Ed25519 **signing key** that an admin
generates once under **Settings → Agent key**. It is the trust anchor for secure
agent management:

- It is generated **on the server**; the private key **never leaves it** (encrypted
  at rest via `secretBox`) and is **never shown or downloadable** — the page reports
  only that a key exists (+ a non-secret fingerprint). The server signs the agent
  source bundle into a signed release automatically (`publishSignedReleaseFromSource`),
  and agents verify that signature before installing — no external build host needed.
- **You cannot add agents until it is set**: `GET /api/enroll/command` returns `409
  NO_RELEASE_KEY`, and the Enrollment page shows a banner pointing to Settings. So on
  a new server an admin generates the key first.
- It is **write-once** (a second `POST` returns `409 EXISTS`) and **deletable** with a
  confirmation. After deletion no new agents can be onboarded and existing agents can
  no longer be upgraded from the server until a new key is generated — agents already
  enrolled keep running (and can still be pinged/deleted).
- The public key is published at `GET /enroll/agent-release-key`; the installers fetch
  + pin it so signed self-updates verify with no manual provisioning. When no managed
  key exists the server falls back to the env key (`AGENT_RELEASE_PUBLIC_KEY`), so
  existing deployments keep working.

Routes (admin): `GET/POST/DELETE /api/settings/agent-release-key` — status / generate
/ delete. The status is also included in `GET /api/settings` as `agentReleaseKey`.

## Endpoints

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /enroll/config` | none | `{ serverUrl, certFingerprint, releasePublicKey }` for the agent to self-configure |
| `GET /enroll/agent-source.tgz` | none | the agent **source bundle** (+ `X-Content-SHA256`); 404 if `AGENT_SOURCE_DIR` is unset/empty |
| `GET /enroll/agent-source.sha256` | none | the SHA-256 of that bundle as it is **right now**, one line of plain text; 404 if none is published |
| `GET /enroll/agent-release-key` | none | the release trust anchor (PEM) the agent pins to verify **signed self-updates**; 404 if no key is configured |
| `GET /enroll/agent/:platform` | none | *legacy/optional* pre-built binary, only if one was dropped in the artifacts dir; 404 otherwise |
| `GET /enroll/:code/install.sh` | none | the self-contained installer for that code (Linux + macOS); 404 if unknown/expired/exhausted |
| `GET /enroll/:code/install.ps1` | none | the self-contained **PowerShell** installer for that code (Windows); `?download=1` returns it as a saveable attachment; 404 if unknown/expired/exhausted |
| `GET /enroll/uninstall.sh` | none | the agent uninstaller (Linux/macOS) — `curl … \| sudo sh` removes the agent from a host (warns + confirms first); 404 if no agent source is configured |
| `GET /enroll/uninstall.ps1` | none | the **PowerShell** uninstaller (Windows) — stops+unregisters the scheduled task and removes the install/state/log dirs; `?download=1` for an attachment |
| `GET /enroll/update.ps1` | none | the **PowerShell** updater (Windows) — updates an already-enrolled agent **in place**; no enrollment code, aborts where no enrolled agent exists; `?download=1` for an attachment; 404 if no agent source is published |
| `GET /api/enroll/command` | operator+ | builds the one-liner + manual/checksum variants (mints or reuses a code) |
| `GET /api/enroll/update-command` | operator+ | builds the Windows **update** one-liner (no code in it); 400 for a non-Windows platform, 409 if no source is published |

`GET /api/enroll/command` query params: `codeId` (reuse an existing active code),
`maxUses` + `ttlMinutes` (mint a bulk code), `locationId`. It returns:

```json
{
  "oneLiner": "curl -sSL https://<server>/enroll/<CODE>/install.sh | sh",
  "manual": { "downloadUrl": "https://<server>/enroll/agent-source.tgz",
              "checksum": "<sha256>", "command": "curl -sSL https://<server>/enroll/<CODE>/install.sh | sh" },
  "steps": null,
  "code": "<CODE>", "platforms": [],
  "certFingerprint": "<fp|null>", "maxUses": 1, "usesRemaining": 1, "expiresAt": "<ISO>"
}
```

`serverUrl` is resolved in `resolveServerUrl()` (`src/routes/enroll.js`), in this
order: **Settings → Agents → Address agents use**, then `BLUEEYE_PUBLIC_URL`,
then the request's own `Host`. `checksum` is the server's cached hash of the
bundle.

### The address agents are told to use

One string ends up in every install script, every update one-liner and every
enrolled agent's launcher — and an agent carries its token and the customer's
network metadata on that connection. Two rules follow:

- **HTTPS is the default, whatever is configured.** An `http://` address is
  upgraded to `https://` before it is handed out, unless the host is loopback or
  an admin has ticked *Plain HTTP is deliberate here*. The port is kept: whoever
  wrote `:3000` meant `:3000`. A stored plain-http address is almost never
  chosen — it is what the server happened to see when the first agent enrolled,
  before the certificate arrived, and it then outlives the reason it existed.
- **It is a setting, not only an env var.** The env var needs a shell and a
  redeploy; the address changes for reasons that reach the dashboard first (a
  certificate arrives, a proxy starts forcing https, a hostname moves). The
  setting wins over the env var, and takes effect on the next script rather than
  the next restart — `src/server.js` passes it as a getter over a live object.

The dashboard compares the resolved address with the one **it** was loaded from
on every render, and says so when they disagree (`checkPublicUrl()` in
`public/app.js`, the banner above the view). That check exists because of one
incident: a proxy began redirecting http to https, the stored address still said
http, and a WebSocket handshake does not follow redirects — so the fleet
reconnected for a day while nothing on screen said why.

`TRUST_PROXY` is the other half. Without it `req.protocol` is the protocol of
the hop *from the proxy* — plain http — so a server behind a TLS-terminating
proxy derives `http://host` for a browser that arrived over https. The upgrade
above covers the deployment that forgot it; it does not excuse leaving it off.
An `os` field (`linux` | `macos` | `windows`) is derived from the requested
`platform` so the dashboard can label the command. `steps` is `null` for
Linux/macOS; for Windows it is the same command split in two —
`{ download, run, scriptUrl, scriptFile }` — which the dashboard shows under
"Run it in two steps".

### Per-OS install commands

The one-liner is tailored to the selected platform, because Windows PowerShell
cannot run `curl -sSL … | sh` (`curl` is an alias for `Invoke-WebRequest` with
different flags, and there is no `sh`):

- **Linux / macOS** — `curl -sSL https://<server>/enroll/<CODE>/install.sh | sh`.
  One installer serves both: it detects the kernel, picks a runtime (Linux:
  pre-built binary → Node+systemd → Docker; macOS: Node, service via **launchd**),
  and never mistakes a Linux binary for a macOS host.
- **Windows** — run from an **elevated PowerShell** (not `cmd.exe`):

  ```
  <TLS/pin prelude> Invoke-WebRequest -UseBasicParsing -Uri 'https://<server>/enroll/<CODE>/install.ps1' -OutFile "$env:TEMP\blueeye-install.ps1"; Set-ExecutionPolicy Bypass -Scope Process -Force; & "$env:TEMP\blueeye-install.ps1"
  ```

  It requires Node.js, verifies the source checksum, and registers a
  **Scheduled Task** (SYSTEM, at boot, restart-on-failure) as the service.
  All three scripts (install/update/uninstall) check for elevation first and
  stop with a one-line message if the window is not elevated — before the
  installer enrolls, so a one-time code is never consumed by a run that cannot
  register the task. If an older installer got that far (enrolled, then
  `Register-ScheduledTask: Access is denied`), re-run the same script from an
  elevated PowerShell: enrollment is skipped when the token already exists.
  The command downloads the script to a **file** and runs the file — see
  [Why not `irm … | iex`](#why-not-irm--iex) below. The served `.ps1` files start
  with a UTF-8 BOM and contain only ASCII: Windows PowerShell 5.1 reads a BOM-less
  script in the host's ANSI code page, and a stray UTF-8 em-dash decodes to a `”`
  that PowerShell treats as a quote — the whole file then fails to parse.

Windows/macOS agents don't self-update (that path is systemd-only).

### Why not `irm … | iex`

The Windows command used to be
`powershell -NoProfile -ExecutionPolicy Bypass -Command "irm <url> | iex"`. That
is a *download cradle*: fetch a script and pipe it straight into the interpreter,
behind flags that suppress the profile and the execution policy. Installers do it
because it is short — and so does every PowerShell stager, which is why security
tooling treats the pattern as hostile:

- **On the network.** Emerging Threats ships a rule that matches the flag
  combination in an HTTP response body — *ET ATTACK_RESPONSE PowerShell NoProfile
  Command Received In Powershell Stagers*. It fires on the command text itself, so
  it went off on the **dashboard page** that showed an operator the install
  command, not just on the installer. A customer running BlueEye over plain HTTP
  saw an IPS alert accusing their own BlueEye server of delivering a stager.
- **On the host.** Endpoint AV/EDR blocks or quarantines the same pattern, so the
  install dies half-way through with no useful message.

Both are false positives, and both are avoidable, so the generated commands (and
the comments inside the generated scripts) no longer contain the pattern at all:

- the script is downloaded to a **file** in `%TEMP%` and the file is executed, so
  AMSI and antivirus can scan it, an operator can read it before running it, and
  it can be allowlisted by path;
- the execution policy is relaxed with `Set-ExecutionPolicy Bypass -Scope Process`
  — this PowerShell process only, no admin rights, machine policy untouched —
  instead of the `-ExecutionPolicy Bypass` flag;
- `-NoProfile` is gone. It bought nothing in an elevated admin shell and it is the
  literal token the IPS rule matches on.

Nothing is encoded, hidden or obfuscated, and the integrity story is unchanged:
the download is pinned to the server's certificate fingerprint when one is
configured, and the agent bundle is still verified against the SHA-256 embedded in
the script.

Two things are worth doing on the customer side as well:

- **Serve the dashboard over HTTPS.** The alert above was only possible because
  the install command crossed the network in cleartext on `http://…:3000`, where
  the IPS could read it. Terminate TLS in front of the server and set
  `BLUEEYE_PUBLIC_URL` (and `AGENT_CERT_FINGERPRINT` for a self-signed cert).
- **If the host still cannot download the script**, open
  `https://<server>/enroll/<CODE>/install.ps1?download=1` in a browser, save the
  file, copy it to the host and run it there. The dashboard shows this fallback
  under "Run it in two steps".

### Updating a Windows agent (no re-install)

A Windows agent runs under a Scheduled Task, so the server's one-click Update is
declined on the host. When such an agent is behind, the **Update** button in
Agents hands the operator a copy-paste one-liner instead:

```
<TLS/pin prelude> Invoke-WebRequest -UseBasicParsing -Uri 'https://<server>/enroll/update.ps1' -OutFile "$env:TEMP\blueeye-update.ps1"; Set-ExecutionPolicy Bypass -Scope Process -Force; & "$env:TEMP\blueeye-update.ps1"
```

`GET /api/enroll/update-command?platform=windows-amd64` (operator+) builds it —
`{ oneLiner, steps, os, platform, version, certFingerprint, manual: { downloadUrl, checksum, command } }`.

`update.ps1` is an **update, not an install**:

- it carries **no enrollment code** and never runs `enroll`, so it cannot create a
  second agent on the server;
- it aborts unless the host already has an installed agent *and* a non-empty
  enrollment token — the message points at **Add agent** instead;
- it downloads the source bundle, verifies the embedded SHA-256, stops the
  scheduled task, replaces the code in the install dir, reinstalls production
  dependencies and starts the task again;
- the **state dir** (token + `config.json`) is never touched, so the host keeps its
  identity and reappears in the dashboard on the new version. The existing
  `run-agent.cmd` launcher is preserved across the swap (it lives in the install
  dir), and the scheduled task is only re-registered if it has gone missing.

It finds the agent from the **scheduled task**: the task names the launcher that
runs, and the launcher names the token and the log. A host with a stale second
copy at the default path therefore has the running agent updated, not the copy
(`uninstall.ps1` locates it the same way). `BLUEEYE_INSTALL_DIR` / `_STATE_DIR` /
`_LOG_DIR` still override that, and it honours
the same `BLUEEYE_DRY_RUN` (verify-then-stop) hook as the installer. macOS/Docker
agents still upgrade by re-running their installer on the host.

## Agent source (no binaries)

The installer needs the agent code, which the server serves as a gzipped tarball
packaged from `AGENT_SOURCE_DIR` at startup (SHA-256 computed + cached, embedded
into the install script for verification). Point it at the sibling checkout:

- **Docker Compose** (default): the `server` service already bind-mounts
  `../blueeye-agent` to `/agent-src` and sets `AGENT_SOURCE_DIR=/agent-src`. After
  pulling new agent code, repackage with a restart:

  ```bash
  git -C ../blueeye-agent pull         # update the agent source
  docker compose restart server         # re-packages + re-checksums on boot
  ```

- **Bare Node**: defaults to the sibling `../blueeye-agent`; override with
  `AGENT_SOURCE_DIR=/path/to/blueeye-agent`.

If no source is configured, `/enroll/agent-source.tgz` 404s and the installer
stops with a clear message (it won't half-install). `node_modules`, `.git`,
`dist`, `test*` and `.github` are excluded from the bundle; the Docker build /
Node path installs production deps on the target.

### The bundle is reproducible, and why that matters

The checksum is embedded in the install/update script **when that script is
generated**; the tarball is fetched in a **separate request afterwards**. So the
two only agree while the bytes in between do not change.

A plain `tar` archive of identical source does not hash the same twice — it
records each file's mtime, its uid/gid, and whatever order the directory walk
returned. The mtimes are the one that bites: `git clone` and most deploy tooling
write them fresh, so the same commit packaged twice produced different bytes.
That is what an operator saw as:

```
[blueeye] ERROR: checksum mismatch (expected 9f93…, got 34d5…) - refusing to update
```

on a host that updated perfectly an hour earlier. The refusal is correct — the
inputs were inconsistent.

`agentSourceStore` now pins everything that varies (`--sort=name`, `--mtime=@0`,
`--owner=0 --group=0 --numeric-owner`) and gzips in Node, where the header's
MTIME field is always zero. Same source in, same bytes out. Three things stop
being failure modes:

| before | now |
| --- | --- |
| a restart or reload between the script and the download | the checksum still matches |
| two server replicas, each packaging its own checkout | either one validates the other's script |
| redeploying the same commit | same source, same checksum |

**This needs GNU tar.** The server image installs it (`apk add --no-cache tar`)
because busybox tar rejects every one of those flags. On a host where tar cannot
do it, packaging falls back to a non-reproducible archive rather than serving
nothing — an unstable checksum is bad, no agent source at all is worse — and the
log says so at boot:

```
enroll: this tar cannot build a reproducible archive (…). Falling back …
```

### What a mismatch means now

Reproducible packaging removes the drift the server causes. It cannot remove the
drift something *between* the server and the host causes — a CDN or reverse proxy
that caches the `.tgz` (a static-looking extension) happily hands out a bundle
from an older build, and the mismatch then survives every retry rather than
clearing on its own.

Three things close that:

* every `/enroll` response is `Cache-Control: no-store`, so nothing in the path is
  invited to keep a script or a bundle;
* the scripts ask for the bundle by checksum —
  `GET /enroll/agent-source.tgz?sha=<embedded>`. The URL differs per server build,
  so a cache cannot answer it with older bytes, and a server that HAS repackaged
  since answers **409** instead of serving a tarball the script would then reject;
* `GET /enroll/agent-source.sha256` returns, as one line of plain text, the
  checksum the server serves right now. When verification fails anyway, the script
  reads it and names the side that is stale:

```
[blueeye] ERROR: this script is out of date: it expects agent source 1c59…,
          but the server now serves 55d2… - which is what was just downloaded.
          Re-run the one-liner - it downloads a fresh script carrying the current checksum.
```

versus

```
[blueeye] ERROR: the agent source that arrived is not what the server says it
          serves (expected 1c59…, got 55d2…) - something between this host and the
          server returned a stale or altered copy. Check any proxy or cache in the
          path, then retry.
```

The first is fixed by re-running the one-liner. The second is a cache or proxy in
front of the server, and re-running will not help until it is dealt with; compare
what the host sees with what the server says:

```
curl -s https://<server>/enroll/agent-source.sha256          # from the host
docker compose logs server | grep 'agent source packaged'    # on the server
```

Either way the refusal itself is correct — the inputs were inconsistent, and an
agent is never installed from bytes that were not verified.

## Air-gapped networks

`curl … | sh` only needs to reach **this** server, and the source is served by
this server (not GitHub or a registry). So enrollment works on isolated networks,
as long as the agent machine can reach BlueEye. (The Docker path still needs its
base image — pre-load `node:22-alpine` or use a local registry — and the Node
path needs `npm` reachable; on a fully offline host, pre-stage one of those.)

## Bulk enrollment

A code can be redeemed up to `maxUses` times within its TTL window (both bounded —
there is no unlimited/eternal code). Use it to roll out many machines from one
code, e.g. with Ansible:

```yaml
- hosts: all
  become: true
  tasks:
    - name: Install BlueEye agent
      ansible.builtin.shell: "curl -sSL https://blueeye.example.dk/enroll/<CODE>/install.sh | sh"
      args:
        creates: /opt/blueeye-agent/current/src/index.js   # idempotent
```

## Managing codes

The dashboard's Enrollment page lists every code with a derived status —
`active` (uses left AND time left), `used` (fully consumed) or `expired` (ran
out of time without being used up). `used` wins over `expired`, so the code an
agent actually enrolled with keeps reading `used` once its TTL elapses.

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /enrollment-codes` | operator+ | list codes with their status and the agent(s) each enrolled |
| `POST /enrollment-codes` | operator+ | mint a code (returns the plaintext **once**) |
| `DELETE /enrollment-codes/expired` | admin | **bulk cleanup** — delete every code badged `expired`; answers `{ "deleted": n }` |
| `DELETE /enrollment-codes/:id` | admin | delete one code (404 if it is gone) |

`DELETE /enrollment-codes/expired` deletes exactly the rows the list badges
`expired` (`uses_remaining > 0 AND expires_at <= NOW()`), so a `used` code — the
one an enrolled agent is listed beside — is never swept up. Deleting nothing is
a success (`{ "deleted": 0 }`), not a 404. It is registered before `/:id` so
`expired` is not read as an id. The page's **Delete all expired (n)** button
appears for admins only, and only when there is something to clear; deleting a
code never disconnects an agent, which holds its own permanent token.

## Security

- **Short-lived codes** — default 1 hour (`ENROLLMENT_CODE_TTL_MINUTES`),
  configurable per code; bulk codes are bounded by count *and* time.
- **Codes are not stored in cleartext** (migration 076) — a code is a credential,
  so the database holds only its SHA-256 (`code_hash`, what every lookup matches
  on) plus an AES-256-GCM copy (`code_enc`, via secretBox) that only the
  authenticated `GET /api/enroll/command?codeId=…` endpoint decrypts. A database
  read therefore yields no usable codes, matching how agent tokens have always
  been stored. A code minted *before* that migration still enrolls (its hash was
  backfilled), but its one-liner can no longer be re-displayed — that endpoint
  answers `409` and the operator generates a new code.
- **Checksum always verified** — the installer aborts before building or running
  anything if the downloaded source bundle's SHA-256 doesn't match the embedded
  value. The manual variant shows the URL + checksum so cautious users can inspect
  the bundle first.
- **Certificate pinning** — when the server runs behind TLS, set
  `AGENT_CERT_FINGERPRINT` to its leaf-cert SHA-256. It's embedded into the
  install script and `/enroll/config`; the agent pins it on first contact and
  refuses a mismatching certificate. On plain HTTP (dev) there is nothing to pin.
```
