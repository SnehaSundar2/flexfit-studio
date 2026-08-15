# Testing

Phase 1 output: a Vitest test infrastructure plus a characterization-test suite that
records **current** FlexFit Studio behavior, including the parts that look like bugs.
Nothing in `src/` was changed to build this - see "Production files changed" below.

Phase 2A added `src/server/services/reschedule.ts`, extracting the validation logic that
was duplicated between `reschedules.reschedule` and `reschedules.validateReschedule` into
one shared function, plus 4 focused unit tests against it directly
(`tests/reschedules/resolve-reschedule-target.test.ts`).

Phase 2B added `src/lib/time.ts`, extracting the `hoursUntil()` helper that was duplicated
three ways (`bookings.ts`, `corporate-bookings.ts`, `services/reschedule.ts`) into one
function, plus 27 new characterization tests for three previously-uncovered procedures
(`bookings.waitlisted`, `trainers.checkAvailability`, `bookings.markAttended`).

Phase 2C added no production code at all - it's 3 concurrency characterization tests
(`tests/bookings/concurrency.test.ts`) that fire real, concurrent tRPC calls against the
credit-deduction and waitlist-promotion code paths and **confirm two reproducible races**
(a lost credit-update, and a starved second waitlist promotion). Not fixed - characterized,
per the phase's explicit instructions, as the last safety net before the
`bookings.ts`/`corporate-bookings.ts` refactor.

Phase 2D Step 1 (of the approved Phase 2D plan) added `src/server/services/booking-eligibility.ts`,
extracting the class-lookup/cancelled/already-started checks, the duplicate-booking check,
and the capacity/fullness check that were duplicated between `bookings.book` and
`corporate-bookings.book` - byte-identical logic, differing only in which table the
duplicate/capacity checks queried. No behavior change; no new tests added (the extracted
functions are already fully exercised by the existing personal/corporate booking test
suites through the routers). Credit logic, waitlist promotion, and the two confirmed
Phase 2C concurrency races are untouched - later Phase 2D steps.

Phase 2D Step 2 added `src/server/services/waitlist.ts`, extracting the "find the
earliest-queued waitlisted booking and mark it booked" logic that was duplicated,
byte-for-byte identically, between `bookings.cancel` and `corporate-bookings.cancel`.
Behavior was intentionally preserved exactly - it's still a plain SELECT followed by a
separate UPDATE, **not** yet converted to a single atomic claim, so the confirmed Phase 2C
waitlist-promotion race is still present and unfixed; the existing concurrency
characterization test (`tests/bookings/concurrency.test.ts`) was left unchanged and still
passes, since it's still characterizing the same current (racy) behavior. The atomic fix
is reserved for a later Phase 2D step. Membership/company-pool credit-promotion logic
stayed in each router untouched, per each domain's genuinely different policy.

Phase 2D Step 3 added no production code at all - it's test/investigation-only, following
up on a risk Phase 2C had explicitly flagged but not tested: `bookings.book`'s capacity
check has the same non-atomic read-then-decide shape as the credit check. One new test
(`tests/bookings/concurrency.test.ts`) confirms it races the same way: two different
members concurrently booking a capacity-1 class can both be confirmed "booked",
**exceeding class.capacity**. Reproduced deterministically in 15/15 development trials.
Code inspection (not a second test - inspection was sufficient and the phase asked not to
duplicate work) confirmed the corporate booking path shares the *exact same* capacity-check
function (`isClassFull` in `services/booking-eligibility.ts`), so the identical race is
expected there too, pending its own later confirmation.

Phase 2D Step 4 added `src/server/services/personal-credit.ts`, extracting every personal
membership-credit operation from `bookings.ts` (sufficiency checking, consumption on
booking, refund on cancellation, and the promoted-member charge during waitlist
promotion). Corporate credit logic (`corporate-bookings.ts`) was not touched - it has its
own, genuinely different policy (no "unlimited" concept, different refund window, a
different promotion-accounting divergence already characterized in Phase 1) and stays
entirely separate, by design. Credit concurrency behavior is unchanged: the confirmed
Phase 2C credit-race lost-update is still present and still passes its existing,
unmodified characterization test - the fix is reserved for a later step.

Phase 2D Step 5 added `src/server/services/corporate-credit.ts`, extracting every company
credit-pool operation from `corporate-bookings.ts` (sufficiency checking, consumption on
booking, refund on cancellation, and the promoted-booking charge during waitlist
promotion) - mirroring Step 4's structure for the personal side, but kept in its own file
with its own, deliberately different behavior: no "unlimited" concept anywhere, and the
promotion charge only decrements the pool if it currently covers the cost (unlike the
personal path, which always decrements floored at zero) - the exact divergence Phase 1/2C
already characterized, preserved rather than normalized. `personal-credit.ts` was not
touched. Concurrency behavior is unchanged: all three confirmed races (personal credit,
waitlist promotion, capacity) still pass their existing, unmodified characterization
tests - all fixes are reserved for later steps.

Phase 2D corporate credit race characterization added no production code at all -
test/investigation-only, following up on the "potential risk" Step 5 explicitly flagged
but didn't test: `corporate-credit.ts`'s pool consumption has the identical non-atomic
shape as the already-confirmed personal credit race. One new test
(`tests/corporate/concurrency.test.ts`) **confirms it races the same way**: two employees
of the same company, concurrently booking two different classes, with only enough pooled
credit for one, can both be confirmed - spending more than the company's available
credit, with the pool balance reflecting only one decrement. Reproduced deterministically
in 10/10 development trials. Not fixed - characterized, per the task's explicit
instructions.

