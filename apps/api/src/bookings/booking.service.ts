import { Inject, Injectable, Logger } from "@nestjs/common"
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm"
import { HOLD_TTL_MINUTES } from "@pms/contracts"
import type { BookingAction, CreateBookingInput, BookingStatus } from "@pms/contracts"
import type { Database } from "@pms/db"
import {
  bookingEvents,
  bookings,
  channels,
  guests,
  properties,
  roomBlocks,
  roomTypes,
  rooms,
} from "@pms/db"
import { allowedTransitions, canTransition, nightsBetween, overlaps, todayIn } from "@pms/domain"
import { occupyingStatuses } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"
import { assertBookableStay } from "./stay-rules"

const actionTarget: Record<BookingAction, BookingStatus> = {
  confirm: "confirmed",
  cancel: "cancelled",
  "check-in": "checked_in",
  "check-out": "checked_out",
  "no-show": "no_show",
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]

/** Postgres 23P01 = exclusion_violation. Drizzle may wrap the driver error in `cause`. */
export function isExclusionViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null
  return e?.code === "23P01" || e?.cause?.code === "23P01"
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name)

  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * Create a booking. Everything happens in ONE transaction:
   *
   *   1. lock every candidate room of the category (SELECT ... FOR UPDATE,
   *      in id order so two requests never deadlock),
   *   2. release expired holds on those rooms that overlap the stay,
   *   3. pick a free room, insert guest + booking + booking_event.
   *
   * We lock ROOM rows, not booking rows: a booking that does not exist yet
   * has no row to lock, but the room does. A second request for the same
   * category waits at step 1 until the first commits, then sees its booking.
   *
   * The exclusion constraint stays as the last line of defence: if anything
   * slips past the lock, Postgres raises 23P01 and we answer 409, never 500.
   */
  async createBooking(input: CreateBookingInput) {
    const property = await this.property()
    assertBookableStay(input.checkIn, input.checkOut, todayIn(property.timezone))

    const type = await this.db.query.roomTypes.findFirst({
      where: and(eq(roomTypes.id, input.roomTypeId), eq(roomTypes.propertyId, property.id)),
    })
    if (!type) throw new DomainError("not_found", "Room type not found", 404)

    const channelCode = input.source === "walkin" ? "walkin" : "direct"
    const channel = await this.channel(channelCode)
    if (!channel) throw new DomainError("channel_unknown", "Channel not configured", 500)

    try {
      const bookingId = await this.db.transaction(async (tx) => {
        const room = await this.lockFreeRoom(tx, property.id, input.roomTypeId, input.checkIn, input.checkOut)
        if (!room) {
          throw new DomainError("sold_out", "No room of that category is free for those dates", 409)
        }

        // NOTE (defect #14): still one guest row per request; dedupe comes later.
        const [guest] = await tx
          .insert(guests)
          .values({
            name: input.guest.name,
            email: input.guest.email ?? null,
            phone: input.guest.phone ?? null,
          })
          .returning()

        const holdExpiresAt = input.hold ? new Date(Date.now() + HOLD_TTL_MINUTES * 60_000) : null

        const [booking] = await tx
          .insert(bookings)
          .values({
            propertyId: property.id,
            roomId: room.id,
            roomTypeId: input.roomTypeId,
            guestId: guest!.id,
            channelId: channel.id,
            checkIn: input.checkIn,
            checkOut: input.checkOut,
            status: input.hold ? "hold" : "confirmed",
            adults: input.adults,
            children: input.children,
            rateCents: type.baseRateCents * nightsBetween(input.checkIn, input.checkOut),
            currency: property.currency,
            holdExpiresAt,
            notes: input.notes ?? null,
          })
          .returning()

        await tx.insert(bookingEvents).values({
          bookingId: booking!.id,
          propertyId: property.id,
          type: "created",
          actor: input.source === "walkin" ? "front-desk" : "channel",
          payload: { status: booking!.status, roomId: room.id },
        })

        return booking!.id
      })

      return this.getById(bookingId)
    } catch (error) {
      if (isExclusionViolation(error)) {
        throw new DomainError("room_unavailable", "That room is already taken for those dates", 409)
      }
      throw error
    }
  }

  /**
   * Front-desk action on one booking. In one transaction: lock the booking
   * row (SELECT ... FOR UPDATE), check the state machine, update, and write
   * the booking_events row. Two clicks on "cancel" serialise on the row lock;
   * the second sees "cancelled" and gets the booking back unchanged.
   */
  async transition(id: string, action: BookingAction, reason?: string) {
    const to = actionTarget[action]

    const outcome = await this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(bookings).where(eq(bookings.id, id)).for("update")
      if (!current) throw new DomainError("not_found", "Booking not found", 404)
      const from = current.status as BookingStatus

      // Repeating an action that already happened is a no-op, not an error.
      if (from === to) return { kind: "unchanged" as const }

      if (!canTransition(from, to)) {
        throw new DomainError("illegal_transition", `Cannot ${action} a booking that is ${from}`, 409, {
          from,
          attempted: to,
          allowed: allowedTransitions[from],
        })
      }

      // An expired hold cannot be confirmed: release the room, then refuse.
      const expired =
        from === "hold" && current.holdExpiresAt !== null && current.holdExpiresAt <= new Date()
      const next: BookingStatus = expired ? "cancelled" : to

      await tx
        .update(bookings)
        .set({
          status: next,
          holdExpiresAt: next === "confirmed" ? null : current.holdExpiresAt,
          updatedAt: new Date(),
          version: sql`${bookings.version} + 1`,
        })
        .where(eq(bookings.id, id))

      await tx.insert(bookingEvents).values({
        bookingId: id,
        propertyId: current.propertyId,
        type: next,
        actor: expired ? "system" : "front-desk",
        payload: expired ? { from, to: next, reason: "hold_expired" } : { from, to: next, reason: reason ?? null },
      })

      return { kind: expired ? ("expired" as const) : ("applied" as const) }
    })

    // Thrown after the transaction commits, so the room really is released.
    if (outcome.kind === "expired") {
      throw new DomainError("hold_expired", "The hold expired; the room has been released", 409)
    }
    return this.getById(id)
  }

  async list(filters: { from?: string; to?: string; status?: string }) {
    const where = []
    if (filters.status) where.push(eq(bookings.status, filters.status))
    if (filters.from && filters.to) {
      where.push(
        sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${filters.from}, ${filters.to}, '[)')`,
      )
    }

    const rows = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(bookings.checkIn))
      .limit(500)

    return rows.map((r) => ({ ...r.booking, guestName: r.guestName, roomNumber: r.roomNumber, roomTypeCode: r.roomTypeCode, channelCode: r.channelCode }))
  }

  async getById(id: string) {
    const [row] = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(eq(bookings.id, id))

    if (!row) throw new DomainError("not_found", "Booking not found", 404)
    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  /**
   * Inside a transaction: lock the category's rooms, free stale holds, and
   * return the first room with no overlapping stay or block (or null).
   */
  private async lockFreeRoom(
    tx: Tx,
    propertyId: number,
    roomTypeId: number,
    checkIn: string,
    checkOut: string,
  ) {
    const candidates = await tx
      .select()
      .from(rooms)
      .where(
        and(
          eq(rooms.propertyId, propertyId),
          eq(rooms.roomTypeId, roomTypeId),
          eq(rooms.status, "in_service"),
        ),
      )
      .orderBy(rooms.id)
      .for("update")
    if (candidates.length === 0) return null
    const ids = candidates.map((c) => c.id)

    await this.releaseExpiredHolds(tx, ids, checkIn, checkOut)

    const [stays, blocks] = await Promise.all([
      tx
        .select({ roomId: bookings.roomId, checkIn: bookings.checkIn, checkOut: bookings.checkOut })
        .from(bookings)
        .where(and(inArray(bookings.roomId, ids), inArray(bookings.status, occupyingStatuses))),
      tx
        .select({ roomId: roomBlocks.roomId, startsOn: roomBlocks.startsOn, endsOn: roomBlocks.endsOn })
        .from(roomBlocks)
        .where(inArray(roomBlocks.roomId, ids)),
    ])

    const wanted = { from: checkIn, to: checkOut }
    return (
      candidates.find((room) => {
        const clash =
          stays.some((s) => s.roomId === room.id && overlaps(wanted, { from: s.checkIn, to: s.checkOut })) ||
          blocks.some((b) => b.roomId === room.id && overlaps(wanted, { from: b.startsOn, to: b.endsOn }))
        return !clash
      }) ?? null
    )
  }

  /**
   * No cron job: a hold past holdExpiresAt is released lazily, by whichever
   * request next needs its room. Runs inside the caller's transaction, after
   * the room rows are locked, so the release and the new booking commit together.
   */
  private async releaseExpiredHolds(tx: Tx, roomIds: number[], from: string, to: string) {
    const released = await tx
      .update(bookings)
      .set({ status: "cancelled", updatedAt: new Date(), version: sql`${bookings.version} + 1` })
      .where(
        and(
          inArray(bookings.roomId, roomIds),
          eq(bookings.status, "hold"),
          lte(bookings.holdExpiresAt, new Date()),
          sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)') && daterange(${from}, ${to}, '[)')`,
        ),
      )
      .returning({ id: bookings.id, propertyId: bookings.propertyId })

    if (released.length > 0) {
      await tx.insert(bookingEvents).values(
        released.map((b) => ({
          bookingId: b.id,
          propertyId: b.propertyId,
          type: "cancelled",
          actor: "system",
          payload: { from: "hold", to: "cancelled", reason: "hold_expired" },
        })),
      )
    }
  }

  private async property() {
    const [row] = await this.db.select().from(properties).limit(1)
    if (!row) throw new DomainError("property_missing", "No property configured", 500)
    return row
  }

  private async channel(code: string) {
    const [row] = await this.db.select().from(channels).where(eq(channels.code, code))
    return row ?? null
  }

  /** Exposed for the future state-machine work; unused by the base UI for now. */
  async eventsFor(bookingId: string) {
    return this.db
      .select()
      .from(bookingEvents)
      .where(eq(bookingEvents.bookingId, bookingId))
      .orderBy(bookingEvents.createdAt)
  }
}
