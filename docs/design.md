# TicketFlow design (Phase 0)

Status: agreed, 29 Dec 2026. If the code and this file disagree, fix one of them in the same commit.

## 1. Scope

**Core (must ship)**

- Register, log in, log out. Two roles: CUSTOMER and ORGANIZER.
- Organizer: create a venue, create an event, generate its seats, publish it, see bookings and revenue.
- Customer: browse, search and filter events, see the seat map, hold seats, pay, see bookings and tickets.
- Seat holds that expire, with no double booking under concurrent load.
- Razorpay test payments: signature check, webhook, duplicate handling, automatic refund when a late payment loses its seat.
- Integration tests, including concurrent booking. CI. Public deployment. README.

**Second (after the core is deployed)**

- BullMQ worker, confirmation emails with retries, live seat updates with Socket.IO.
- Customer cancellation with refund, up to 24 hours before the event.
- k6 load test, Playwright test of the main flow, OpenAPI docs.

**Not building**

Microservices, an admin role, coupons, waiting lists, drag-and-drop seat editor, seat layouts reused across events, OAuth login, QR scanning, cancelling an event that already has bookings.

## 2. Decisions

| # | Decision | Why | What it costs |
| --- | --- | --- | --- |
| 1 | Modular monolith: one Express API, one PostgreSQL | Booking needs one database transaction across seats, payments and tickets. Splitting services would break that. | The whole API scales as one unit |
| 2 | Next.js is frontend only | One place for business rules: Express | We skip Next.js server actions |
| 3 | Next.js forwards `/api/*` to Express | The browser sees one site, so the login cookie is first-party and works in every browser | One extra network hop |
| 4 | Server-side sessions, not JWT | Logout and blocking a user take effect at once; no refresh-token logic | One indexed lookup per request |
| 5 | Row locks (`SELECT ... FOR UPDATE`) for seats | Easy to reason about when one request takes several seats | Buyers of the same seat wait briefly for each other |
| 6 | PostgreSQL decides whether a hold has expired; BullMQ only tidies up | Booking stays correct when Redis or the worker is down | The expiry rule appears in the booking query |
| 7 | Razorpay, not Stripe | Stripe is invite-only for new Indian accounts; Razorpay test mode needs only a verified email | Less known outside India |
| 8 | Pin Prisma 7 (`prisma@7`) | npm's `latest` is currently an 8.0 release candidate with a different query API | One upgrade later |
| 9 | Raw SQL for the locking queries | The Prisma 7 query API has no `FOR UPDATE` | A few hand-written queries, kept in one file |
| 10 | No repository layer | Prisma already is the data-access layer | Services depend on Prisma directly |
| 11 | Money as integer paise | Floating point cannot store 0.1 exactly | Format to rupees in the UI |

## 3. Architecture

```mermaid
flowchart LR
  B[Browser] -->|pages and /api| N[Next.js on Vercel]
  N -->|forwards /api| A[Express API on Render]
  B <-->|Socket.IO, public seat status only| A
  A -->|Prisma 7| P[(PostgreSQL: source of truth)]
  A -->|add jobs| R[(Redis)]
  R -->|take jobs| W[BullMQ worker]
  W --> P
  W --> E[Email API]
  A -->|create order, refund| Z[Razorpay test mode]
  Z -->|signed webhook| A
```

A normal request goes: route → middleware (session, role, Zod validation) → controller → service → Prisma → PostgreSQL.

| Layer | Does | Must not |
| --- | --- | --- |
| Route | Maps URL to middleware and controller | Contain logic |
| Middleware | Session, role, validation, rate limit, errors | Know booking rules |
| Controller | Reads the request, calls one service, sends the response | Touch the database |
| Service | Business rules and transactions | Know about `req` or `res` |

`server.ts` and `worker.ts` are separate entry points to the same code. Locally they run as two processes. On free hosting the API starts the worker inside itself, because Render has no free background worker.