**Phase 2D credit concurrency fix #1** deliberately **fixed** the personal and corporate
credit races (the first two of the four confirmed/expected concurrency problems - waitlist
promotion and capacity remain intentionally unfixed). Both `bookings.book` and
`corporate-bookings.book` now reserve credit via a single atomic conditional `UPDATE`
instead of a JS read-then-write, closing the lost-update race. This is the one place in
this document's history where a characterization test's *assertions* were deliberately
changed (from "both bookings succeed, one credit lost" to "exactly one succeeds, the other
is cleanly rejected") - a real, intended behavior change, not a weakened test. See
"Phase 2D credit concurrency fix" below for full details.

**Phase 2D waitlist concurrency fix #2** deliberately **fixed** the waitlist-promotion
race (the third of the four - only the capacity race remains unfixed after this). Both
`promoteNextPersonalWaitlisted` and `promoteNextCorporateWaitlisted`
(`services/waitlist.ts`) now select-and-claim a waitlisted booking as a single atomic
`UPDATE` with a correlated subquery, instead of a separate SELECT then UPDATE. As a
direct, unavoidable consequence of this correct fix, it also resolves the "second
waitlisted member starved" scenario Phase 2C characterized - both scenarios were closed
by the same atomic mechanism, not two separate changes. See "Phase 2D waitlist
concurrency fix" below for full details.

**Phase 2D capacity concurrency fix #3 (final)** deliberately **fixed** the class-capacity
race - the fourth and last of the four confirmed concurrency problems. All four are now
fixed: personal credit, corporate credit, waitlist promotion, class capacity. Unlike
credits (a mutable balance column), capacity is a *derived* `COUNT(*)` with no column to
atomically decrement, so `tryClaimPersonalBookedSlot`/`tryClaimCorporateBookedSlot`
(`services/booking-eligibility.ts`) instead fold the count-check and the booking `INSERT`
into one atomic `INSERT ... SELECT ... WHERE (live count) < capacity` statement. This is
the last intentional concurrency correctness fix in this codebase - see "Phase 2D
capacity concurrency fix" below for full details, including the failure-safety handling
required by interleaving this with the already-fixed credit reservation.

See "Phase 2A", "Phase 2B", "Phase 2C", "Phase 2D Step 1", "Phase 2D Step 2",
"Phase 2D Step 3", "Phase 2D Step 4", and "Phase 2D Step 5" below for details; the rest of
this document is unchanged from Phase 1.

## Test infrastructure

- **Framework:** Vitest (already a dependency; `pnpm test` already ran `vitest run` with
  zero test files). Added `vitest.config.ts` at the repo root:
  - resolves the `@/*` path alias the same way `tsconfig.json` does, so test files import
    app code exactly like app code does (`@/server/routers/bookings`, `@/db/schema`, ...).
  - `test.server.deps.external: [/drizzle-kit/]` - see the drizzle-kit note below.
  - `include: ["tests/**/*.test.ts"]`.
- **Location:** all tests live under `tests/`, mirroring the domain, not `src/`'s folder
  structure: `tests/bookings`, `tests/reschedules`, `tests/corporate`, `tests/classes`,
  `tests/admin`, `tests/auth`, plus `tests/helpers` for shared fixtures.
- **How tests call the app:** every test calls the **real tRPC routers** directly via
  tRPC v11's `appRouter.createCaller(ctx)` (`tests/helpers/caller.ts`) - the same
  production router/procedure code the HTTP route handler uses, with no mocking of
  Drizzle, business logic, or validation. This bypasses only two things that require a
  real Next.js request to work at all:
  - `createContext()` (reads the session cookie via `next/headers`) - tests build the
    `{db, user, token}` context object directly instead of going through it, *except*
    `tests/auth/session-context.test.ts`, which exercises the real `createContext()` to
    characterize session-expiry behavior specifically (see below).
  - `next/headers`'s `cookies()`, called directly inside `auth.login`/`auth.logout` and by
    `createContext()`. Two test files (`tests/auth/login.test.ts`,
    `tests/auth/session-context.test.ts`) mock `next/headers` with an in-memory cookie
    jar via `vi.mock`. This is a test-only mock of a **platform binding** (an environment
    API), not of any application or business logic, and does not touch `src/`.

## Test database strategy

Every test gets a brand-new, fully isolated SQLite database, created via
`tests/helpers/test-db.ts`'s `createTestDb()`:

1. An in-memory libsql database (`createClient({ url: ":memory:" })` - the same
   `@libsql/client` the app already uses, just pointed at memory instead of a file).
2. The **real** schema (`src/db/schema.ts`) is applied to it programmatically via
   `drizzle-kit`'s `pushSQLiteSchema()` API - the same push mechanism `pnpm db:push`
   uses, invoked in-process. This means the test schema can never drift from the
   production schema; there is no hand-written, second copy of the table definitions.
3. Nothing is shared between test files or between tests within a file: `beforeEach`
   calls `createTestDb()` fresh, so every test starts from empty tables.

This never touches the developer's `flexfit.db`, reads no `DB_FILE` env var, and doesn't
share any module-level singleton - **except** `tests/auth/session-context.test.ts`, which
deliberately needs the app's real db singleton (`src/db/index.ts`) to exercise the real
`createContext()`. That one file points the singleton at its own temp file on disk via the
`DB_FILE` env var the singleton already supports (`src/db/index.ts:11`), sets it before
importing `@/db`, and cleans the file up in `afterAll`. No other test file touches
`DB_FILE` or `flexfit.db`.

**Known packaging issue worked around:** `drizzle-kit@0.30.6`'s ESM build
(`drizzle-kit/api.mjs`) throws `Dynamic require of "fs" is not supported` when imported -
reproduces in plain Node, unrelated to Vitest. The CJS build (`api.js`) doesn't have this
bug, so `tests/helpers/test-db.ts` forces that resolution path with
`createRequire(import.meta.url)("drizzle-kit/api")` instead of a static import, and
`vitest.config.ts` marks `drizzle-kit` external so Vite doesn't try to transform it either
way. Not a workaround anyone should need to think about day-to-day; documented here in
case the drizzle-kit version ever changes and this can be simplified back to a normal
`import`.

## Deterministic dates

Time-boundary tests (12h/24h/4h cancellation and reschedule windows) use
`vi.useFakeTimers({ now: FIXED_NOW })` with a single fixed instant
(`tests/helpers/time.ts`), not offsets from the real wall clock - so a test asserting
"refund at exactly 12h, no refund at 11.99h" is immune to how long the test runner takes
to get around to running it. `Date`-based logic inside the app code (`hoursUntil()` in
`bookings.ts`/`reschedules.ts`/`corporate-bookings.ts`) is faked along with everything
else, since `vi.useFakeTimers()` replaces the global clock process-wide - no production
code was touched to make this possible.

SQLite's own `CURRENT_TIMESTAMP` column defaults (`bookedAt`, `createdAt`, ...) are
generated by the database engine itself and are **not** affected by faking the JS clock.
Tests that depend on those values (e.g. waitlist FIFO ordering by `bookedAt`) only rely on
real-time relative ordering between inserts, never on an absolute value.

## Test categories added

| File | Category | What it characterizes |
|---|---|---|
| `tests/bookings/booking.test.ts` | A - Personal bookings | valid booking + credit deduction, insufficient credits, no/expired membership, duplicate booking, full-class waitlisting (zero credits charged), unlimited-credit membership, cancelled class, already-started class |
| `tests/bookings/cancellation.test.ts` | B - Personal cancellation | 12h refund boundary (both sides), waitlisted cancellation (never refunds), booked-cancellation promotes the earliest waitlisted member and charges them, promotion floors credits at zero instead of going negative |
| `tests/reschedules/reschedule.test.ts` | C - Rescheduling | 4h boundary, same-class-name requirement, `creditsUsed` preserved (no re-charge/refund), original booking cancelled + new one created, reschedule history recorded, **reschedule does NOT promote the vacated class's waitlist** (asserted as current, intentional-for-this-phase behavior) |
| `tests/reschedules/validate-consistency.test.ts` | D - Validate/reschedule agreement | 9 scenarios (valid + full-target, not-found, wrong owner, inactive booking, too-late, same-class-id, cancelled target, existing-target-booking) each run through both `validateReschedule` and `reschedule`, asserting they agree on valid/invalid and on the exact rejection message |
| `tests/corporate/corporate-bookings.test.ts` | E - Corporate bookings | pool deduction on booking, insufficient-pool rejection, no-active-company rejection, full-class waitlisting, 24h refund boundary (both sides), waitlist promotion charging the pool, **the accounting divergence when the promoted company's pool is insufficient at promotion time** (booking still marked booked/creditsUsed stamped, pool left untouched - unlike the personal-booking path, which always floors at zero), `markAttended` leaving `checkins.bookingId` as `null` |
| `tests/classes/class-cancellation.test.ts` | F - Class cancellation | booked bookings flip to cancelled, waitlisted bookings are left untouched (neither cancelled nor promoted), attended/no_show bookings untouched, **no notification rows are created** as a side effect, not-found class |
| `tests/admin/revenue.test.ts` | G - Revenue | `admin.stats.revenueCents` / `revenueByMonth` / `revenueByMethod` all include only `status = 'paid'` payments and exclude pending/failed/refunded; `refundCount` counts only refunded |
| `tests/auth/password.test.ts` | H - Auth (pure) | `hashPassword`/`verifyPassword` round-trip, wrong password rejected, salted (same input → different hash), malformed stored hash handled without throwing |
| `tests/auth/login.test.ts` | H - Auth (login/logout) | successful login (session row + 30-day expiry + cookie set with correct options), case-insensitive email match, wrong password, unknown email (same generic error message either way), deactivated account, logout (session row deleted + cookie cleared), **`auth.me` returns the full user row including `passwordHash`**, and by contrast **`members.profile` does not** (see correction below) |
| `tests/auth/session-context.test.ts` | H - Auth (session validity) | `createContext()` itself, exercised for real: resolves the user for a non-expired session, resolves to `null` for an expired session, `null` with no cookie, `null` for an unknown token |

**64 tests, 10 files, all passing against the current implementation.** (Phase 2A added a
5th test file for the same domain and 4 more tests - see "Phase 2A" below.)

## Existing behavior deliberately preserved (not fixed)

Per the phase instructions, none of the following were changed - each is characterized
by a test that would fail if the behavior were "corrected":

- `auth.me` (and only `auth.me` - see correction below) returns the full `users` row,
  including `passwordHash`, to the client.
- Rescheduling a booked spot away does **not** promote that class's waitlist, unlike
  cancelling one directly.
- Corporate waitlist promotion, when the company's pool can't cover the promoted class's
  cost, still marks the booking `booked` with `creditsUsed` stamped but leaves the pool
  balance untouched (no floor-at-zero, unlike the personal-booking path).
- `bookings.markAttended`/the kiosk check-in flow has no server-side membership-expiry or
  credit check; that gate is client-side only in the kiosk UI. (Not directly tested here -
  it's a router the tests don't need to touch to characterize the other categories - but
  confirmed by code reading and flagged as a gap for Phase 1's follow-up, below.)
- Corporate `markAttended` inserts a `checkins` row with `bookingId: null`, unlike the
  personal-booking `markAttended`, which links the real booking id.
- Login's email is validated by Zod's `z.string().email()` *before* the handler's own
  `.toLowerCase().trim()` runs - so a whitespace-padded email is rejected at the input
  validation layer (`BAD_REQUEST` from Zod) and the handler's `.trim()` is unreachable via
  the public API. This was discovered while writing the tests, not predicted in Phase 0's
  code-reading; kept as characterized, current behavior.

**Correction to the Phase 0 report:** Phase 0 stated "`auth.me` and `members.profile`'s
underlying `ctx.user` object return the full users row including `passwordHash`." Writing
`tests/auth/login.test.ts` showed this was imprecise - `members.profile` builds its own
response object from named fields and does **not** include `passwordHash`. Only `auth.me`
(which returns `ctx.user` unchanged) leaks it. Both facts are now pinned by tests.

## Production files changed

**None.** No file under `src/` was modified. Everything added lives in new files:
`vitest.config.ts` and `tests/**`. `package.json`'s existing `test` script
(`vitest run`) needed no changes to pick up `vitest.config.ts` or the new tests.

## Commands used

```bash
pnpm test              # vitest run
npx tsc --noEmit        # type-check (includes tests/**)
pnpm build              # production build
pnpm lint                # still unavailable, see below
```

## Test results

```
Test Files  10 passed (10)
     Tests  64 passed (64)
```

All passing against the current implementation, on the first run for 9 of the 10 files,
and after two corrections in `tests/auth/login.test.ts` where the test's own assumptions
were wrong, not the app (the whitespace/email case above, and the `auth.me` vs
`members.profile` passwordHash distinction).

## Type-check / build results

- `npx tsc --noEmit`: **0 errors** (repo + new test files).
- `pnpm build`: succeeds, same 17 routes as the Phase 0 baseline, no new warnings.

## Lint

Still unavailable, unchanged from Phase 0: `pnpm lint` runs `next lint`, which has no
ESLint config checked into the repo and drops into an interactive "how would you like to
configure ESLint?" prompt rather than running. Not fixed in this phase (out of scope -
adding a lint config is a configuration change, not test infrastructure).

## Remaining gaps

(As of Phase 1. The first two bullets below were closed in Phase 2B - see that section.)

- ~~**Waitlist position / `waitlisted` query** (`bookings.waitlisted`) and
  **`checkAvailability`** (trainer scheduling conflict logic) are not yet covered by
  tests~~ - covered in Phase 2B.
- ~~**`bookings.markAttended`'s missing server-side membership/credit validation** is
  documented above but has no dedicated test yet~~ - covered in Phase 2B.
- ~~**Concurrency** is entirely untested~~ - covered in Phase 2C, which found two
  reproducible races (see that section).
- **UI-level behavior** (React components, the kiosk's client-side expiry/credit gating)
  is entirely untested - this phase is server/business-logic only, per the required
  coverage list.

## Phase 2A: reschedule validation extraction

`reschedules.reschedule` (mutation) and `reschedules.validateReschedule` (query) each
contained their own ~115-line, near-identical copy of the same validation pipeline
(booking lookup, ownership, status, the 4h boundary, target lookup, same-name check,
same-class check, already-started check, cancelled check, existing-booking check,
full-target check). That logic is now one function,
`resolveRescheduleTarget(db, { fromBookingId, toClassId, userId })` in
`src/server/services/reschedule.ts`, returning a discriminated result
(`{ ok: true, originalBooking, originalClass, targetClass, targetIsFull }` or
`{ ok: false, code, reason }`). `FREE_RESCHEDULE_HOURS` moved there too and is re-exported
from `src/server/routers/reschedules.ts` so the existing `@/server/routers/reschedules`
import path used by `tests/reschedules/*.test.ts` didn't need to change.

Both procedures in `reschedules.ts` now call this function and either throw a `TRPCError`
with the returned `code`/`reason` (mutation) or return `{ valid: false, reason }` (query) -
same codes, same messages, same shapes as before. Two pieces of pre-existing dead code
inside the router (the unused `activeMembershipFor` helper, and a `membership` variable
fetched but never used inside `reschedule`) were deliberately left untouched - they aren't
part of the duplication being extracted, and removing them wasn't necessary for this
change. The pre-existing unused `asc` import (never called anywhere in the file, even
before this refactor) was dropped incidentally, since it sat on the same import line the
extraction already had to edit.

Added `tests/reschedules/resolve-reschedule-target.test.ts`: 4 focused unit tests against
`resolveRescheduleTarget` directly (no tRPC caller layer) - valid case, not-found booking,
wrong owner, and the 4h boundary - to confirm the extraction is a genuinely standalone,
independently-testable unit. The existing 15 reschedule/validate-consistency tests remain
the primary behavioral protection and were not duplicated.

**Result:** 68 tests, 11 files, all green; `src/server/routers/reschedules.ts` shrank from
264 to 155 lines; the extracted logic now lives in the new 154-line
`src/server/services/reschedule.ts`; `npx tsc --noEmit` and `pnpm build` both clean.

## Phase 2B: hoursUntil extraction + remaining cheap coverage

**hoursUntil extraction.** `hoursUntil(iso, now = new Date())` - `(new Date(iso).getTime()
- now.getTime()) / 36e5` - existed as three byte-identical private copies: in
`bookings.ts`, `corporate-bookings.ts`, and (since Phase 2A) `services/reschedule.ts`.
Moved verbatim, unchanged, to a new domain-neutral `src/lib/time.ts` (alongside the
existing `format.ts`/`password.ts` in that folder), and all three call sites now import
it instead of defining their own copy. No calculation, parsing, timezone, or boundary
behavior changed - it's the same function body, same default parameter, same call sites,
just declared once. Files changed: `src/lib/time.ts` (new), `src/server/routers/bookings.ts`,
`src/server/routers/corporate-bookings.ts`, `src/server/services/reschedule.ts`.

**New characterization tests** (27 tests, 3 new files), for procedures with no Phase 1
coverage:

- `tests/bookings/waitlisted.test.ts` (7) - queue position is a **1-indexed rank by
  `bookedAt`, scoped per class** (not global across all of a member's waitlisted classes);
  results are ordered by the class's `startsAt`, not by `bookedAt` or position; empty list
  when nothing is waitlisted or the member's only bookings are confirmed/cancelled/attended;
  requires authentication. **Newly discovered edge case:** two waitlist entries with an
  identical `bookedAt` (SQLite's `CURRENT_TIMESTAMP` default is second-granularity, so this
  can happen for real, not just in a contrived test) both compute the *same* position number
  rather than being tie-broken into sequential ranks, since the position query counts rows
  strictly earlier (`<`), not earlier-or-equal.
- `tests/trainers/check-availability.test.ts` (9) - both `trainer` and `admin` roles are
  accepted (members get `FORBIDDEN`); a `trainer` caller can query **any** trainer's
  availability, not only their own - no ownership check beyond being staff; unavailable
  with a reason when no availability row exists for that UTC day-of-week, or the requested
  time falls outside the day's `HH:MM` window; conflict detection against the trainer's own
  other (non-cancelled) classes uses a standard open-interval overlap check, so a class
  starting exactly when another ends is **not** a conflict; a cancelled class at the same
  time is never a conflict, since the conflict query filters `cancelled = false`.
- `tests/bookings/mark-attended.test.ts` (11) - happy path (status → `attended`, a
  `checkins` row recorded with the given/default `source`), not-found, non-idempotent
  (rejects an already-attended booking), rejects waitlisted/cancelled bookings, staff-only.
  **Confirms the three gaps Phase 0/1 identified by code reading, now pinned by tests:**
  `markAttended` succeeds with no server-side check at all when (1) the member's membership
  has already expired, (2) the member's credits are at zero, or (3) the class's `startsAt`
  is far in the future (the kiosk UI's "next 2 hours" filter is client-side only, not
  enforced by the procedure) - and additionally, **newly established by this phase's
  tests:** it also succeeds when the underlying class has been marked `cancelled`, because
  `markAttended` never reads the `classes` table at all, only the booking's own `status`
  column.

## Validation

`pnpm test`: **95/95 passing, 14 files** (68 from Phase 1/2A + 27 new). `npx tsc --noEmit`:
0 errors. `pnpm build`: succeeds, same 17 routes as every prior phase's baseline.

## Phase 2C: concurrency characterization

**No production code was changed in this phase** - it added one new test file,
`tests/bookings/concurrency.test.ts` (3 tests), that fires real concurrent tRPC calls
(`Promise.all`/`Promise.allSettled` over the real routers via `callerAs`, no mocking) at
the two read-then-write patterns Phase 0 flagged as a possible risk: `bookings.book`'s
credit-sufficiency check + decrement, and `bookings.cancel`'s waitlist-promotion
lookup + decrement. Both were exercised, and both reproduced a race - reliably, not as a
one-off. During development each scenario was run 5-10 times in a loop before being
written into the final assertions; every trial produced an identical outcome.

### OBSERVED BEHAVIOR

**1. Credit race (`bookings.book`).** One member with exactly 1 credit, two different
classes each costing 1 credit, booked via `Promise.allSettled([book(classA), book(classB)])`.
**Both bookings succeed.** The second request's credit-sufficiency check
(`membership.creditsRemaining < cls.creditCost`) reads the balance *before* the first
request's decrement has been written, so both see `creditsRemaining = 1 >= 1` and both
proceed. The final membership balance is `0` - one decrement's worth - while **two**
1-credit bookings are confirmed (`creditsUsed` summing to 2). This is a straightforward
lost update: the application allowed a member to spend more credit than they had, and the
stored balance doesn't reflect the actual amount charged. Reproduced deterministically in
10/10 trials.

**2. Waitlist-promotion race (`bookings.cancel`).** A class at capacity 2, two "booked"
holders, one waitlisted member. Both holders cancel via `Promise.allSettled([cancel(h1),
cancel(h2)])`. **Both cancellations succeed**, and the single waitlisted member ends up
promoted (`status: "booked"`) exactly once, with a net credit deduction matching a single
promotion (10 → 8 for a 2-credit class, not 10 → 6). This *specific* number can't fully
prove whether only one of the two cancel() calls found a waitlisted booking to promote
(the other's `next` lookup running after the first's status UPDATE had already committed),
or whether both found and "promoted" the same row via a lost update that happens to
produce an identical-looking result - see "Limitations" below.

**3. Waitlist-promotion race, two waitlisted members (`bookings.cancel`).** Same setup,
but with *two* waitlisted members instead of one, and two spots freed by two concurrent
cancellations. **Only the earliest-queued waitlisted member is ever promoted.** The second
waitlisted member is left `"waitlisted"` even though two spots became available - because
each `cancel()` call independently looks up "the next waitlisted booking for this class"
without any awareness that a concurrent cancellation is doing the same lookup at the same
moment, both find the *same* earliest entry, and neither ever considers the second one.
Reproduced deterministically in 5/5 trials. This is the clearest, most directly observable
form of "can the same waitlist slot be promoted twice" from the phase's test design: the
answer is subtler than yes/no - the same slot isn't *duplicated*, but a real spot is
effectively lost (nobody backfills it), which is arguably worse from a business
perspective than a harmless double-promotion would be.

### POTENTIAL RISK NOT REPRODUCED (i.e., not claimed, only inferred)

- Scenario 3 implies that under sustained concurrent cancellation traffic on a popular
  class, the waitlist could progressively "leak" slots that never get backfilled. This
  wasn't directly tested at higher concurrency (more than 2 simultaneous cancellations) -
  the 2-at-a-time scenario already demonstrates the mechanism, but the cumulative effect
  under N-way concurrency was not measured.
- The exact interleaving in scenario 2 (single- vs. lost-update double-attempt) was not
  fully disambiguated - both are consistent with the observed numbers. A test built
  specifically to distinguish them (e.g. by making a true double-decrement land on a
  different, floor-triggering number) was tried during development and also landed on the
  single-decrement-equivalent result in every trial, which rules out true sequential
  double-decrement but not lost-update convergence. Documented as a limitation, not a
  separate confirmed finding.
- `corporate-bookings.ts` has the identical read-then-write shape (already characterized
  functionally in Phase 1) but was not concurrency-tested in this phase - out of scope per
  the phase's file-scope restrictions, and not requested by the phase's two required
  scenarios (both were specified against `bookings.ts`).

### Limitations of SQLite/in-memory testing

Every trial across every scenario, across many repeated runs, produced the *exact same*
outcome - no flakiness at all. That determinism is itself worth being precise about: it
reflects this specific test environment (a single Node.js process, one in-memory `libsql`
connection per test, Node's promise/microtask scheduling interleaving two concurrent
`async` call chains at their `await` points) - not a guarantee that production (a real
database over a network, possibly multiple connections/pooling, a different driver's
internal buffering) would interleave identically. What this phase *does* establish with
confidence is that the application code itself has no serialization protecting these
sections - no transaction, no row lock, no optimistic-concurrency check - so the *absence*
of protection is confirmed structurally, not just empirically; the environment-specific
determinism only affects how reliably a given test run demonstrates it, not whether the
gap exists.

**Is further production-level concurrency testing valuable?** Yes, before relying on this
phase's tests as the sole word on the subject: a real deployment target (a networked
SQLite replica, Postgres, or whatever the eventual database is) with actual multiple
concurrent client connections would be the only way to confirm the same lost-update
pattern manifests there too, and at what frequency under real traffic. That's out of scope
for this phase and this test infrastructure.

### Tests added

`tests/bookings/concurrency.test.ts` - 3 tests (all passing, all deterministic across
repeated local runs):
1. Credit race across two classes with insufficient combined credit.
2. Waitlist promotion race, one waitlisted member (credit consistency check).
3. Waitlist promotion race, two waitlisted members (starved-promotion check).

### Validation

`pnpm test`: **98/98 passing, 15 files** (95 carried forward + 3 new). `npx tsc --noEmit`:
0 errors. `pnpm build`: succeeds, same 17 routes as every prior phase's baseline.

## Phase 2D Step 3: capacity concurrency characterization

**Scenario tested:** a class with `capacity: 1`, no existing bookings, two different
members (separate memberships, separate credit balances, no shared credit pool), booking
the same class via `Promise.allSettled([book(user1), book(user2)])` - the exact scenario
Phase 2C's report flagged as a "related, not-yet-characterized risk" but didn't test
(`bookings.book`'s capacity check - `isClassFull` in `services/booking-eligibility.ts` -
reads `count(*) WHERE status = 'booked'` into JS and compares against `capacity` as a
separate step from the INSERT, the same non-atomic shape as the already-confirmed credit
race).

**Concurrency method:** identical to Phase 2C - real, concurrent tRPC calls via
`Promise.allSettled` against the real `bookingsRouter.book`, no mocking, no artificial
delays, no manipulated database state.

**Observed result:** both bookings succeed. Both are confirmed `"booked"` (neither
waitlisted, neither errors). Each member's own credit balance is correctly decremented by
exactly 1 (10 → 9 each) - this scenario doesn't corrupt credit accounting, only class
capacity, since the two members don't share a balance the way Phase 2C's credit-race
scenario did.

**Reproducibility:** run 15 times during development (exceeding the requested minimum of
5). **15/15 reproductions, 0 non-reproductions.** Every trial produced the identical
outcome: 2 confirmed bookings against a capacity-1 class. The committed test
(`tests/bookings/concurrency.test.ts`, 1 new test in a new `describe` block, the 3
existing Phase 2C tests left untouched) asserts this fixed outcome directly, the same way
Phase 2C's tests do, rather than looping - re-run 4 times after being finalized with
identical results each time.

**Finding: CONFIRMED RACE.** `confirmed bookings (2) > class.capacity (1)` was directly
demonstrated, deterministically, not merely theorized.

**Corporate comparison:** not given a second test, per the phase's instruction to skip
that unless the implementation materially differs. It doesn't - `corporate-bookings.book`
calls the exact same `isClassFull` function from `services/booking-eligibility.ts`,
passing `corporateBookings` instead of `bookings` as its only difference. Confirmed by
reading `src/server/routers/corporate-bookings.ts:107-110` and comparing against
`bookings.ts:103-106` (Phase 2D Step 1 extracted the check into one shared function
specifically because it was already byte-identical). The same race is expected on the
corporate path; its own confirmation is deferred to later corporate concurrency work, as
instructed.

**SQLite/libSQL test-environment limitations:** same caveat as Phase 2C - this
environment (single Node process, one in-memory `libsql` connection per test) interleaves
two concurrent `async` call chains at their `await` points with observed 100% consistency
across all trials run so far. That reflects this specific environment, not a guarantee
that a networked production database would interleave identically; what's established
with confidence regardless is structural - `isClassFull`'s read and the subsequent
`INSERT` have no transaction, lock, or atomic conditional guarding them, so the absence of
protection is a fact about the code, independent of how reliably any single test run
demonstrates its consequences.

**Recommendation:** yes, this should become a later production fix, alongside the two
races Phase 2C already confirmed. It's the same class of problem (non-atomic
read-then-write on a shared, contended resource) and - per the Phase 2D architectural
plan's evaluation of atomic-conditional-`UPDATE` as the smallest appropriate mechanism -
likely fixable with a structurally similar approach to whatever is chosen for the credit
and waitlist races, rather than needing a separate design. Not fixed in this step, per
scope.

## Phase 2D Step 4: personal credit logic extraction

**What moved.** Every place `bookings.ts` touched a personal membership's credit balance,
extracted verbatim into `src/server/services/personal-credit.ts`:
- `getActiveMembership` (was the private `activeMembershipFor` helper) - unchanged lookup.
- `checkSufficientCredits` - bundles the "membership exists" and "unlimited or enough
  credits" checks `book()` performed in sequence, in the same order, same codes
  (`FORBIDDEN` both times), same messages. Returns a domain result rather than throwing
  (no tRPC dependency in the service, matching `booking-eligibility.ts`'s and
  `services/reschedule.ts`'s established pattern) - the router still throws the identical
  `TRPCError`.
- `consumePersonalCredit` - the booking-time decrement. Deliberately still takes the
  already-known `creditsRemaining` as a parameter rather than re-reading it, matching
  `book()`'s exact prior shape (reuses the value read moments earlier, no fresh SELECT) -
  this is the precise pattern behind the confirmed credit race, intentionally preserved.
- `refundPersonalCredit` and `chargePromotedMemberCredit` - the cancellation-refund and
  waitlist-promotion-charge operations. Each keeps its own pre-existing fresh-SELECT-then-
  UPDATE shape (these two *did* already re-read the membership immediately before writing,
  unlike `consumePersonalCredit` - not homogenized into one shape, since that would have
  been an unrequested behavior change).
- `UNLIMITED_CREDITS` moved with a re-export from `bookings.ts`, so the existing
  `tests/bookings/booking.test.ts` import path didn't need to change (same pattern
  `FREE_RESCHEDULE_HOURS` established in Phase 2A).

**What stayed in the router, and why:** the `refundable` calculation (mixes cancellation
time-policy with a credit fact, not itself credit logic), the outer
`if (refundable && ...)` / `if (next.membershipId)` orchestration gates, the booking
INSERT's `creditsUsed` field assignment, and all authorization/error-throwing - these are
booking orchestration and tRPC error contract, not credit policy, per the phase's explicit
separation-of-concerns guidance.

**Corporate credit logic:** completely untouched. `corporate-bookings.ts` has no
dependency on anything changed this step (confirmed by grep before editing) - zero lines
of that file were touched.

**Behavior preservation confirmed by:** all 99 pre-existing tests passing unmodified,
including all 9 personal-booking-credit tests (category A/B: sufficient/insufficient
credits, unlimited plans, refund boundary, waitlist-promotion charge with floor-at-zero)
and the credit-race concurrency test - which still observes the exact same lost-update
outcome (both bookings succeed, balance reflects only one decrement), proving the race
was carried over unchanged, not accidentally fixed or altered by the extraction.

No new tests were added - every extracted function is already fully exercised through the
existing booking/cancellation/concurrency test suites via the router.

**Validation:** `pnpm test` **99/99 passing, 15 files** (no change in count).
`npx tsc --noEmit`: 0 errors. `pnpm build`: succeeds, same 17 routes as every prior
baseline.

## Phase 2D Step 5: corporate credit logic extraction

**What moved.** Every place `corporate-bookings.ts` touched a company's credit pool,
extracted verbatim into `src/server/services/corporate-credit.ts`:
- `getCompanyForMember` (was a private helper of the same name) - same join, same active-
  company filter; now returns the unwrapped `Company` row directly rather than the raw
  join object the router previously unwrapped itself (`companyRow.companies`) - a
  same-behavior internal simplification, not an observable change, since the function was
  never exported or tested on its own.
- `checkSufficientCompanyCredits` - bundles the "linked to an active company" and "pool
  covers the cost" checks `book()` performed in sequence, same order, same codes
  (`FORBIDDEN` both times), same messages. **No "unlimited" branch** - unlike
  `personal-credit.ts`'s `checkSufficientCredits`, this is a plain balance comparison,
  because corporate credits have no unlimited concept at all.
- `consumeCompanyCredit` - the booking-time decrement. Takes the already-known
  `creditPoolBalance` as a parameter (no fresh re-fetch), matching `book()`'s exact prior
  shape - the same non-atomic pattern behind the personal credit race, present here too,
  intentionally unchanged.
- `refundCompanyCredit` and `chargePromotedCompanyCredit` - the cancellation-refund and
  waitlist-promotion-charge operations. Each re-fetches the company fresh immediately
  before writing (preserved, not homogenized with `consumeCompanyCredit`'s reused-value
  shape). Both silently do nothing if the company record no longer exists - no error
  thrown, exactly as before.
- **The one rule that must NOT be normalized to match personal credits, and wasn't:**
  `chargePromotedCompanyCredit` only decrements the pool `if (company.creditPoolBalance >= cost)`
  - if the pool can't cover it, the pool is left completely untouched, even though the
  promoted booking is still marked `booked` with `creditsUsed` stamped
  (`promoteNextCorporateWaitlisted`, Step 2, untouched). This is the opposite of
  `chargePromotedMemberCredit`'s personal-side behavior, which always decrements, floored
  at zero, regardless of balance - both are preserved exactly as their own already-
  characterized (Phase 1/2C) divergent behaviors.

**What stayed in the router:** `refundable`'s time-policy calculation, the outer
`if (refundable)` / `if (next)` orchestration gates, the booking INSERT's field
assignment, and all authorization/error-throwing - same separation-of-concerns boundary
Step 4 used for the personal side.

## Phase 2D Step 4 vs Step 5 separation

`corporate-credit.ts` and `personal-credit.ts` share no code and no functions - by design,
not oversight. Three structural reasons a shared "credit service" would have been wrong:
no unlimited concept exists on the corporate side; the promotion-charge gating condition
is opposite (unconditional floor vs. balance-gated no-op); and the underlying resource
itself differs in kind (a per-user membership balance vs. a per-company pool shared by
every linked employee, which is also *why* the corporate credit race - not yet directly
tested, but structurally identical to the personal one, per Phase 2D's plan - would
involve many employees contending for one balance rather than one member's own).

**Behavior preservation confirmed by:** all 99 pre-existing tests passing unmodified,
including all 9 corporate-booking tests (category E: pool deduction, insufficient-pool
rejection, full-class waitlisting, 24h refund boundary, waitlist-promotion charging, and
- critically - the accounting-divergence test that specifically exercises the
balance-gated no-op behavior above) and `markAttended`'s `checkins.bookingId: null`
behavior (untouched - `markAttended` never touched credits). No test expectations were
changed; no tests were removed, weakened, or added merely to raise the count.

**Concurrency:** no fixes implemented. All three previously-confirmed races (personal
credit, waitlist promotion, capacity) still pass their existing, unmodified
characterization tests, re-run 2 additional times after this extraction with identical,
stable results. Inspection of the corporate credit-pool code confirms it has the same
non-atomic read-then-write shape as the personal path (`consumeCompanyCredit` reuses an
in-scope value with no fresh read, same as `consumePersonalCredit`) - a **potential
corporate credit-pool race is expected but was not given a new characterization test this
step**, per the instruction to defer that investigation to a later dedicated step rather
than add it during a structural extraction.

**Validation:** `pnpm test` **99/99 passing, 15 files** (no change in count).
`npx tsc --noEmit`: 0 errors. `pnpm build`: succeeds, same 17 routes as every prior
baseline.

## Phase 2D: corporate credit concurrency characterization

**Scenario tested:** one active company, `creditPoolBalance: 1`; two different employees
linked to that same company; two different classes (each `creditCost: 1`, capacity 10,
so the already-confirmed capacity race cannot interfere - this test isolates the
credit-pool race specifically). Both employees book concurrently via
`Promise.allSettled([book(classA), book(classB)])` - the exact scenario Step 5's report
flagged as a "potential corporate credit-pool race... not given a new characterization
test this step."

**Concurrency method:** identical to the personal credit race and capacity race tests -
real, concurrent tRPC calls via `Promise.allSettled` against the real
`corporateBookingsRouter.book`, no mocking, no artificial delays, no manipulated database
state.

**Observed result:** both bookings succeed. Both are confirmed `"booked"`, each with
`creditsUsed: 1` (2 credits' worth of bookings total). The company's final
`creditPoolBalance` is `0` - a single decrement's worth, not `-1` (which correct combined
accounting would produce) and not a rejection of the second request (which correct
concurrency-safe accounting would produce).

**Reproducibility:** run 10 times during development (2x the requested minimum of 5),
plus one additional detailed check confirming both individual bookings'
`status`/`creditsUsed` values. **10/10 reproductions, 0 non-reproductions** - every trial
produced the identical outcome. The committed test
(`tests/corporate/concurrency.test.ts`, 1 new test in a new file, mirroring
`tests/bookings/concurrency.test.ts`'s structure) asserts this fixed outcome directly,
re-run 4 more times after being finalized with identical results each time.

**Finding: CONFIRMED RACE.** This is the same lost-update pattern already confirmed on
the personal-membership side (Phase 2C), now directly demonstrated - not merely inferred
from code inspection - on the corporate company-pool side: `services/corporate-credit.ts`'s
`consumeCompanyCredit` reads `creditPoolBalance` into JS, does other work (the booking
INSERT), and writes a JS-computed `balance - cost` with no transaction, lock, or atomic
conditional guarding it, exactly mirroring `consumePersonalCredit`'s shape.

**Test count:** 100 tests, 16 files (99 carried forward + 1 new). No existing test was
modified, weakened, or removed; no test count inflation beyond this one focused addition.

**Validation:** `pnpm test` **100/100 passing, 16 files**. `npx tsc --noEmit`: 0 errors.
`pnpm build`: succeeds, same 17 routes as every prior baseline.

**Recommended fix (not implemented):** the same mechanism recommended for the personal
credit race and the capacity race - an atomic conditional `UPDATE`
(`SET credit_pool_balance = credit_pool_balance - :cost WHERE id = :id AND credit_pool_balance >= :cost`,
checking whether a row was actually returned/affected) in place of `consumeCompanyCredit`'s
current read-then-write. Per the Phase 2D architectural plan's evaluation, this is the
smallest mechanism that closes the race without a transaction wrapper or schema change,
and the same shape already proposed for the personal-credit fix - the two should likely
be implemented together, as one dedicated concurrency-fix step covering both credit
paths (and, separately, the waitlist and capacity races), rather than as isolated
one-off patches.

## Phase 2D credit concurrency fix: personal + corporate credit accounting

**This is a deliberate correctness fix**, not a characterization - the first of the four
confirmed/expected concurrency problems (personal credit, corporate credit, waitlist
promotion, capacity) to actually be fixed. Waitlist promotion and capacity remain
unfixed, on purpose, per this task's explicit scope.

### The two races (recap)

**Personal:** one member with 1 available credit could make two concurrent 1-credit
bookings, both confirmed, while the stored membership balance reflected only one
decrement (`tests/bookings/concurrency.test.ts`, originally written in Phase 2C).

**Corporate:** one company with 1 available pooled credit could have two employees each
make a concurrent 1-credit booking, both confirmed, while the company pool reflected
only one decrement (`tests/corporate/concurrency.test.ts`, originally written in the
corporate-race characterization task).

### Root cause (both)

`personal-credit.ts`'s old `consumePersonalCredit` and `corporate-credit.ts`'s old
`consumeCompanyCredit` each read the current balance into a JS variable, did other work
(the booking `INSERT`), then wrote back `balance - cost` computed in JS - a classic
read-then-write lost update. Two concurrent requests could both read the same
pre-decrement balance and both proceed, since nothing tied the write to the value that
had actually been read at write time.

### The fix: atomic conditional UPDATE

Both `consume*Credit` functions were replaced with `reservePersonalCredit`/
`reserveCompanyCredit`, each a single SQL statement:

```sql
-- personal (services/personal-credit.ts)
UPDATE memberships SET creditsRemaining = creditsRemaining - :cost
WHERE id = :membershipId AND creditsRemaining >= :cost

-- corporate (services/corporate-credit.ts)
UPDATE companies SET creditPoolBalance = creditPoolBalance - :cost
WHERE id = :companyId AND creditPoolBalance >= :cost
```

Both use Drizzle's `.returning()` to determine whether a row was actually affected: an
empty result means the `WHERE` clause's `>= :cost` condition failed at the moment the
statement executed - either because the balance genuinely was insufficient, or because a
concurrent request's reservation got there first. Either way, the function returns
`false` and the caller rejects the booking with the **exact same, pre-existing** error
(`FORBIDDEN "Not enough class credits remaining."` / `FORBIDDEN "Your company does not
have enough credits."`) - no new error code or message was introduced. This was verified
empirically before being written into either service: a concurrent pair of these UPDATEs
against the same row, with no transaction wrapper at all, reliably serializes on both an
in-memory test database and a real file-based SQLite database (`db.transaction()` was
also evaluated and rejected for this - see "Phase 2D architectural plan" and the reasoning
below).

**Ordering change required to make this safe:** previously, `book()` inserted the
booking *then* decremented credit. The fix reverses this for the credit-consuming case
only: reserve the credit *first*, then insert the booking - otherwise a successful
reservation from a losing race could never be un-done once a second request's insert had
already gone through. Waitlisted bookings and unlimited personal memberships still never
touch credit at all, in either order - unaffected by this change.

### Failure-safety: what if the reservation succeeds but the INSERT fails?

Inspected explicitly, per the task's instructions, before implementing anything. Three
options were considered:

1. **Wrap reservation + insert in `db.transaction()`.** Rejected. During Phase 2D's
   architectural planning, this was tested directly against this repository's stack and
   found to have two real problems: (a) against a real file-based database, a second
   concurrent transaction attempt doesn't wait/retry - it throws `SQLITE_BUSY` immediately
   (no busy-timeout effect was observed), which would need hand-rolled retry logic to turn
   into a clean user-facing outcome - exactly the "broad transaction architecture" the
   task explicitly said not to introduce; and (b) against this project's `:memory:` test
   database, a second overlapping `transaction()` call failed with a confusing, unrelated
   error (`no such table`), which would have made this exact fix hard to verify with the
   existing test infrastructure.
2. **Compensating credit restoration** (chosen). If the `INSERT` that follows a successful
   reservation throws, a new `restorePersonalCredit`/`restoreCompanyCredit` function
   (also a single atomic relative `UPDATE`, since this is new code with no prior behavior
   to preserve) adds the reserved amount back, then the original error is re-thrown. This
   is the smallest mechanism that directly answers "credits must not be permanently lost
   to a booking that never got created," without transaction machinery, retry logic, or
   any change to the shared single-connection `db` singleton.
3. **Accept the risk silently** (rejected). The task explicitly frames this as a question
   requiring an answered, documented mechanism, not a risk to be silently accepted -
   option 2 costs one small function per service and directly closes it.

The remaining residual risk (the restoration `UPDATE` itself failing) is symmetric with
several other already-existing multi-statement sequences elsewhere in this codebase
(e.g. `cancel()`'s cancel-then-conditionally-refund sequence) that were not in scope to
harden further here - an infrastructure-level failure (connection loss, disk error) with
no additional business-logic risk, not a new problem introduced by this fix.

### Business-rule preservation

- **Unlimited personal memberships:** `reservePersonalCredit` is never called for them -
  `needsReservation = !isFull && !unlimited` gates it in `bookings.ts`, identical to the
  original `!isFull && !unlimited` guard around the old decrement. Unlimited plans still
  never decrement, confirmed by the unmodified `unlimited-credit membership` test passing.
- **Finite personal memberships:** still require sufficient credit; the pre-atomic
  `checkSufficientCredits` check (unchanged) still provides the "no active membership"
  distinction and an early, cheap rejection for the common non-concurrent case; the atomic
  reservation is the actual enforcement.
- **Corporate pool:** still has no "unlimited" concept anywhere - `reserveCompanyCredit`
  always runs when `!isFull`, matching the pre-fix `if (!isFull)` guard exactly (no
  `&& !unlimited`, since that branch never existed on the corporate side).
- **`creditsUsed`:** unchanged - still `cls.creditCost` on a confirmed booking, `0` on a
  waitlisted one, assigned by the router's `INSERT` exactly as before.
- **Refunds and waitlist-promotion charging:** `refundPersonalCredit`,
  `chargePromotedMemberCredit`, `refundCompanyCredit`, `chargePromotedCompanyCredit` were
  **not touched** - still their original non-atomic, re-fetch-then-write shape, including
  the personal-vs-corporate promotion-accounting divergence characterized in Phase 1/2C
  (personal always floors at zero; corporate only decrements if the pool already covers
  it). Confirmed unchanged by the unmodified `promotion floors...`,
  `accounting divergence...`, and refund-boundary tests all still passing.
- **`personal-credit.ts` and `corporate-credit.ts` were not merged** - the fix was applied
  as two parallel, separately-named functions per service (`reservePersonalCredit` /
  `reserveCompanyCredit`, `restorePersonalCredit` / `restoreCompanyCredit`), matching how
  every other function in these two services was already kept deliberately separate.

### Test evidence before the fix

`tests/bookings/concurrency.test.ts`'s credit-race test and
`tests/corporate/concurrency.test.ts`'s test both asserted the buggy outcome (both
requests fulfilled, balance reflecting only one decrement) and passed against the
pre-fix code.

### Test evidence after the fix

Both tests' assertions were rewritten to check the new, correct invariant: exactly one of
the two concurrent requests is fulfilled and exactly one is rejected (which physical
request "wins" is not asserted, since that's still a race - only that precisely one of
each outcome occurs), the rejected one carries the pre-existing insufficient-credit error
unchanged, exactly one booking is confirmed with the correct `creditsUsed`, and the final
balance is `0` with no double-spend. **Re-run 10 times each after the fix - 10/10 stable,
identical results every time**, satisfying the task's "at least 10 repetitions"
instruction.

### What behavior intentionally changed

The **only** intended behavior change in this entire codebase: under concurrent
contention for the last unit of personal or corporate credit, the losing request is now
rejected (using an error the client already handles - no new error shape) instead of
being silently allowed to succeed while corrupting the stored balance. Every other
behavior - sequential booking, cancellation, refunds, waitlist promotion, unlimited
plans, corporate pool semantics, all error codes/messages, all response shapes - is
unchanged, confirmed by all 98 previously-passing non-concurrency tests still passing
unmodified.

### What concurrency bugs remain unfixed

- **Waitlist-promotion race** (`bookings.cancel`/`corporate-bookings.cancel`, via
  `services/waitlist.ts`) - untouched. Its 2 characterization tests remain unmodified and
  still pass, still demonstrating the original starved-second-promotion behavior.
- **Capacity race** (`isClassFull` in `services/booking-eligibility.ts`) - untouched. Its
  characterization test remains unmodified and still passes, still demonstrating
  `confirmed bookings > class.capacity`.

Both are explicitly reserved for separate, later fix steps - not begun here.

### Validation

`pnpm test`: **100/100 passing, 16 files** (no change in count - 2 existing tests had
their assertions deliberately updated, none added or removed). `npx tsc --noEmit`: 0
errors. `pnpm build`: succeeds, same 17 routes as every prior baseline. Both updated
concurrency tests additionally re-run 10 times each with 10/10 stable results.

## Phase 2D waitlist concurrency fix: promotion race

**This is a deliberate correctness fix**, not a characterization - the second of the four
confirmed/expected concurrency problems to be fixed (after the credit races). The
capacity race remains unfixed, on purpose, per this task's explicit scope.

### Original race

`bookings.cancel`/`corporate-bookings.cancel`, on freeing a confirmed spot, used to look
up the earliest-queued waitlisted booking with a plain `SELECT ... WHERE classId = ? AND
status = 'waitlisted' ORDER BY bookedAt ASC LIMIT 1`, then perform a *separate* `UPDATE
... WHERE id = <that id>` (with no `status` condition in the `WHERE`) to mark it
`"booked"`. Two concurrent cancellations could both run the SELECT before either had run
its UPDATE, both find the *same* row, and both proceed to "promote" it - each
independently triggering its own downstream credit charge against the same promoted
member/company.

### Root cause

The selection (read) and the claim (write) were two separate statements with nothing
tying them together - the UPDATE's `WHERE id = ?` never re-checked that the row was
still `"waitlisted"` at write time, so a second concurrent UPDATE against the same
already-claimed row would happily "succeed" again from that request's point of view.

### Fix: atomic select-and-claim

`promoteNextPersonalWaitlisted`/`promoteNextCorporateWaitlisted`
(`services/waitlist.ts`) were rewritten as a single UPDATE with a correlated subquery:

```sql
UPDATE bookings SET status = 'booked', creditsUsed = :cost
WHERE id = (
  SELECT id FROM bookings WHERE classId = :classId AND status = 'waitlisted'
  ORDER BY bookedAt ASC LIMIT 1
)
AND status = 'waitlisted'
```

(and the identical shape for `corporateBookings`). SQLite executes the whole statement -
subquery included - as one atomic unit, so a second concurrent attempt against the same
class either finds a *different* still-waitlisted row to claim (if one exists) or finds
nothing at all (if the only one was already claimed) - it can never re-claim a row
another concurrent request just claimed. `.returning()` reports whether a row was
actually affected; the function returns `undefined` exactly like the old "nobody is
waitlisted" case, which both routers' pre-existing `if (next) {...}` guard already
handled correctly with zero changes needed there.

**Affected-row handling:** unchanged call sites in both routers - `next` is now simply
`undefined` for a losing concurrent request instead of a full row that used to
incorrectly represent a "successful" duplicate claim.

**Personal/corporate credit interaction:** because `next` is only ever truthy for the one
request that actually won the atomic claim, `chargePromotedMemberCredit`/
`chargePromotedCompanyCredit` are now only ever invoked once per promoted booking - as a
direct structural consequence of the claim being atomic, with **zero changes to the
credit-charging functions themselves**. Personal and corporate promotion-credit policy
remain exactly as different as before (personal always floors at zero; corporate only
decrements if the pool covers the cost) - `personal-credit.ts` and `corporate-credit.ts`
were not touched by this fix at all.

**Failure safety:** inspected per the task's instructions. In the "credit consumed but
promotion fails" direction: impossible by construction, since the credit charge is only
ever attempted *after* a successful claim, and the claim either succeeds atomically or
doesn't happen at all - there's no window where a credit could be spent against a claim
that silently didn't take. In the "booking claimed but credit charge fails" direction:
the existing charge functions don't throw under normal conditions (they're defensive
no-ops when the membership/company is missing or, for corporate, when the pool can't
cover the cost) - and that specific "claimed but not charged" state is not a new failure
mode introduced by this fix, it's the same pre-existing, already-characterized corporate
accounting divergence from Phase 1/2C, left untouched. No new compensation logic was
needed here (unlike the credit-race fix's `restore*Credit` functions), because the
ordering already prevents the risky sequence entirely.

### FIFO preservation

Earliest-`bookedAt`-first ordering, the `classId` filter, and the `status = 'waitlisted'`
filter are all identical to before - still expressed in the same subquery shape. FIFO is,
if anything, *more* faithfully preserved under concurrency than before: the pre-fix code
could let a later-queued member's cancellation-driven promotion "steal" the only
attempted slot while an earlier-queued member (on a *different* concurrent cancellation)
was silently ignored entirely, if timing happened to work out that way; the atomic claim
processes concurrent cancellations against a shared waitlist in strict earliest-still-
waitlisted-at-that-moment order, every time.

### Test changes

`tests/bookings/concurrency.test.ts`'s `"concurrency: bookings.cancel waitlist-promotion
race"` block (2 tests) was updated:

- **Old characterization (single waitlisted member):** asserted the promoted member's
  final credit balance (8, i.e. one decrement) but explicitly noted this couldn't fully
  distinguish "only one promotion attempt ran" from "both ran, one lost-update masked
  the other." **New expected behavior:** same numeric assertion (still 8 - correct
  behavior was already numerically indistinguishable from the masked-lost-update case in
  this particular scenario), but the test and its comments now state this is
  **guaranteed by construction**, not a coincidental appearance, since the second
  request's atomic claim attempt structurally cannot succeed once the first has run.
- **Old characterization (two waitlisted members):** asserted the second waitlisted
  member was left stranded (`"waitlisted"`) despite two spots freeing. **New expected
  behavior:** both waitlisted members are now promoted (`"booked"`), each charged
  exactly once, confirmed via each one's individual final credit balance (9, i.e. exactly
  one decrement each) - the starved-second-promotion bug is gone.
- **Repeated concurrency runs:** both tests re-run **10 times** after the fix - **10/10
  stable**, identical results every run.

### Personal + corporate verification

Both `promoteNextPersonalWaitlisted` and `promoteNextCorporateWaitlisted` use the
identical atomic-claim shape (verified by code inspection - the corporate function is a
line-for-line structural mirror against `corporateBookings` instead of `bookings`). The
existing **sequential** (non-concurrent) waitlist-promotion tests for both domains -
including `tests/corporate/corporate-bookings.test.ts`'s "cancel: freeing a booked spot
promotes the earliest-queued waitlisted corporate booking and charges the pool" and the
personal-side equivalent in `tests/bookings/cancellation.test.ts` - all still pass
unmodified, confirming the fix didn't alter ordinary, non-racing promotion behavior for
either domain. No new corporate-specific *concurrency* test was added, per the
instruction not to add unnecessary duplicate tests - the fix is structurally identical
code for both domains, and the personal-side concurrency tests already exercise that
shared mechanism directly.

### Regression

`pnpm test`: **100/100 passing, 16 files** (no change in count - 2 existing tests had
their assertions updated, none added or removed). `npx tsc --noEmit`: 0 errors.
`pnpm build`: succeeds, same 17 routes as every prior baseline. All previously-passing
personal and corporate booking/cancellation/credit tests remain green, unmodified.

### Capacity race remains unfixed

**Explicitly confirmed:** `services/booking-eligibility.ts`'s `isClassFull` was not
touched. `tests/bookings/concurrency.test.ts`'s `"concurrency: bookings.book capacity
race"` test remains unmodified and still passes, still demonstrating `confirmed bookings
> class.capacity` for a capacity-1 class booked by two concurrent requests. This is the
one remaining confirmed concurrency problem, reserved for a separate, later fix step -
not begun here. **(Now fixed - see "Phase 2D capacity concurrency fix" below, the final
of the four concurrency fixes.)**

## Phase 2D capacity concurrency fix: class capacity (final)

**This is a deliberate correctness fix**, not a characterization - the fourth and last of
the four confirmed concurrency problems. All four (personal credit, corporate credit,
waitlist promotion, class capacity) are now fixed.

### Original capacity race

`bookings.book`/`corporate-bookings.book` checked capacity via `isClassFull` - a
`SELECT count(*) FROM bookings WHERE classId = ? AND status = 'booked'`, compared in JS
against `class.capacity` - as a separate step before the booking `INSERT`. Two concurrent
booking requests against a capacity-1 class could both read `count = 0`, both pass the
check, and both insert as `"booked"`, leaving 2 confirmed bookings against a capacity of
1. Confirmed and reproduced 15/15 in Phase 2D Step 3, characterized (not fixed) at that
time.

### Root cause

Same class of bug as the two credit races: a read (the count) and a write (the insert)
separated by other work, with nothing tying the write to the value actually read at
write time.

### Fix: atomic capacity-guarded INSERT

Unlike credits, class capacity is not a stored column - it's a *derived* count over
`bookings`/`corporateBookings` rows, so the credit fix's "conditional `UPDATE`" pattern
doesn't directly apply (there's no single row to compare-and-decrement). Instead, the
read and the write were folded into one atomic `INSERT ... SELECT ... WHERE` statement -
new functions `tryClaimPersonalBookedSlot`/`tryClaimCorporateBookedSlot`
(`services/booking-eligibility.ts`):

```sql
INSERT INTO bookings (class_id, user_id, membership_id, status, credits_used)
SELECT :classId, :userId, :membershipId, 'booked', :creditsUsed
WHERE (
  SELECT COUNT(*) FROM bookings WHERE class_id = :classId AND status = 'booked'
) < :capacity
RETURNING id
```

(and the identical shape for `corporate_bookings`). SQLite executes the whole statement -
count subquery included - as one atomic write, the same guarantee the credit and
waitlist fixes rely on. If the live count is already at capacity, nothing is inserted and
`RETURNING` yields no row. Verified directly against this project's real schema, both a
file-based and an in-memory (`:memory:`, matching this project's test harness) database,
10/10 stable, before being written into either service.

**Why not a schema change or `db.transaction()`:** a stored `bookedCount` counter column
was considered and rejected - it would need a schema migration for a problem the derived
`INSERT ... SELECT ... WHERE` already solves without one, and the smallest-mechanism
instruction (echoed across every concurrency fix in this phase) favors that.
`db.transaction()` was re-considered too, and rejected for the same reasons already
documented for the credit fixes (unhandled `SQLITE_BUSY` on a real database, unreliable
behavior against this project's `:memory:` test database) - the single-statement atomic
INSERT sidesteps both problems entirely, the same way the credit fixes' atomic UPDATEs
did.

**A raw result-mapping detail worth recording:** a raw `RETURNING` result from `db.all(sql\`...\`)`
comes back snake_cased and unmapped by Drizzle's schema layer (`class_id`, not
`classId`) - not the shape the rest of the app expects. Both claim functions only pull
the raw insert's `id` and then re-fetch the row through a normal typed `.select()`,
guaranteeing the returned booking has the exact same shape every other booking-returning
call in the app already produces.

### Failure safety

Explicitly inspected, per the task's instructions, for both failure directions:

- **"Credit consumed, capacity claim fails, credit permanently lost":** the existing
  credit reservation (from the earlier credit fix) still runs *before* the capacity
  claim is attempted, unchanged in position. If the atomic capacity claim then comes back
  empty (capacity filled between the heuristic pre-check and this atomic attempt), the
  reserved credit is explicitly restored via the already-existing
  `restorePersonalCredit`/`restoreCompanyCredit` (from the credit fix, reused here
  unchanged) before falling through to a normal `"waitlisted"` insert - which, correctly,
  never charges credit at all. A `creditRestored` flag guards against restoring twice if
  the subsequent waitlist insert *itself* also throws (the surrounding `catch` calls the
  same guarded restore function, which becomes a no-op if already run).
- **"Capacity accepted, booking insertion fails, capacity state becomes inconsistent":**
  not possible by construction - the atomic claim *is* the insertion. There is no
  separate "accept capacity" step followed by a later "create the row" step to fail
  between; a successful claim **is** a successfully created, fully durable `"booked"` row
  in the same statement.

### Personal + corporate verification

Both `tryClaimPersonalBookedSlot` and `tryClaimCorporateBookedSlot` use the identical
atomic-claim shape (one INSERT...SELECT...WHERE per table, differing only in which
foreign-key column is populated - `membership_id` vs `company_id`) - kept as two small,
explicit, concretely-typed functions rather than one generic one, matching every other
Drizzle-generic-typing decision made across this phase (`.insert()`/`.update()` don't
resolve cleanly generic over a table union the way `.select()` does). Both were tested
directly: a new corporate capacity-race test
(`tests/corporate/concurrency.test.ts`) mirrors the personal one exactly (capacity-1
class, two employees of the same company, one confirmed, one gracefully waitlisted, pool
charged exactly once).

### Waitlist preservation

`services/waitlist.ts` was not touched. Both previously-fixed concurrency tests
(personal credit, corporate credit, waitlist promotion) were re-run as part of the full
suite after this fix and pass unmodified with their existing assertions - confirming
none of the three earlier fixes regressed.

### Test changes

`tests/bookings/concurrency.test.ts`'s capacity-race test was rewritten:

- **Old characterization:** asserted the bug - both concurrent requests fulfilled, 2
  `"booked"` rows against capacity 1, each member individually charged correctly (a pure
  overbooking anomaly, not a credit-accounting one).
- **New expected behavior:** both requests still fulfill (neither errors), but now
  exactly one `"booked"` row and one `"waitlisted"` row exist; the booked member's credit
  is charged (`creditsUsed: 1`, balance 9), the waitlisted member's credit is fully
  restored (`creditsUsed: 0`, balance 10 - back to their starting balance, since their
  reservation was rolled back) - no credit lost, no credit double-spent, no negative
  balance.
- **New test added:** `tests/corporate/concurrency.test.ts` gained a symmetric corporate
  capacity-race test (there wasn't one before - Step 3's original characterization was
  personal-only), per the task's explicit instruction to verify both paths.
- **Repeated concurrency runs:** both the personal and corporate capacity tests, plus
  the full existing suite, re-run **10 times** after the fix - **10/10 stable**,
  identical results every run.

### Full validation

`pnpm test`: **101/101 passing, 16 files** (100 carried forward + 1 new corporate
capacity test; the existing personal capacity test's assertions were updated, not
duplicated). `npx tsc --noEmit`: 0 errors. `pnpm build`: succeeds, same 17 routes as
every prior baseline.

### All four concurrency races: final status

| Race | Status |
|---|---|
| Personal credit (`bookings.book`) | **FIXED** (atomic conditional `UPDATE` reservation) |
| Corporate credit (`corporate-bookings.book`) | **FIXED** (atomic conditional `UPDATE` reservation) |
| Waitlist promotion (`bookings.cancel`/`corporate-bookings.cancel`) | **FIXED** (atomic select-and-claim `UPDATE`) |
| Class capacity (`bookings.book`/`corporate-bookings.book`) | **FIXED** (atomic `INSERT ... SELECT ... WHERE`) |

This is the final intentional concurrency correctness fix planned for this codebase.

## Generic vs. concrete: the Drizzle typing decision

A recurring choice across this phase, worth stating once in one place rather than
re-explaining per fix: some Drizzle operations - `.update()`/`.insert()` - do not
type-check safely when abstracted over a union of different tables (e.g.
`typeof bookings | typeof corporateBookings`), confirmed directly by attempting it: a
real compile error, not a false positive or a silent `any`. `.select().where(eq(...))`,
by contrast, does hold up cleanly generic over the same union - confirmed the same way,
by passing an unrelated table and getting a compile error there too, showing the type
information is genuinely enforced either way.

This is why `hasActiveBooking`/`isClassFull` (`services/booking-eligibility.ts`) are
single generic functions, while every `.update()`/`.insert()`-based operation added or
rewritten in Phase 2D - `reservePersonalCredit`/`reserveCompanyCredit`,
`restorePersonalCredit`/`restoreCompanyCredit`,
`promoteNextPersonalWaitlisted`/`promoteNextCorporateWaitlisted`, and
`tryClaimPersonalBookedSlot`/`tryClaimCorporateBookedSlot` - is instead two small,
concretely-typed, per-domain functions. This is a **deliberate type-safety/design
decision, not accidental duplication**: forcing those into one unsafe generic would have
traded a compile-time guarantee for a few fewer lines, which this project chose not to do.

## Known Limitations and Remaining Risks

- **UI flows were not end-to-end browser tested.** The refactor did not modify any UI
  code, but the server-level tRPC-caller tests in this suite do not prove browser
  behavior - no page was rendered or exercised by any test here.
- **Concurrency tests use the in-memory test database and same-process concurrent
  calls.** The atomic SQL mechanisms themselves were separately spike-tested against a
  file-based SQLite database before being written into production code, but real
  multi-process / HTTP production-load concurrency was not fully tested.
- **The pre-existing unused `activeMembershipFor` function in `reschedules.ts` remains**
  because it predates this work (confirmed present, unused, in the original committed
  baseline) and was outside the authorized refactor scope.
- **The existing difference between `chargePromotedMemberCredit` and
  `chargePromotedCompanyCredit`** was intentionally preserved because behavior
  preservation was the goal - it should be treated as a pre-existing business-rule
  asymmetry, not silently normalized by this refactor.
