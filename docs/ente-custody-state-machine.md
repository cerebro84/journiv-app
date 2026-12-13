# Ente custody model (phase 2c)

**Status: implemented.** The layout below is what `frontend/src/lib/ente/account.ts`
does as of the per-token change. Drafts 1–6 of this document specified a shared
record and were all rejected; the resolution was to remove the shared cell
rather than keep specifying how to coordinate it.

## 1. The problem drafts 1–6 could not solve

Web Storage has no compare-and-set. With one `ente:device` value:

- two tabs could each read "absent", each write, and each read back their own
  value — a record vanished with nothing able to notice;
- the pending list was a JSON array, so two confirmations could both read `[]`
  and one would overwrite the other's marker.

Every draft answered that with more rules (park first, tombstones, a revoked
list, a per-token mutex, trust windows). Each new rule was defeated by the
same primitive. Six review rounds found a fresh instance every time.

## 2. The layout that removes it

| purpose | key | store | holds |
|---|---|---|---|
| live session | `ente:account` | `sessionStorage` | one `AccountSession` |
| remembered record | `ente:device:<token>` | `localStorage` | one record, **per token** |
| pending revocation | `ente:pending:<token>` | `sessionStorage` | that token, **per token** |

`<token>` is the museum token, used verbatim when it is safe in a storage key
(standard base64, padding included). Anything else is hex-encoded **behind an
`h:` prefix**, because an unprefixed hex form collides with a literal token:
`hex("abc")` is `616263`, which is itself a perfectly valid literal token, and
`hex("a/b")` is `612f62`, likewise — so without a prefix the encoded form of
one token can equal the verbatim form of another. The prefix makes the two forms disjoint
rather than merely unlikely to meet. A record whose key does not name its own
token is **ignored on read**, so a hand-edited key can never cause a different
token's record to be deleted.

There is no shared list and no shared cell. **A write for token A addresses a
different key than a write for token B**, so the lost-update family is not
detected after the fact — it is unwritable.

## 3. The promise

> A token that is on disk stays on disk until it is confirmed revoked, or until
> the user asks for it to be deleted — and every deletion is either
> confirmed-revoked or said out loud.

It is scoped to the record phase 2c adds. Phase 2a's tab-scoped session is
unchanged and documented in `docs/ente-integration.md`; a session that is not
remembered has no disk copy by design.

## 4. Rules the code enforces

**P1 — one key per token.** `rememberDevice`, `forgetDevice(token)`,
`markRevocationPending`, `clearPendingRevocation` each touch exactly one key.

**P2 — deletion names a token.** There is no "delete the record" call.
`forgetDevice(token)` drops that token's record and nothing else, so signing
out of one account cannot delete another tab's remembered sign-in.

**P3 — Sign out drops only its own record.** `clearAccountSession()` reads the
session token *before* clearing the session, then calls `forgetDevice` for that
token alone. Another token's record and every pending entry survive.

**P3b — every record that is dropped is revoked first, unless it is the live
one.** Forgetting a *locked* device and forgetting the *other* remembered
records both park the token, call museum's `/users/logout`, and drop the
record only on confirmation (or once the park is durable, which hands the
retry to the warning row). Deleting the record alone would be worse than
leaving it listed: the handle would go and the session it names would stay
open. The one record never revoked this way is the token of the session in the
tab you are using — that one is Sign out's.

**A confirmation clears that token's park wherever it came from.**
`revokeAccountToken` removes the pending entry on success, so one action's
success cancels another action's park for the same token (a double-clicked
Sign out, a Forget racing a Sign out). Without that rule the warning row would
offer a retry for a token museum has just deleted — and Retry would answer
`already_revoked`, so the row would vanish only when someone clicked it.

