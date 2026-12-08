# Plan: fix the known limitations

Status: approved by the user; revised after plan review (rev 6b). Steps 0-5 done on branch `limitations`; not merged. In progress
on branch `limitations`.

The limitations listed after the quality cleanup share four root causes. The
plan fixes the causes, in order, each behind the regression tests from step 0.
Unrelated `bug.md` fixes land as their own commits, not inside the refactors.

## Correctness levels (agreed after steps 1 to 5)

- **Data** (storage locks, persisted choices and pointers, comment and
  review writes, anything written to disk): never write or persist
  anything wrong, at any interleaving. Strict.
- **Display-only state** (selector labels and lists, availability,
  transient placement): correct after the next notice or refresh, and
  never a cause of wrong persisted data. A finding that only shows a
  transient wrong display that self-corrects is recorded as a limit, not
  fixed.

Brief reviewers on these levels before reviewing concurrency changes. Do not
block on a display-only issue that meets the rule above: requiring the display
to be correct at every instant led to four to seven review rounds per step,
with each fix exposing another rare timing case.

## Step 0 — race probes become tests

The review sidecars' probe scripts (`.git/captures/slot7/*.cjs`,
`~/.cache/pi-tmp/offline-review-slot6/captures/*.cjs`) are rewritten as
readable, deterministic tests in `test/races/`, discovered by `npm test`
(verified by a deliberately failing nested test failing `npm run check`).
Fixed behaviour must pass; known limitations are `todo` until their step.

## Step 1 — explicit ownership in ReviewSession

Replace the flag family (`refsCheckDeferred`, `headCheckDeferred`,
`staleReloadDeferred`, `lateRestoreDeferred`, `pendingOpen`,
`settledGeneration`, retry waiters) with three explicit concepts.

1. **Requests** — things the user asked for: mode open, base pick, saved-review
   activation, worktree pick, Refresh (Changed Files / Comments), Delete,
   Clear, Clear All. Priority comes from the source (user action), never from
   `quiet`, which only controls messages.
   - One current request. Starting one immediately revokes the previous
     request's right to publish (its generation), without waiting for the
     previous request's Git call or dialog to return.
   - A request resolves exactly once: applied, failed or superseded. Its
     retries belong to it and run while it is unresolved (they are not
     background work).
   - Destructive commands take ownership when confirmed, and revalidate their
     target then. A dialog answered after supersession or disposal does
     nothing (no delete, checkout, persist or clear).
   - A request records its target review once known.
   - Superseding a request settles **its caller's promise** as `superseded`
     immediately, even if its Git call or dialog never returns.
   - A destructive dialog captures its generation when displayed; on a late
     answer (newer request, disposal) it does nothing.
   - A worktree pick is captured as a request at the webview click, before
     `selectWorktree()` awaits Git; the resulting selection event (and the
     automatic fallback to Local) is an input, not a second request.
2. **Inputs** — facts that changed: checkout (named or detached), HEAD,
   refs, comments file (per review id), working tree (per worktree root),
   worktree selection, repository opened late. Each notice records its
   revision **when it arrives**. An input change that invalidates the
   current request's assumptions revokes that request at once (for example a
   checkout during a mode open restarts that mode for the new branch; a
   checkout never retargets an explicitly selected saved branch review).
3. **Refresh work** — derived from inputs: re-prepare the comparison, reload
   comments in place, follow moved refs, late restore. Coalesced per key
   (review id, worktree root) keeping the latest revision; runs only while
   no request is unresolved; publishes only if the review, plan and input
   revision it read are still current; a refresh never revokes a request.
   A request that preempts running refresh work revokes it.
4. **Disposal** revokes everything; nothing starts, prompts, persists or
   publishes afterwards.

Tests must cover both orders: input/refresh arriving during a request, and a
request preempting running refresh work.

## Step 2 — a commit point for choices; invalidation by request

- An explicit choice (base pick, mode open, saved-review activation) is
  prepared first, then persisted under the registry lock (active pointer,
  preferred base), then the prepared result is published synchronously. If
  persisting fails, nothing is published and the selector shows the
  displayed comparison. If publishing fails after persisting, this window
  retries **its own committed choice** (not the shared startup pointer), and
  until then every review mutation must match the displayed plan's review id. No shared state is
  ever rolled back, which removes the same-base cross-window overwrite and
  the drift after a failed deferred retry.
