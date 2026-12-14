import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from "@nestjs/common"
import { z } from "zod"
import {
  availabilityQuery,
  bookingAction,
  createBookingInput,
  listBookingsQuery,
  transitionInput,
} from "@pms/contracts"
import { DomainError } from "../common/domain-error"
import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
  ) {}

  /**
   * Seeded defect D2 (TASKS.md, hidden test #9):
   * the body is parsed for *shape* only. checkOut <= checkIn, past dates,
   * zero-night stays and the booking horizon are all accepted here and only
   * fail later inside Postgres — as a 500.
   */
  @Post("bookings")
  async create(@Body() body: unknown) {
    const input = createBookingInput.parse(body)
    return this.bookings.createBooking(input)
  }

  @Post("bookings/:id/:action")
  @HttpCode(200)
  async action(@Param("id") id: string, @Param("action") action: string, @Body() body: unknown) {
    // A malformed id would make Postgres throw 22P02 (a 500); it is simply not found.
    if (!z.string().uuid().safeParse(id).success) {
      throw new DomainError("not_found", "Booking not found", 404)
    }
    const input = transitionInput.parse(body ?? {})
    const parsed = bookingAction.safeParse(action)
    if (!parsed.success) {
      throw new DomainError("validation_error", "Request failed validation", 422, [
        { path: "action", message: `unknown action '${action}'; expected one of ${bookingAction.options.join(", ")}` },
      ])
    }
    return this.bookings.transition(id, parsed.data, input.reason)
  }

  /** Seeded gap (#15): maintenance blocks cannot be created through the API. */
  @Post("room-blocks")
  async createBlock(@Body() _body: unknown) {
    throw new DomainError("not_implemented", "Room blocks are not implemented yet", 501)
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}