## 4. Database

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o{ venues : owns
  users ||--o{ events : organizes
  users ||--o{ reservations : makes
  users ||--o{ bookings : has
  venues ||--o{ events : hosts
  events ||--o{ event_seats : contains
  events ||--o{ reservations : for
  events ||--o{ bookings : for
  reservations |o--o{ event_seats : "holds now"
  reservations ||--|{ reservation_seats : requested
  event_seats ||--o{ reservation_seats : "listed in"
  reservations ||--o| payments : "paid by"
  reservations ||--o| bookings : becomes
  bookings ||--|{ tickets : contains
  event_seats ||--o{ tickets : "sold as"
```

Every table except `reservation_seats` has a `uuid` primary key named `id`. All times are `timestamptz`.

**users**: `email` (unique, stored lowercase), `password_hash`, `name`, `role`, `created_at`.

**sessions**: `user_id`, `token_hash` (unique), `expires_at`, `created_at`. The cookie holds a random token. We store only its SHA-256 hash, so a leaked table cannot be used to log in.

**venues**: `organizer_id`, `name`, `address`, `city`, `created_at`.

**events**: `organizer_id`, `venue_id`, `title`, `description`, `category`, `starts_at`, `status` (DRAFT, PUBLISHED, CANCELLED), `created_at`, `updated_at`. "Sold out" and "finished" are calculated, not stored.

**event_seats**: one row per seat per event. This is the row we lock.

| Column | Meaning |
| --- | --- |
| `event_id` | The event |
| `section`, `row_label`, `seat_number` | The label, for example Gold / B / 12. Unique together within an event |
| `price_paise` | Price of this seat |
| `status` | AVAILABLE, RESERVED, BOOKED |
| `reservation_id` | Who holds it now. Null unless RESERVED |
| `reserved_until` | When the hold ends. Null unless RESERVED |

**reservations**: `user_id`, `event_id`, `status` (ACTIVE, EXPIRED, RELEASED, CONVERTED), `expires_at`, `created_at`.

**reservation_seats**: `reservation_id`, `event_seat_id` (together the primary key), `price_paise`. Records which seats a reservation asked for, even after the hold is gone. A late payment needs this.

**payments**: `reservation_id` (unique), `amount_paise`, `currency`, `status` (CREATED, CAPTURED, REFUND_PENDING, REFUNDED), `provider_order_id`, `provider_payment_id`, `provider_refund_id` (each unique), `created_at`, `updated_at`. There is no FAILED status: a customer can fail once and then succeed on the same Razorpay order, so a failed attempt must not close the payment.

**bookings**: `reference` (unique, shown to the customer), `user_id`, `event_id`, `reservation_id` (unique), `status` (CONFIRMED, CANCELLED), `total_paise`, `confirmation_sent_at`, `created_at`, `cancelled_at`.

**tickets**: `booking_id`, `event_seat_id`, `code` (unique), `price_paise`, `status` (ACTIVE, CANCELLED).

**webhook_events**: `provider_event_id` (unique), `type`, `payload`, `received_at`, `processed_at`.

### Changes from the original table list

| Original | Now | Why |
| --- | --- | --- |
| `booking_items` and `tickets` | `tickets` only | One ticket is one seat in one booking, so the two tables held the same rows |
| None | `reservation_seats` | See above |
| None | `sessions` | Needed for login |
| `processed_webhooks` | `webhook_events` | Also keeps the payload, so a failed event can be replayed |

### Rules the database enforces

These hold even if our code has a bug.

| Constraint | Prevents |
| --- | --- |
| Unique `tickets(event_seat_id)` where status is ACTIVE | Selling a seat twice. It is partial so a cancelled seat can be sold again |
| Unique `bookings(reservation_id)` | Two bookings from one payment |
| Unique `payments(reservation_id)` | Two orders when the user double-clicks Pay |
| Unique `reservations(user_id, event_id)` where status is ACTIVE | One user holding many sets of seats |
| Unique `webhook_events(provider_event_id)` | Recording the same webhook twice |
| Check on `event_seats`: hold columns are set only when RESERVED | Half-updated seats |

### Indexes for speed

`events(status, starts_at)` for the listing. `event_seats(event_id, section, row_label, seat_number)` for the seat map (the unique constraint provides it). `event_seats(reserved_until)` where RESERVED and `reservations(expires_at)` where ACTIVE for the sweeper. `bookings(user_id, created_at)` for booking history. PostgreSQL does not index foreign keys by itself, so we index the ones we query.

### Normalization

Facts live in one place, with three deliberate exceptions:

- Prices are copied to `reservation_seats` and `tickets`. They record what the customer agreed to pay, which must not change if the organizer edits the price.
- `reserved_until` repeats `reservations.expires_at`, so one locked row answers "is this seat free?". Both are written in the same transaction.
- `events.organizer_id` matches `venues.organizer_id` for now, because organizers can only use their own venues. We keep both because they mean different things: who runs the show, and who manages the venue. They would differ once venues can be shared. Creating an event must check that the venue belongs to the organizer.

## 5. Booking lifecycle

```mermaid
stateDiagram-v2
  [*] --> AVAILABLE
  AVAILABLE --> RESERVED : hold seats, 5 minutes
  RESERVED --> AVAILABLE : hold expires or user releases
  RESERVED --> BOOKED : payment captured
  AVAILABLE --> BOOKED : late payment, seat still free
  BOOKED --> AVAILABLE : booking cancelled
```

A seat is **free** when it is AVAILABLE, or it is RESERVED and `reserved_until` has passed.

**Reserve** (one transaction)

1. Mark this user's own expired reservation for the event as EXPIRED.
2. Lock the seats: `SELECT ... WHERE id = ANY($1) ORDER BY id FOR UPDATE`.
3. If any seat is not free, roll back and return 409.
4. Insert the reservation and its seats. Set the seats to RESERVED.

**Create order** (not one transaction): insert the payment row, call Razorpay, save the order id. Never hold row locks while waiting for another company's server.

**Confirm payment** (one transaction, called by both the browser callback and the webhook)

1. Lock the payment. If it is not CREATED, stop: it is already handled.
2. Lock the reservation, then its seats ordered by id.
3. If every seat is free or still held by this reservation: create the booking and tickets, set seats to BOOKED, reservation to CONVERTED, payment to CAPTURED.
4. Otherwise set the payment to REFUND_PENDING. A job sends the refund.

**Sweep** (every minute while the API is awake): release expired holds, expire old reservations, retry pending refunds, resend missing confirmation emails. In the core this is a plain timer inside the API. In Phase 5 BullMQ takes over: a delayed job per reservation for speed, with the sweep kept as the safety net.

**Lock order everywhere: payment, then reservation, then seats by id.** Two transactions that lock in the same order cannot deadlock on these rows.

### Tested on PostgreSQL 16

A throwaway script ran this schema and these transactions on 22 Dec 2026.

| Test | Result |
| --- | --- |
| 50 users, 1 seat, plain read-then-write | All 50 were told they got it |
| 50 users, 1 seat, with row locks | 1 succeeded, 49 rejected |
| 20 users, 1 seat, 100 rounds, with row locks | Exactly 1 winner every round |
| 30 users taking overlapping sets of 3 seats, 40 rounds | No deadlocks |
| Same payment confirmed 10 times at once | 1 booking |
| Late payment, seat still free | Booked |
| Late payment, seat taken by someone else | Marked for refund |
| Expired hold with no worker running | Next buyer gets the seat |

Not tested yet: Prisma, Razorpay, event cancellation during a reservation. We rebuild these tests properly in Phase 3 and 4.

## 6. API

All paths start with `/api/v1`. Errors look like `{ "error": { "code": "SEATS_UNAVAILABLE", "message": "..." } }`.

| Method and path | Who | Does |
| --- | --- | --- |
| POST `/auth/register`, `/auth/login`, `/auth/logout` | Anyone | Account and session |
| GET `/auth/me` | Logged in | Current user |
| GET `/events` | Anyone | List; filters `q`, `category`, `city`, `from`, `to`; paged |
| GET `/events/:id` | Anyone | Event details |
| GET `/events/:id/seats` | Anyone | Seat map: label, price, free or not. Never who holds it |
| POST `/events/:id/reservations` | Customer | Hold up to 6 seats |
| GET, DELETE `/reservations/:id` | Owner | View or release a hold |
| POST `/reservations/:id/payment` | Owner | Create the order, or return the existing one |
| POST `/payments/verify` | Owner | Browser callback after checkout |
| POST `/webhooks/razorpay` | Razorpay | Signed event; needs the raw body |
| GET `/bookings`, `/bookings/:id` | Owner | History and tickets |
| POST `/bookings/:id/cancel` | Owner | Cancel and refund (second stage) |
| GET, POST `/organizer/venues` | Organizer | Venues |
| GET, POST `/organizer/events` | Organizer | Own events |
| PATCH, DELETE `/organizer/events/:id` | Event owner | Edit; delete drafts only |
| POST `/organizer/events/:id/seats` | Event owner | Generate seats from sections; drafts only |
| POST `/organizer/events/:id/publish`, `/cancel` | Event owner | Change status |
| GET `/organizer/events/:id/bookings`, `/stats` | Event owner | Sales |

Status codes: 400 bad input, 401 not logged in, 403 wrong role, 404 not found or not yours, 409 seat taken or wrong state, 429 too many requests.

Checking the role is not enough. Every organizer query also filters by `organizer_id`, or one organizer could edit another's event.

## 7. Folder structure

```text
ticketflow/
  docker-compose.yml          PostgreSQL and Redis for local work
  docs/design.md
  .github/workflows/ci.yml
  backend/
    prisma/schema.prisma, migrations/, seed.ts
    src/
      server.ts               starts HTTP and sockets
      worker.ts               starts background workers
      app.ts                  builds the Express app; tests import this
      config/                 checked environment variables
      lib/                    prisma, redis, logger, errors
      middleware/             auth, role, validate, rate limit, error handler
      modules/
        auth/                 routes, controller, service, schemas
        venues/
        events/
        reservations/         plus seat-locks.ts, the raw SQL
        payments/             plus razorpay.ts and the webhook
        bookings/
      jobs/                   queues and processors
      realtime/               Socket.IO setup and publish function
    tests/integration/, tests/concurrency/
  frontend/
    src/app/                  pages
    src/components/
    src/features/             events, seats, checkout, organizer
    src/lib/                  API client, formatting
```

Folders follow features, not file types: everything about reservations sits together.

## 8. Timeline

About 2.5 hours a day.

| Phase | Dates | Days | Done when |
| --- | --- | --- | --- |
| 0 Design | 22–30 Dec | 9 | You can explain sections 4 and 5 without notes; repo exists |
| 1 TypeScript basics, setup and auth | 31 Dec–8 Jan | 9 | Login works on the public URL; CI is green |
| 2 Events | 9–15 Jan | 7 | An organizer publishes an event and a customer sees its seat map |
| 3 Booking engine | 16–24 Jan | 9 | The concurrency tests pass in CI |
| 4 Payments | 25 Jan–2 Feb | 9 | Test payment gives tickets; duplicate webhook changes nothing |
| **Core complete** | **2 Feb** | **day 43** | **Can go on your resume** |
| 5 Jobs and live updates | 3–9 Feb | 7 | Seats update in a second browser; emails retry |
| 6 Reliability | 10–14 Feb | 5 | k6 results recorded; security checklist done |
| 7 Polish and Docker | 15–21 Feb | 7 | Good on a phone; full app starts with Docker Compose |
| 8 Docs and interview prep | 22–24 Feb | 3 | README, demo video, practised walkthrough |

If we fall behind, cut from the bottom: Playwright, k6, live updates, cancellation. Never cut the concurrency tests or the webhook handling.

## 9. Hosting

| Part | Where | Limit to know |
| --- | --- | --- |
| Frontend | Vercel | |
| API and worker | Render free web service | Sleeps after 15 idle minutes; about a minute to wake |
| PostgreSQL | Neon free | 100 compute-hours a month, about 400 hours at the smallest size. Do not keep the API awake all day with a pinger, or the sweeper will use this up |
| Redis | Render Key Value free | Memory only, loses data on restart. Acceptable, because PostgreSQL holds the truth and the sweeper re-creates missed work |

We avoid Render's free PostgreSQL because it expires after 30 days. We avoid Upstash's free Redis because BullMQ keeps sending commands when idle and that plan is capped by command count.

Sources, checked 22 Dec 2026: [Stripe India](https://support.stripe.com/questions/stripe-accounts-are-invite-only-in-india), [Razorpay test accounts](https://razorpay.com/docs/payments/payment-gateway/ecommerce-plugins/build-your-own/faqs?preferred-country=IN), [Prisma release status](https://www.prisma.io/docs/orm/release-status), [Render free tier](https://render.com/docs/free), [Neon free plan](https://neon.com/faqs/free-plan-limits-and-quotas), [Upstash and BullMQ](https://upstash.com/docs/redis/integrations/bullmq).

## 10. Settled

- Hold length: 5 minutes.
- Seats per reservation: 6 at most.
- TypeScript is new to Aadithya. Phase 1 starts with two days of basics. Other TypeScript features are taught when the project first needs them.
