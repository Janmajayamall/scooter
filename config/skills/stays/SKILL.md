---
name: stays
description: Keeps views/stays.csv, one row per hotel, Airbnb or other travel stay. Use it for hotel confirmations, Airbnb bookings, hostel, resort or homestay reservations (often forwarded by email), check-in details, changes and cancellations.
---

# Stays: `views/stays.csv`

```csv
check_in,check_in_time,check_out,check_out_time,nights,name,type,location,booking_ref,note,evidence,source
```

One row per stay when travelling, under that header. Keep rows sorted by `check_in` and `check_in_time` (a row without a `check_in_time` goes after the others of its `check_in` date). The CSV rules of your instructions apply.

## The columns

- `check_in`: check-in date (`YYYY-MM-DD`), local at the property.
- `check_in_time`: check-in time (`HH:MM`) when stated, or empty.
- `check_out`: check-out date (`YYYY-MM-DD`), local at the property.
- `check_out_time`: check-out time (`HH:MM`) when stated, or empty.
- `nights`: number of nights as a whole number (`3`), derived from `check_in` and `check_out` when not stated.
- `name`: the property or listing name (`Taj West End`, `Sunny Loft in Indiranagar`).
- `type`: one of `hotel`, `airbnb`, `hostel`, `resort`, `homestay` or `other`.
- `location`: city, area or neighbourhood (`Bengaluru`, `North Goa`).
- `booking_ref`: booking confirmation or reservation reference (`HMA12345`), or empty.
- `note`: anything else worth keeping, such as room type, other guests, a change, `cancelled`, or a guess, which starts the note with ❓.
- `evidence`: datastore-relative path(s) to the booking confirmation PDF, image or `.eml`, following the shared evidence rule in your instructions (space-separated if multiple). Never copy files out of `datastore/`. Leave empty when no file is available.
- `source`: the message numbers, such as `#1052`.

## Stays, updates and bookings

- One row per stay when travelling.
- Before adding a row, check for the same `booking_ref`, or the same `check_in` and `name`: a confirmation that arrives twice, or a later message (such as updated dates, room or check-in instructions), updates the existing row instead of adding a duplicate, appending any new path(s) to `evidence` and message number(s) to `source`.
- A cancellation keeps the row with `cancelled` in `note`, appending the cancellation message to `source` and any cancellation file to `evidence`.
- The price of a stay is also an expense in `views/expenses.csv`, with category `Travel`, dated when it was paid, with the same `source` and `evidence`.