- Deleting a review revokes requests whose target is (or resolves to) that
  review's comparison identity. Revocation is tied to those requests, not a
  timer: a new open started after the deletion is unaffected.
- A base change for a review whose target branch was deleted creates the new
  pair from **that review's** fallback target commit (new `ReviewRegistry`
  API taking explicit commits).

## Step 3 — locks: fail closed, reclaim only on the same kernel boot

Automatic takeover by lease cannot guarantee exclusion (synchronous lock
bodies cannot renew; a suspended process can resume and publish over its
successor), and a dead *recorded* process does not prove the lock *now* at
the path is safe to remove. So:

- **Owner identity.** A lock record stores token, pid, process start time,
  kernel boot id (Linux `/proc/sys/kernel/random/boot_id`) and PID namespace
  inode, plus creation time. Records lacking any of these (other platforms,
  legacy records) are never reclaimed automatically.
- **Automatic reclaim** only with matching boot id and PID namespace and a
  dead pid (or one whose start time differs). It runs under an exclusive
  reclaim marker (`<lock>.reclaim`, created with `wx`), re-reads the record
  under the marker, and removes it only if the token is unchanged; a second
  reclaimer that finds the marker or a changed token backs off. Tested with
  two reclaimers and a live new owner.
- **Otherwise fail closed**: the operation reports the owner (pid, age,
  host). **Offline Review: Reset Storage Lock** clears it after a
  confirmation that all other windows are closed; it refuses a provably live
  local owner and abandons the reset if the token changed since confirmation.
- **Scope and order.** Workspace comments keep their own lock. For reviews,
  upgraded writers use **the registry lock for every review-bucket
  mutation** (comment writes, deletion, Clear All) plus the existing review
  lock for comment read-modify-write, always acquired registry → review.
  Membership is checked with a **strict** registry read under the registry
  lock. Clear All deletes exactly the reviews it read under that lock;
  concurrent creates wait for it. This closes the delete-vs-write orphan.
- **Compatibility.** Lock paths are unchanged. Old windows neither take the
  registry lock for comment writes nor understand the new record fields, so
  **all windows must run the new version** (stated in the README's Storage section; the
  extension shows a one-time notice if it sees an old-format record).
  Separate-process tests: takeover refusal across namespaces, same-boot dead
  owner reclaim, PID reuse, two reclaimers, delete/write and Clear All
  interleaves.

**Rev 4 amendments (plan review before implementation):**
- Automatic reclaim only with a matching boot id and PID namespace **and**
  `kill(pid, 0)` failing with `ESRCH`. No start-time comparison: time
  namespaces make `/proc/<pid>/stat` start time reader-relative, so a live
  owner can look different. `EPERM`, unreadable procfs and live PIDs fail
  closed.
- A lock created with `wx` but never given a token, and an orphan
  `.reclaim` marker, are never age-reclaimed. Both are cleared only by
  the quiescent Reset Storage Lock: writers stopped on every host sharing
  the workspace, resets serialised, and the exact entry shown at
  confirmation revalidated before removal. The existing test expecting
  automatic recovery of an old malformed lock changes accordingly.
- Clear All deletes the intersection of the confirmed ids and current
  membership, read under the registry lock.
- The strict membership check reads the registry directly under the
  registry lock (ENOENT vs access/parse failure distinguished) and holds
  that lock through bucket publication; the existing pre-lock reread is
  not sufficient.
- Measured (1b57981, separate holder process, three samples): with a
  holder keeping the lock 150 ms, a contending window waited 151 ms and
  held it 7-29 ms; extension-host timer delay during the contended
  acquisition was 159-181 ms, because acquisition waits synchronously
  (Atomics.wait, up to the 1 s timeout). Uncontended comment writes take
  the registry and review locks without waiting.