**P4 — a refused write is visible, and a later success is visible again.** A
park whose `setItem` throws is held in memory for the page load and reported as
not durable (`isRevocationDurable(token)`), so the UI can say the record is the
surviving copy; the pending read unions storage with that memory set, so a
refused write does not silently lose the retry. A **successful** park clears
that flag, because the flag is what decides whether the remembered record is
kept — leaving it set after a success would keep a record that no longer needs
keeping and tell the user it is not safely parked when it is.

**P5 — an operation that can be overtaken by another tab re-reads storage
when it commits.** The unlock commit does exactly that
(`readRememberedDeviceFromStorage`) and refuses if the record changed. Forget
and Sign out work from the reactive snapshot and the session token: they are
token-named, so a stale snapshot can at worst retry a token that another tab
already revoked — and museum answers that retry with its own dead-token 401,
which the proxy reports as `already_revoked` (see §6), so the retry terminates
instead of hanging. It can never cause a wrong deletion: keys are per token and the
readers validate them.

## 5. Migration

A device remembered by an older build lives under the old `ente:device` key.
At module load the record is validated, re-keyed under its own token and the
old key removed, so upgrading does not look like a sign-out.

## 6. What is still out of scope

- Two tabs retrying the same token both send a request, and the second is
  answered **401**, not 200. `/users/logout` sits in museum's authenticated
  route group (`cmd/museum/main.go`), and `TokenAuthMiddleware` rejects a
  deleted or expired token (`middleware/auth.go`, via
  `authsession.Authenticate`) before `UserController.Logout` can reach the
  zero-row `UPDATE` — so the zero-row-success path is only reachable while
  another instance's ≤10-minute auth cache still vouches for the token.
  The proxy therefore maps a museum **401 that names a dead token** — the
  body's `error` is `invalid token` or `token expired`, the two answers
  `TokenAuthMiddleware` gives for a credential it no longer accepts — to
  `{"status": "ok", "already_revoked": true}`: "this token does not
  authenticate" is exactly the state the caller wanted, and reporting it as a
  failure left a Retry that could never succeed. A journiv 401 (session
  expired) is raised by the route's dependency before the handler, so it is
  never mistaken for this case.
  **A status code alone is not proof, so nothing else is mapped.**
  `EnteUpstreamError` carries museum's parsed error body for exactly this
  decision. Museum's third 401, `missing token`, means the header never
  arrived — an intermediary stripped it, and the session may still be live —
  and a reverse proxy or WAF in front of museum emits its own 401 with a body
  that is not museum's. Museum emits no 403 on this route at all (its auth
  middleware answers 401/500, and the one 403 producer, `RejectAuthApp`, wraps
  the storage group, not `privateAPI`). Any of those is left **unconfirmed**:
  the park survives, the warning stands, and the user is told to retry. Calling
  one of them "revoked" would destroy every handle while the session stayed
  open, which is the single claim this design must never make falsely.
- A tab that closed before its revocation was confirmed keeps no record, by
  design: parking is `sessionStorage`. The user is told "revoke it in Ente" in
  that case, which is the honest statement for a tab-scoped token.
- **The legacy migration is time-boxed.** It exists so a record written by a
  build with the shared `ente:device` key is re-keyed instead of stranded with
  a live token nobody can see. Once every browser that ran such a build has
  loaded a per-token build once, `ente:device` is absent everywhere and the
  migration serves nobody: delete it then. It is deliberately not left in
  place as permanent compatibility, because a permanent second key shape is
  exactly the shared-cell rule this layout replaced.

## 7. Testing

`frontend/src/lib/ente/account.test.ts` asserts the layout directly:
two tokens remembered side by side, per-token forget leaving the sibling
intact, per-token parking, a record under the wrong key ignored, the
single-key migration, and the accumulation case (a second remembered sign-in
leaves the first on disk, listed and forgettable). `EnteAccountForm.test.tsx`
drives the same stores through the settings form, including the "Also
remembered" row that surfaces those other records.

Gates: `tsc -b`, biome, and the ente suite (12 files, 133 tests; 96 of them in
`src/lib/ente`).
