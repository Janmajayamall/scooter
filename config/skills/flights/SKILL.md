---
name: flights
description: Keeps views/flights.csv, one row per flight leg. Use it for flight tickets, e-tickets, boarding passes, itinerary confirmations (often forwarded by email), seat or schedule changes and flight cancellations.
---

# Flights: `views/flights.csv`

```csv
date,depart_time,arrive_date,arrive_time,from,to,airline,flight_number,seat,cabin,booking_ref,note,evidence,source
```

One row per flight leg, under that header. Keep rows sorted by `date` and `depart_time`. The CSV rules of your instructions apply.

## The columns

- `date`: local departure date (`YYYY-MM-DD`), as printed on the ticket or boarding pass.
- `depart_time`: local departure time (`HH:MM`), as printed on the ticket or boarding pass.
- `arrive_date`: local arrival date (`YYYY-MM-DD`), as printed on the ticket or boarding pass (written even when the same day as `date`).
- `arrive_time`: local arrival time (`HH:MM`), as printed on the ticket or boarding pass.
- `from`, `to`: IATA airport codes (`BLR`, `DEL`), where the leg departs and arrives.
- `airline`: the airline's name: `IndiGo`, `Air India`, `Lufthansa`.
- `flight_number`: the flight number as printed: `6E 2135`, `AI 501`.
- `seat`: seat assignment when known (`12A`), or empty.
- `cabin`: cabin class when shown (`economy`, `premium economy`, `business`, `first`), or empty.
- `booking_ref`: the PNR or booking reference: `ABC123`.
- `note`: anything else worth keeping, such as terminal, other passengers on the booking, a schedule change, `cancelled`, or a guess, which starts the note with ❓.
- `evidence`: datastore-relative path(s) to the ticket PDF, boarding pass, confirmation image or `.eml`, following the shared evidence rule in your instructions (space-separated if multiple). Never copy files out of `datastore/`. Leave empty when no file is available.
- `source`: the message numbers, such as `#1052`.

## Legs, updates and bookings

- One row per flight leg: a return trip is two rows, and a flight with a connection is two rows with the same `booking_ref`. A ticket for several people is one row per leg; note the other passengers in `note`.
- Record local departure and arrival dates and times as printed on the ticket or boarding pass; never convert across time zones.
- Before adding a row, check for the same `booking_ref` and leg: a booking confirmation that arrives twice (e.g. WhatsApp and email), or a later message (such as a boarding pass, seat assignment or time change), updates the existing row instead of adding a duplicate, appending any new path(s) to `evidence` and message number(s) to `source`.
- A cancellation keeps the row with `cancelled` in `note`, appending the cancellation message to `source` and any cancellation file to `evidence`.
- The price of a flight ticket is also an expense in `views/expenses.csv`, with category `Travel`, dated when it was paid, with the same `source` and `evidence`.
