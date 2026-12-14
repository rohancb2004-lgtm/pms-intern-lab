# NOTES

## What I changed
- **D1 (same-day turnaround):** `overlaps()` in `packages/domain/src/stay.ts` compared with `<=`,
  so the checkout day counted as occupied. I changed it to `<`. A stay now covers
  `[checkIn, checkOut)`, the same rule as the database's `daterange(..., '[)')`, so a guest can
  check in on the day the previous guest checks out. Availability and room selection both use it.
- **D2 (bad dates):** new `apps/api/src/bookings/stay-rules.ts`. Before touching the database,
  a booking is rejected with 422 and a field error when checkOut is not after checkIn, the stay
  is longer than `MAX_STAY_NIGHTS` (30), checkIn is before today, or checkIn is more than
  `MAX_BOOKING_HORIZON_DAYS` (365) ahead. "Today" is computed in the property's timezone
  (`todayIn(property.timezone)`), not UTC. An unknown `roomTypeId` returns 404.
- **D3 (race → 500):** `createBooking` now runs in one transaction: lock the category's rooms
  (`SELECT ... FOR UPDATE`, ordered by id), release expired holds, pick a free room, insert
  guest + booking + `booking_events` row, commit. Postgres error 23P01 is mapped to 409 in the
  service and, as a safety net, in the exception filter. Verified: 8 concurrent requests for
  3 free suites gave 3×201 and 5×409, no 500.
- **Front-desk actions:** `POST /api/bookings/:id/:action` (confirm, cancel, check-in,
  check-out, no-show). In one transaction it locks the booking row, checks `canTransition()`,
  updates status and `version`, and writes a `booking_events` row.
- **Expired holds:** released by the next request that needs the room (see Q3).

## The four questions

### 1. Why is `SELECT ... FOR UPDATE` not enough when choosing a free room?
`FOR UPDATE` only locks rows that already exist. The booking that would clash with mine does not
exist yet, so two concurrent requests can both read "no overlapping booking", lock nothing in
common, and both insert. I lock the **room rows** instead, because they always exist. The second
request blocks on the same lock until the first commits, then sees its booking and picks another
room or gets 409. Rooms are locked in id order so two requests can't deadlock.

### 2. What happens if the process crashes between inserting the `bookings` row and the `booking_events` row?
Both inserts are in the same transaction. If the process crashes before COMMIT, Postgres rolls
back both, so there is never a booking without its audit row (or the reverse). Before my change
they were separate statements, so a crash could leave a booking with no history.

### 3. How does a stale hold get released if no cron job runs?
Lazily, on the write path. When a booking request locks a category's rooms, it first cancels any
hold on those rooms whose `holdExpiresAt` has passed and that overlaps the requested dates, and
writes a `cancelled` event with reason `hold_expired`. This happens in the same transaction as the
new booking. Confirming an expired hold also cancels it and returns 409 `hold_expired`. That 409
is thrown after the transaction commits, so the release is kept.

### 4. If your service already checks availability, why is the exclusion constraint still necessary?
My check only protects requests that go through `createBooking`. A future code path (for example
the channel webhook), a bug, a migration script or a manual SQL insert can skip it. The exclusion
constraint is enforced by Postgres for every writer, so overlapping stays on one room are
impossible no matter where the insert comes from. The application check gives a clear 409 and
picks a free room; the constraint is the guarantee.

## Guarantees: why each holds, and what would break it
- **No double booking.** Holds because of the exclusion constraint, plus the room lock so the
  normal path never hits it. Broken by: dropping the constraint, or changing the occupying
  statuses in code without changing the constraint's `WHERE status IN (...)`.
- **Same-day turnaround allowed.** Holds because code and database both use half-open `[)`
  ranges. Broken by: one side using inclusive ranges again.
- **Invalid dates get 422.** Holds because `assertBookableStay` runs before any query. Broken by:
  computing "today" in UTC (between 00:00 and 05:30 IST it would be yesterday's date).
- **Concurrent requests for the last room: one wins, the rest get 409.** Holds because of the
  room-row lock inside the transaction. Broken by: a new write path that inserts bookings without
  taking the same lock, or locking rooms in a different order (deadlocks).
- **Repeated actions are safe; illegal transitions get 409.** Holds because the booking row is
  locked, so concurrent clicks run one after another, and the second sees the new status (same
  status → 200, unchanged). Illegal moves return 409 with the allowed list. Broken by: reading the
  status without `FOR UPDATE`.
- **Every transition is audited.** Holds because the event row is written in the same transaction
  as the change. Broken by: writing events outside the transaction, or a new path that updates
  status directly.

## Assumptions (spec gaps)
- Repeating an action that already happened returns 200 with the booking unchanged, rather than 409.
- Whole category full → 409 `sold_out`; exclusion-constraint clash → 409 `room_unavailable`.
- A 30-night stay is allowed; 31 is rejected.
- Locking every room of a category serialises bookings for that category. That's simple and safe
  for one property, but would limit throughput under heavy load. A finer lock (per room, trying
  rooms in order) would scale better.

## Not done (ran out of time) and how I would do it
- **Room blocks (#15):** in a transaction, lock the room row, refuse with 409 if any occupying stay
  overlaps, then insert. Bookings already treat blocks as busy and lock the same room rows, so
  both directions would be safe.
- **Guest dedupe (#14):** normalise email (trim, lowercase) and phone (digits only), look up an
  existing guest before inserting, and add a unique index to make it safe under concurrency.
- **Idempotency-Key (#18):** insert the key into `idempotency_keys` first; the primary key makes a
  concurrent duplicate wait. Store the response, and replay it for the same key and the same
  request hash. Reject the same key with a different body.
- **Channel webhook (#3–#7):** verify the HMAC over the raw body with `timingSafeEqual` (401 if it
  fails); insert into `channel_events` with `ON CONFLICT DO NOTHING` to detect duplicates (200
  duplicate); create bookings through the same locked path (409 sold_out); park events for an
  unknown `external_ref` (202) and replay them before the `reservation.created` request returns;
  ignore modifications to cancelled bookings (200 ignored).

## Other
- `scripts/demo.sh` uses GNU `date -d`, which fails on macOS. I checked D2 and D3 with curl
  instead.
- AI use: I used Claude (an AI assistant) to help implement these changes and draft these notes.
  I ran every change locally, checked the results, and can explain each one.