**Accepted limit (found in review, not fixed):** on Linux, the
workspace-comments lock path is relative to an open directory descriptor
(`/proc/self/fd/N/...`). A release that fails for lack of descriptors is
retried only under the same path, so if the directory reopens on another
descriptor the stale entry blocks workspace-comment writes until the
extension host restarts, after which the dead owner is reclaimed. Review
and registry locks, and their reclaim markers, retry the failed release.

## Step 4 — anchors resolved against what is displayed

Instead of capturing and serving file bytes (memory, lifetime and
invalidation costs), comment threads in an open working-tree document are
placed by resolving anchors against that document's current text (the bytes
the editor shows), keyed by the exact `git-local-review` URI, plan id and
document version, and reconciled on open, change and close; a delayed disk
projection is discarded if the file opened or changed meanwhile. The same
projection feeds the controller, file badges and the LM tool. Thread
reloads preserve each thread's collapsed state (today `loadAllThreads()`
recreates threads expanded). Unopened files
keep on-demand resolution. Staleness of the changed-file list compares
content hashes as well as path, status and checkout (fixes the reset-pair
case). After a comment mutation the controller re-renders from the snapshot
it committed under lock, guarded by revision, so a merged foreign reply in
any thread appears.

**Rev 5 amendment (after five review rounds on content staleness):** the
hash moves off the changed-file list and onto the projection. Invariant: a
closed file's projection records the hash of the exact bytes it was
computed from.
1. The changed-file staleness key is path, status and checkout only. No
   content hash on the list, so no baseline learning, and the first
   comment on a file never replaces the plan.
2. On a HEAD or refs check, and on comment reload, each closed annotated
   file is read once; its bytes are hashed and compared with the hash on
   its projection. On a mismatch it is re-projected from those same bytes,
   which records their hash. Open files use editor text and document
   version, with no hash. Unannotated files are not read.
3. A failed read marks that file's placement unavailable to consumers
   (controller, badges, LM tool); the last hash is kept only as a cache
   for recovery, and a per-file retry stays pending independently of the
   comment revision. Decisions are per file, never aggregated.
4. Results apply by thread id under the existing revision guard; a file's
   projection list is never replaced wholesale, so threads added while a
   check ran are kept.
5. Open diffs of the current plan still get a content-provider change on
   HEAD reconciliation, so unannotated open tabs show current bytes.
6. Disk reads are ordered per exact plan and document URI on every path
   (close, HEAD/refs check, comment reload): only the newest read for a
   URI may publish, in either completion order, and a reopen in between
   wins.
7. Membership and bodies always come from the latest comment snapshot.
   The single read is compared with each thread's own projection hash;
   it supplies only placement and hash, applied to a still-present thread
   whose authored anchor is unchanged.
8. Cost bound: the anchor scan reads each closed annotated file once per
   check (however many threads) and never reads closed unannotated files.
   HEAD reconciliation's refresh of open diffs is separate.

**Accepted limit (found in review, pre-existing):** if a linked checkout
moves to a branch during a Git outage and that branch's review is deleted
*before Git recovers*, the recovery follow can recreate it. The deletion
cannot read the checkout, and the follow raised on recovery carries a newer
notice than the provisional exclusion. Deleting after recovery, or during
the retry delay, is honoured.

## Step 5 — honest selector during Git outages

GitService distinguishes "Git unavailable" from detached HEAD and empty
branch lists (some methods currently map failures to `undefined`/`[]`). The
selector shows "Git unavailable" with Retry.

**Rev 6 amendment (after four review rounds on selector coordination).**
Earlier designs decided which *kind of read* may publish availability;
each move of that ownership stranded a case. Contract:
1. State is per component: checkout, local branches, remote branches,
   worktrees. Each has its own read sequence, last good value and failed
   flag.
2. Any read (dropdown, worktree picker, full state) publishes only the
   components it fetched, and only where its ticket is still the newest
   for that component. A full read is a batch of component reads; review
   state changes do not cancel component reads.
3. "Git unavailable" (and "Remote branches unavailable", and Retry) is
   derived from the failed flags after every publication. No read owns it.
4. A failed component keeps its last good value; nothing is inferred from
   a failed list (the displayed base is not recomputed from it).
