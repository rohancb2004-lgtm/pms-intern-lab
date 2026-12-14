import type { StayRange } from "@pms/contracts"

/**
 * A stay is the half-open interval [from, to): the guest sleeps on every night
 * from `from` up to but NOT including `to`.
 *
 * So a guest checking out on the 12th frees the room on the 12th, and another
 * guest may check in that same day.
 *
 * ---------------------------------------------------------------------------
 * Seeded defect D1 (see TASKS.md, hidden test #8): the comparison below is
 * inclusive at both ends, so a same-day turnaround is reported as a clash.
 * One character is wrong. The unit test in stay.test.ts fails today.
 * ---------------------------------------------------------------------------
 */
export function overlaps(a: StayRange, b: StayRange): boolean {
  return a.from < b.to && b.from < a.to
}

export function isValidStay(a: StayRange): boolean {
  return a.from < a.to
}
