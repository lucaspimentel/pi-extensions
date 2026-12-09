# Guard Gondolin backend: a macOS VM sandbox for `bash`

Status: **retired and archived (2026-12-08).** The Gondolin backend and all Guard sandbox code were removed; Guard now relies on an external OS sandbox (pi-yolo) and gates the host bash tool by policy. Kept for history only.

Status: **phase 1 (opt-in `bash`) implemented and merged** (`4c7c91d`, PR #14,
2026-12-01), and **workstream 1 (the writable per-call workspace copy)
implemented 2026-12-02**, so the "Phase 1" sections below describe the backend
as it stands today with that change folded in. **Workstream 2 is designed but
not implemented.** The other unimplemented workstreams and "Cross-cutting
decisions" remain proposals: options and trade-offs recorded for later, not
constraints to hold code to. The settled implementation
record lives in `docs/guard-design.md` (the "Opt-in Darwin arm64 Gondolin
backend for `bash`" row and the "Gondolin writable workspace copy, workstream
1" row) and `extensions/guard/README.md` (runtime modes and sandbox file table);
this document restates them and adds the unbuilt work, and does not supersede
them.

## Problem

Guard's sandbox is bubblewrap plus seccomp, so on any non-Linux host
`detectSandboxMode` returns `degraded`: `spawnSandboxed` refuses, `bash` is
denied by name, `python`/`node` are unavailable, and `host_bash` is the only
shell (`extensions/guard/sandbox/detect.ts`, non-Linux branch;
`extensions/guard/sandbox/run.ts:214`). On the primary development host
(macOS arm64) that removes isolated command execution entirely: every build,
test run, and script either needs explicit host authorization or does not
happen. Guard cannot fix this with namespaces, and a container is not a
substitute because guard's contract is a kernel-enforced boundary that never
falls back to host execution.

## Goal

Restore isolated command execution on macOS arm64 without weakening any
existing guarantee: policy still derives access from the active profile, launch
still fails closed, and a failed or cancelled call never runs on the host. The
VM is the execution mechanism only; it is never the authorization layer.

## Phase 1 (settled): opt-in `bash` in a krun VM

### Contract

- Opt-in, `darwin` + `arm64` only: `"gondolin": true` in the user guard
  config, or `PI_GUARD_GONDOLIN=1` as an override for one-off runs
  (`extensions/guard/sandbox/detect.ts:238`,
  `extensions/guard/sandbox/gondolin-assets.ts:32`). Unopted macOS stays
  `degraded`, and `@earendil-works/gondolin` is never imported on Linux or
  unopted macOS. `/guard reload` applies a switch change to a running session.
- Reported as `mode: "reduced"` with `backend: "gondolin"`, not as a new mode
  (`detect.ts:38-44`). `bash` only; `python`/`node` are denied
  (`extensions/guard/policy/decision.ts:765`, `extensions/guard/runtime.ts:283`).
- One fresh VM per `bash` call. The workspace is a bounded, filtered *copy*
  mounted at `/tmp/workspace` (`extensions/guard/sandbox/gondolin-run.ts:26`),
  never the live checkout. It is mounted writable and discarded when the call
  ends, except for a locked session or a write-denied child, which get a
  read-only snapshot (`gondolin-run.ts:151`,
  `extensions/guard/policy/decision.ts:885`; workstream 1).
- Guest scratch is native guest tmpfs; host environment is not forwarded
  (`gondolin-run.ts:166`).
- Zero egress: `netEnabled: true` plus deny-all `httpHooks`,
  `allowWebSockets: false`, `dns: { mode: "synthetic" }`
  (`gondolin-run.ts:114`).
- Fail closed: any probe, staging, launch, or teardown failure reports the
  lower mode or throws; there is no host fallback.

### Decisions, with the alternative each one rejected

| Decision | Alternative rejected, and the evidence that killed it |
|---|---|
| Snapshot copy, not a live mount | A live read-only mount with a path filter leaked fake protected and outside contents through hard-link aliases, and exposed a FIFO, under the case-insensitive host filesystem. Omitting links, multi-link files, and specials from a staged copy passed the same canaries. |
| One fresh VM per call | Reusing a VM is unsafe at this SDK version: `AbortSignal` rejects the host-side promise but does not stop the guest child, and a command that exits *successfully* can leave a background child alive. Closing the VM and verifying the runner PID is gone worked after success, timeout, and active cancellation. |
| Descriptor-relative Python stager | Node's path-based `fs` walk is not race-equivalent: the probe rejected parent-directory replacement before and after open, and a regular-file-to-FIFO swap, only with `dir_fd` / `os.scandir(fd)` / `O_NOFOLLOW` / `fstat` checks. A compiled helper stays an option (see Phase 2). |
| Native guest `/tmp` scratch | Gondolin's `MemoryProvider` scratch reported success for a timestamp update it did not preserve, and its directory owner did not match the guest UID. |
| `new VM(...)`, never `VM.create()` | `VM.create()` can resolve an image over the network; the constructor cannot. Ambient `GONDOLIN_GUEST_DIR`, `GONDOLIN_DEFAULT_IMAGE`, and `GONDOLIN_KRUN_RUNNER` are therefore ignored in favor of a pinned build and digests (`gondolin-assets.ts:32-47`). |
| Guard-owned tool, guard's own boundary | Pi's stock Gondolin example is an SDK reference, not a drop-in: it registers its own `bash`, mounts the live checkout read-write, forwards the supplied environment, and leaves egress on. |
| SDK path, not the Gondolin CLI | The pinned CLI failed before boot looking for `qemu-img` even with `--vmm krun`; the SDK booted `Linux aarch64` on libkrun with a read-only rootfs and mounts under guest `/tmp`. The stock image cannot create `/workspace` on a read-only root. |

### Mechanically enforced properties

- Staging caps: 256 MiB, 20,000 files, depth 64, 10 s
  (`extensions/guard/sandbox/gondolin-stage.ts:17-20`); parent, root, and
  file-to-FIFO swaps and inode/`st_dev` divergence abort before publication.
- Mask matching is compiled from the same `spec.ts` patterns into anchored
  Python regexes with NFC normalization and case folding on Darwin, so guest
  and host agree (`extensions/guard/sandbox/gondolin-stage.ts:71`,
  `extensions/guard/sandbox/spec.ts:273`).
- Sensitive host paths inside the workspace are omitted, and a workspace that
  resolves *into* a sensitive path is rejected
  (`extensions/guard/sandbox/gondolin-stage.ts:99`,
  `extensions/guard/sandbox/host-paths.ts`).
- Teardown is registered before staging starts, policy is revalidated after
  every async gap, and `vm.close()` plus a verified runner exit is awaited on
  success, failure, cancellation, timeout, and preemption
  (`extensions/guard/sandbox/gondolin-run.ts:189` and on). A teardown failure is
  latched and every later call rejects with it
  (`extensions/guard/runtime.ts:102`, `extensions/guard/runtime.ts:365`).
- A writable mount cannot reach the checkout: `bashWorkspaceMode` returns
  `overlay` for every profile whose bwrap counterpart is writable and `ro` for a
  locked session or a write-denied child
  (`extensions/guard/policy/decision.ts:885`),
  `createGondolinWorkspaceProvider` skips the read-only wrapper only for an
  explicit `overlay` (`gondolin-run.ts:151`), and host-side boundary auditing
  stays skipped because the guest can only ever write the per-call copy
  (`extensions/guard/runtime.ts:257`). Provider containment against escaping
  paths is asserted by `tests/guard-gondolin-provider.test.mts`.

### Evidence

- Offline suite on guest Node inside the VM: 39 passed / 0 failed / 3 skipped,
  three runs.
- Cost on the reference host, cached image, staging excluded: 164-188 ms for
  `true` (7 runs), 574-629 ms for the offline suite (3 runs); staging alone
  116-130 ms for 1,000 files / 15.6 MiB.
- Merged with `npx tsc --noEmit` clean, `test:ci` and `test:guard` green, live
  macOS integration suite passing (2 tests, darwin arm64), and GitHub Actions
  green on Node 22 and 26.
- Five review findings were fixed before merge: sensitive descendants in
  snapshots, hung-runner termination past the close deadline, exact mask
  exceptions (`*` escaping), temp image cleanup on validation failure, and
  `-I` isolation for both host Python launches.
- Measured live in a session running under this backend (2026-12-01): the
  workspace mount is read-only (`Read-only file system`), `.git` is absent,
  `example.com` resolves synthetically to `2001:db8::1`, plaintext HTTP and TLS
  to `1.1.1.1:443` both return `403` from the deny-all hooks, UDP/53 times out,
  TCP DNS is reset, and TLS peer certificates are minted by `gondolin-mitm-ca`.
  `connect()` nevertheless succeeds to any address, because the proxy accepts
  the socket before denying the request.

### Known limits and residual risks

- Runner teardown depends on a private child handle inside Gondolin 0.14.0
  (`extensions/guard/sandbox/gondolin-run.ts:80`); a version bump is a review
  event, and the fallback is fail-closed rather than best-effort. See
  workstream 12.
- Failed image staging cleanup is best-effort if the filesystem refuses removal.
- Snapshot cost scales with tree size. Only a metadata estimate exists for this
  repository (~251 regular files / 4.7 MB); no large-repository staging
  benchmark has been run.
- Because it is a copy, host source edits appear only on the next `bash` call,
  and in-guest writes are discarded when the call ends: they never reach the
  checkout, and nothing an in-sandbox build produces survives the call.
- Nothing bounds what a guest writes into the copy. The staging caps bound the
  copy in, and the call timeout plus per-call disposal bound the rest; a write
  quota is deferred (workstream 1).
- A guest can plant host-pointing symlinks inside the copy. Nothing in guard
  follows them (disposal is verified not to), but any later step that walks or
  copies the copy must resolve with nofollow semantics (workstream 1).
- The live integration suite self-skips unless opted in on Darwin arm64, and CI
  runs only on `ubuntu-latest` (Node 22 and 26), so the live suite never runs
  there and the Linux side of the new paths is covered only by the unit suite.
  The provider-level containment probes need no VM and run wherever the
  optional dependency installs (plain `npm ci` on Linux included), but they have
  only been exercised on Darwin arm64 so far.
- The `TODO.md` entry for this work is now split: checked entries record
  workstream 1 and the config switch, and an open entry ("Gondolin VM backend,
  remaining phase-2 scope") points here for the rest. The comparisons it originally asked for are
  spread across the phase-1 sections and the phase-2 workstreams; the credential
  and filesystem-exposure comparison stays its own `TODO.md` entry ("Review
  sandbox credential and filesystem exposure independently of a VM backend").

## Phase 2: candidate workstreams

Each item below names what is missing relative to the bubblewrap backend.
Workstream 1 is implemented and workstream 2 is designed but not implemented;
the remaining options are undecided, and their ordering is a judgment, not a plan.

### 1. Write-through builds (workspace overlays)

**Implemented 2026-12-02** (`b7a1365`); what remains is listed at the end of this
section.

bwrap runs `bash` with a workspace overlay in `full` mode
(`extensions/guard/sandbox/run.ts:271`, `extensions/guard/sandbox/bwrap.ts:188`),
so in-sandbox writes land in a per-launch overlay. Under Gondolin v1 the
workspace was `ro` (`extensions/guard/policy/decision.ts:885`), which ruled
out `dotnet build`, a test run that writes artifacts, and any formatter.

Spiked 2026-12-02 on the reference host (Gondolin 0.14.0, darwin arm64, using
guard's real staging path and VM options): the mount is writable by dropping the
`ReadonlyProvider` wrapper, `new RealFSProvider(stagedDir)` in place of
`new ReadonlyProvider(new RealFSProvider(stagedDir))`
(`extensions/guard/sandbox/gondolin-run.ts:151`). `rootfs: { mode: "readonly" }`
does not constrain a VFS mount, and there is no server-side read-only gate. In
one guest call, directories were created, files written, appended and renamed
into a subdirectory, and a staged file deleted; every write was visible in the
host-side copy, and the source checkout was byte-identical afterwards. Because
the writable mount is the already-filtered copy, masks and prunes still hold.

The cheapest shape is consequently guard's own disposable copy, which is the
bwrap overlay precedent (`extensions/guard/runtime.ts:257`: "overlay writes are
not escaped workspace writes"): the guest writes into a directory guard owns,
nothing is promoted to the checkout, and the host-side audit contract is
unchanged. This item is therefore NOT blocked on workstream 8. Workstream 8 is a
prerequisite only for a variant that writes the live checkout or copies the
writable layer back into it.

Containment was probed at the provider level, which is the level a hostile guest
kernel speaks at, plus a guest-side battery: 39 provider cases and every guest
shape held. Every `..` form was refused with `ENOENT` across write, open, mkdir,
rmdir, rename, unlink, chmod, copyFile, link, realpath and read; reads of files
outside the root, and hardlinks pointing outside, were refused; an escaping
symlink target can be created but every read or write through it is refused by
realpath containment, and an escaping link name is refused outright. From
inside the guest, `..` and absolute paths land in the guest's own `/tmp` or on
the read-only rootfs, never beside the host copy. Two outside canaries compared
whole-tree before and after were unchanged, which catches an escaped deletion as
well as an escaped creation.

Two behaviors to carry forward rather than rediscover:

- `..` after a symlink component is collapsed lexically, not POSIX-style, so one
  probe wrote into the mount root where POSIX would have gone to the link
  target's parent. Both outcomes stay in-root; in-sandbox tools may see
  non-POSIX results for symlinked paths.
- A guest can plant host-pointing symlinks inside the copy (verified: the link
  is created on the host). Nothing in guard follows them today, and
  `staged.cleanup()` was verified not to follow one. Any future step that walks
  or copies this directory MUST resolve with nofollow semantics: a promotion or
  audit pass written as a following copy turns a planted link into an arbitrary
  host read.

Decided 2026-12-02: the layer is per-call, nothing is promoted to the checkout in
this landing, and every non-raw profile gets the writable copy while a locked
session and a write-denied child keep the read-only snapshot
(`extensions/guard/README.md:392`'s sandbox workspace column still describes
bwrap; the Gondolin footnote below the profile table states this mapping).

Still open here: whether writes ever promote into the checkout (bwrap does not),
which is the only variant that needs workstream 8; whether a per-session copy is
worth its lifecycle cost (workstream 5); and a write quota for the copy. A
writable copy buys mutating commands that run, not artifacts that persist.

### 2. Host `readRoots` and grants

**Design settled; not implemented.** Read roots are filtered and ro-bound 1:1
under bwrap (`extensions/guard/sandbox/run.ts:287`,
`extensions/guard/sandbox/bwrap.ts:345`) and are named in `request_read_access`
grants. Gondolin currently mounts only the workspace snapshot.

- Automatically expose eligible configured roots and approved session or
  persistent grants as live, read-only mounts at their host-absolute paths.
  Host changes may become visible during a call; no stable per-call view is
  promised. Keep existing grant lifetimes, policy transitions and preemption;
  never replay a command.
- Retain existing root eligibility filtering and report rejected roots. If an
  eligible root cannot be mounted, fail the `bash` call with a diagnostic;
  never fall back to host execution. An ancestor of the workspace may be
  mounted.
- Apply workspace-style secret masks, protected-path checks and directory
  prunes, including `.git`. Reject special files and multi-link files. Permit
  symlinks only to targets within the root, checking both link and resolved
  target against masks and protected paths. Deny affected access on filter
  errors. These checks are **best effort**, not a confidentiality boundary:
  concurrent host changes and aliases can defeat path-based checks.
- Mount the existing filtered, disposable workspace copy at its host-absolute
  path instead of `/tmp/workspace`, with the workspace mount taking precedence
  over an ancestor root. Update the guest cwd and model guidance accordingly.
  Fail closed if the host path conflicts with a guest system path or cannot be
  mounted. Aliases through an ancestor can still expose the original checkout.
- Warn users and the model when live roots are active, including the weaker
  disclosure boundary in grant approval and sandbox guidance. Existing
  configured roots become live automatically; no separate opt-in is required.
- Verify guest mount paths and nested precedence, filtering and read-only
  behavior, grant transitions, and failure paths in addition to unit coverage.
  If the pinned provider cannot implement the agreed filters, stop and revisit
  the design rather than silently dropping them or switching to snapshots.

Workspace write-through is a separate future design. This workstream does not
authorize writes to host roots or promotion of the disposable workspace copy.

### 3. Persistent `python`/`node` workers

This is the only route back to `python`/`node` on macOS; until it lands, `bash`
is the whole of the sandbox there. The workers need an extra pipe FD (fd 3 for
the protocol) and workspace overlays
(`extensions/guard/tools/worker-launch.ts:58`,
`extensions/guard/sandbox/spec.ts:216-240`,
`extensions/guard/policy/decision.ts:765`). A VM can carry the FD, but the
workspace is a per-call copy (workstream 1) with no persistent process across
calls, and each `bash` call gets a fresh VM. Options:
a per-session VM kept warm for workers only; a single-VM-per-session model with
the snapshot refreshed on demand; or leave workers macOS-host-only. Trade-off:
VM reuse reintroduces exactly the containment question v1 answered by starting
fresh, so it needs its own containment argument, not just a latency one.

### 4. `.git` and VCS state

`.git` is force-pruned from every snapshot
(`extensions/guard/sandbox/gondolin-stage.ts:128`, `prune_names` plus `.git`),
and the
always-appended notice points the model at `git_read`. Options: keep pruning;
stage a filtered `.git` subset (refs, index, HEAD, packed objects) with its own
size cap; or mount objects read-only while hiding everything writable.
Trade-off: a coarse `.git` exclusion blocks legitimate in-sandbox `git status`,
`git diff`, and `git log`, which are the reads an agent performs constantly,
while staging `.git` can be far larger than the working tree and re-introduces
the masking problem for repository config and hooks.

### 5. VM lifecycle cost

At 164-188 ms per call, boot is acceptable for a build but not for a burst of
small reads. Options: keep one-VM-per-call; a per-session VM with an explicit
"snapshot is now stale" refresh; a small pool. Trade-off: every reuse model has
to state what is isolated between calls, which is the property v1 chose to buy
with the per-call boot.

### 6. Large-repository staging

Staging is a full filtered copy per call. The 1,000-file probe is 116-130 ms;
nothing larger has been measured. Options: keep copy-per-call; an APFS clonefile
copy of the snapshot root plus a filtered overlay of changes; incremental
refresh keyed on a scan. Trade-off: clone is cheap and fast on APFS but changes
what "filtered" means for files added between calls, and any caching scheme
inherits a staleness contract that has to be visible to the model.

### 7. Host-mediated egress

Today egress is denied outright and network work routes to `host_bash`. Options:
keep no-network; allow a curated allowlist through the existing HTTP hook
layer; a package-registry proxy for `dotnet restore` and friends; per-command
opt-in network. Trade-off (inference, from the hook API
surface plus the observed MITM behavior rather than from Gondolin's security
doc): the proxy is hook-based rather than route-based, so an allowlist may be
cheaper to express here than over bwrap's all-or-nothing network namespace, and
per-request hooks may make egress easier to audit than an open netns; the
counter-direction is that a TLS-terminating proxy holds whatever the guest
sends it, so any allowlisted endpoint can receive guest-readable data. One
measurement matters for any experiment: a successful `connect()` inside the
guest is not an egress signal, because the proxy accepts every socket before
deciding, and only a request that needs a response reveals the denial
(measured 2026-12-01). Decision needed: destination and private-address policy,
DNS and redirect handling, credential scoping, and whether an allowlisted
endpoint may receive guest-readable data.

Tracker: the `TODO.md` entry "7. Later: investigate optional host-mediated
network access for sandboxed executors", which names Gondolin's network security
model as the reference and owns the deliverable (a written spec before any
implementation); this section records the options and the measurement caveat.

### 8. Protected-path audit and quarantine

Host-side boundary auditing is skipped under Gondolin because the guest can only
ever write the per-call copy, never the checkout
(`extensions/guard/runtime.ts:260`). That argument does not rest on the mount
being read-only: it holds for the writable copy too (workstream 1), whose writes
are discarded with it, and it is the one the bwrap overlay case makes at
`runtime.ts:257`, since the audit is host-view only. It becomes false the moment
a design writes the live workspace or promotes a writable layer back into it.
Options for that variant: reuse `snapshotProtected` plus the quarantine
directory over the promoted set; a VM-internal equivalent; or make promotion
conditional on the audit being available. Decision needed: whether any writable
Gondolin design promotes at all; if one does, this audit is a prerequisite
rather than a follow-up.

### 9. Enablement, packaging, and CI

**Switch implemented 2026-12-02**; what remains open is listed at the end of
this section.

The switch is the user-config boolean `"gondolin"`, user scope only so a
checkout cannot pick the sandbox backend, with `PI_GUARD_GONDOLIN=1` kept as an
override for one-off runs and CI. The resolved value is part of the detection
cache key, and `/guard reload` re-reads the config before detecting, so a
session changes backends without a restart. Deciding this also settled where the
value belongs: a profile would have pulled a second backend into profile
semantics, and a project key would have let a repository choose it.

Still open here: enable by default once the asset probe is cheap and the
prerequisites are detected rather than documented (the probe resolves a package
and verifies image digests, and the guest image has to be cached), packaging,
and a way for the integration suite to run somewhere other than a developer's
arm64 Mac, or its skips will keep hiding regressions.

### 10. Guest image contents and toolchain provenance

The image is pinned by build ID and digests, but its contents are upstream's:
the guest carries `curl`, `wget`, `nc`, `python3`, and Node, and no .NET SDK. So
write-through on its own does not make an in-sandbox `dotnet build` possible.
Options: accept upstream contents and require any toolchain to arrive through
the snapshot; build a guard-owned image with its own digests and provenance; or
mount host toolchain directories read-only, the way bwrap does with
`TOOLCHAIN_PATH_DIRS` (`extensions/guard/sandbox/spec.ts:180`). Trade-off:
mounting host toolchains is the cheapest route to usable builds and the largest
widening of what the guest can read; a guard-owned image moves supply-chain
trust onto this repository. Decision needed: who owns image contents, and how a
rebuilt image updates the pinned digests in
`extensions/guard/sandbox/gondolin-assets.ts:40-52`.

### 11. Subagent inheritance and profile propagation

Subagents inherit the parent profile through `PI_GUARD_INHERIT`
(`extensions/guard/policy/inheritance.ts:21`, consumed at
`extensions/guard/policy/decision.ts:118`). Phase 1 changed nothing there, so a
child on macOS inherits the same backend as its parent. Open questions: whether
an inherited constraint should also be able to force `bash` denial for a
read-only child, and whether a child's snapshot should be taken from the same
workspace while the parent session is mid-edit. Evidence needed: the existing
inheritance tests plus a live child-dispatch run under the backend.

### 12. The private child-handle dependency

Teardown reaches `vm.server.controller.child` through a structural cast
(`extensions/guard/sandbox/gondolin-run.ts:80`), which is what makes verified
runner exit possible and what makes a Gondolin upgrade a review event. Options:
upstream a public accessor and pin to the version that has it; keep the cast and
add a version-bump checklist plus a test that fails loudly when the shape
changes; or drop PID verification and accept a weaker containment argument.
Decision needed: whether guard may depend on an internal, and what the drift
test looks like.

## Cross-cutting decisions to settle

1. Does a VM mount that guard controls count as satisfying the audit and
   protected-path contracts, or must every write pass through host-side guard
   code? (Decides workstreams 2 and 8. Workstream 1 answered it for the
   non-promoting case: a guard-owned per-call copy cannot write the checkout, so
   it needs no audit. The question returns only for a design that writes the
   live workspace or promotes the copy back into it.)
2. What is the isolation unit: a call, a session, or a workspace? (Decides 3 and
   5.)
3. Which of `.git`, read roots, and workers are necessary for the backend to be
   worth enabling by default, versus nice to have? (Decides ordering.)
4. Is "no external network" still a hard invariant for sandboxed executors, or
   does the proxy model justify a narrow allowlist? (Decides 7.)

## Non-goals

- Replacing bwrap on Linux. The VM is a second backend for hosts that cannot
  run bwrap, not a migration target, and no Linux behavior may change.
- Making the VM the authorization layer. Profiles, rules, grants, and the
  fail-closed launch contract stay host-side and unchanged.
- Windows. Guard's Windows story is `host_bash` and the pwsh tier and is out of
  scope here.

## Verification plan for any phase-2 workstream

- Snapshot and staging changes: the race probes from phase 1 (parent
  replacement before and after open, regular-file-to-FIFO swap, inode/`st_dev`
  divergence, byte/count/depth/time cap overflow before publication) must keep
  passing, plus new probes for whatever the change adds.
- Writable-mount changes: the escape probes from the 2026-12-02 spike (all `..`
  forms across the mutating calls, escaping symlink targets and escaping link
  names, reads and hardlinks outside the root, and two outside canaries compared
  whole-tree) landed in `tests/guard-gondolin-provider.test.mts`, which needs no
  VM and self-skips where the optional dependency is absent. Keep it green, and
  give any code that walks or copies the writable layer a probe that plants a
  host-pointing symlink in it.
- Lifecycle changes: regression coverage for cancellation during asynchronous
  staging and start, a successful command leaving descendants, no stale start
  after revocation, and closed VMs refusing reuse
  (`tests/guard-gondolin.test.mts` holds these today).
- Guest-visible contracts: every change to mounts, env, scratch, or network
  policy needs the matching `guard_state`, tool-description, failure-hint, and
  README edits in the same change, since the model's routing decisions come
  from that prose (`extensions/guard/tools/shell.ts`).
- Live coverage: extend `tests/guard-gondolin-integration.test.mts` for
  anything that only manifests on a real `krun` boot, and state a CI story for
  it rather than leaving it opt-in and local.

## References

- `docs/guard-design.md`, "Opt-in Darwin arm64 Gondolin backend for `bash`"
  (settled record of phase 1).
- `extensions/guard/README.md`, runtime modes table and sandbox file table.
- `TODO.md`, the checked entry recording workstream 1, the "Gondolin VM
  backend, remaining phase-2 scope" entry (the tracker for this document's open
  scope), and the "7. Later: investigate optional host-mediated network access
  for sandboxed executors" entry (workstream 7).
- `extensions/guard/sandbox/gondolin-assets.ts`, `gondolin-stage.py`,
  `gondolin-stage.ts`, `gondolin-run.ts`.
- PR #14 (`lucaspimentel/pi-extensions`), merged 2026-12-01, for the review
  findings and CI evidence.
- Gondolin upstream: `docs/security.md` (network security model) and the
  libkrun runner requirements, as cited by the two `TODO.md` entries above.