5. Notices are level-triggered. A notice counter is stamped at each read's
   start. A notice with nothing in flight and any component failed starts
   a full read; when a read finishes, a full read is started if any
   component is failed and a notice arrived since that read began. At most
   one full read in flight and one pending (coalesced).
6. Recovery transition: a full read that clears the last failure and saw a
   notice during it re-checks once, so a checkout change during recovery
   is not published as healthy.

Plan-review additions (rev 6b):
7. Serviced notices: each full read records, at its start, the newest
   notice number it services. A completion may demand a full read only for
   a notice newer than the newest serviced one; an older read's completion
   never spends the same notice again.
8. Verification is tracked independently of which read clears a failure.
   A checkout value from a read that started before the latest notice is
   unverified: publish it, but demand one verification full read. While
   recovering from a failure, the selector reports healthy only once a
   checkout read started after the latest notice has succeeded (tests
   assert it is never posted as healthy with the pre-notice checkout). In
   a healthy repository the view keeps showing the last value during the
   re-check, per the correctness levels.
9. A review publication (setReviewState) counts as a notice, healthy or not.
10. Manual Retry queues behind a running full read; the read it starts
    satisfies pending automatic demand.
11. Components distinguish not loaded, failed and successful (possibly
    empty). Display-base inference reruns when checkout arrives after
    branches, never runs from a failed or not-loaded list, and is
    discarded if its inputs or review state changed.
12. getBranches exposes local and remote outcomes separately (not
    attempted, failed, successful). On remote failure, cached remotes stay
    omitted, as today.

Costs (agreed trade-offs; findings that contradict them are rejected):
- Healthy, steady status traffic: zero selector reads from recovery, plus
  at most one re-check at the recovery transition.
- Persistent outage: one full read per batch of notices that arrived
  after the last serviced one (one in flight, one pending), no timer; a
  finite burst inside one failing read costs one follow-up. Manual Retry
  always reads.
- Measured by tests with gated reads, counting full-read starts, peak
  concurrency and Git calls.

Accepted display-only limits (self-correcting, per the correctness levels):
- A notice that arrives during a full read demands one verification read,
  so notices faster than one checkout read (for example every 12 ms
  against a 45 ms read) chain verification reads back to back while the
  traffic lasts. In a healthy repository the view keeps showing the last
  value during these re-checks; "Git unavailable" is shown only while
  recovering from a real failure.
- A dropdown failure that lands just after a review opens can briefly show
  Retry; the review publication already queues the recovery read.

Case table (all four rounds; each becomes a test):
| # | Case | Rule |
|---|---|---|
| 1 | Review opens after recovery, no notice: still unavailable | 5 (setReviewState with failures starts a full read) |
| 2 | Retry superseded by a state update never reruns | 2, 5 |
| 3 | Notice during a running retry dropped | 5 |
| 4 | Older dropdown read erases newer list | 2 |
| 5 | Late repository discovery leaves unavailable | 5 (discovery counts as a notice) |
| 6 | Old dropdown failure after a successful review open | 2, 3 |
| 7 | Obsolete auto retry supersedes manual Retry (3 reads) | 2, 5 |
| 8 | Status traffic after recovery keeps reading | costs, 6 |
| 9 | Dropdown focus during initial load blanks default base | 2, 4 |
| 10 | List-only success drops the checkout recovery notice | 3, 5 |
| 11 | Branch read cancels a worktree read (removed worktree stays) | 2 |
| 12 | Checkout change during successful recovery published as healthy | 6 |
| 13 | State change cancels an in-flight branch list | 2 |
| 14 | Dropdown discovers an outage, no Retry shown | 3 |
| 15 | Notice during the first failing full read ignored | 5 (stamp at start, not on published state) |
| 16 | Notice during a failing follow-up discarded | 5 |
| 17 | Older full read contradicts a newer successful list read | 2 |
| 18 | Failed branch list blanks a known preferred base | 4 |

## Verification

Every step: `npm run check` including `test/races/`, a pi diff review, the
step's `todo` limitations turned into passing tests. Step 3 adds
separate-process lock tests. Measure two-window lock hold/wait time and
refresh latency before and after step 3 and step 4.
