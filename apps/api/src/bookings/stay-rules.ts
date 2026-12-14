import { MAX_BOOKING_HORIZON_DAYS, MAX_STAY_NIGHTS } from "@pms/contracts"
import { addDays, nightsBetween } from "@pms/domain"
import { DomainError } from "../common/domain-error"

interface FieldError {
  path: string
  message: string
}

/**
 * Business rules a stay must satisfy before we touch the database.
 * `today` is the property-local calendar date (todayIn(property.timezone)),
 * never a UTC date. Returns 422 with one entry per broken rule.
 */
export function assertBookableStay(checkIn: string, checkOut: string, today: string): void {
  const errors: FieldError[] = []

  if (checkOut <= checkIn) {
    errors.push({ path: "checkOut", message: "checkOut must be after checkIn (at least one night)" })
  } else if (nightsBetween(checkIn, checkOut) > MAX_STAY_NIGHTS) {
    errors.push({ path: "checkOut", message: `stay is longer than ${MAX_STAY_NIGHTS} nights` })
  }

  if (checkIn < today) {
    errors.push({ path: "checkIn", message: `checkIn is in the past (property today is ${today})` })
  } else if (checkIn > addDays(today, MAX_BOOKING_HORIZON_DAYS)) {
    errors.push({
      path: "checkIn",
      message: `checkIn is more than ${MAX_BOOKING_HORIZON_DAYS} days ahead`,
    })
  }

  if (errors.length > 0) {
    throw new DomainError("validation_error", "Request failed validation", 422, errors)
  }
}
