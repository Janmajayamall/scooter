---
name: people
description: Keeps views/people.csv, the time the owner spends with people and what it was about, one row per chat or interaction. Use it only when the owner tells you about time spent with someone, such as "spent the past 30 minutes with Sam planning the Goa trip", not for a person mentioned in passing.
---

# People: `views/people.csv`

```csv
date,start,end,minutes,people,topic,note,source
```

One row per chat or interaction (not one row per person), under that header. Keep rows sorted by `date` and `start`. The CSV rules of your instructions apply.

## The columns

- `date`, `start`, `end`: when the chat or interaction happened, started and ended (`HH:MM`, or `YYYY-MM-DD HH:MM` if crossing midnight). Work them out from the message time when possible: "for the past 30 minutes", sent at 21:13, has `start` `20:43`, `end` `21:13` and `minutes` `30`.
- `minutes`: how long it lasted, in whole minutes, computed from `start` and `end` (or given by the owner: an hour is `60`). Kept alongside `start` and `end`.
- `people`: each person's full name, written consistently across rows. When multiple people were in the same chat or interaction, put all of them in this single field, comma-separated and quoted per RFC 4180: `"Sam Patel, Priya Rao"`. Look at existing rows in `views/people.csv`: if the owner gives only a first or short name and it uniquely matches a full name already in `views/people.csv`, infer that full name. If it matches multiple people or has no full name in `views/people.csv`, file your best guess with ❓ in `note`, record it in `memory/needs-review.md`, and ask for the full name (see below).
- `topic`: what it was about, in a few words: `planning the Goa trip`. Optional: leave empty if not given and do not ask.
- `note`: anything else worth keeping, such as the place, or a guess, which starts the note with ❓. Optional: leave empty if not given and do not ask.
- `source`: the message numbers, such as `#1061`.

## When to add rows

- Add rows only when the owner tells you about time spent with someone. A person mentioned in passing, such as "lunch with Sam" on a food photo or receipt, stays in that entry (in the meal's `note`), not here.
- Always ask for `date`, `start`, `end` and full name(s) whenever any of them cannot be inferred from the message (or from existing full names in `views/people.csv`). Follow the never-wait rule: file what is known (or best guess) with missing fields empty, start `note` with ❓ saying what is missing or guessed, add a line to `memory/needs-review.md`, ask with `send --reply-to`, and mark the message done. In a backfill run that may not change `memory/`, file what is known with ❓ and ask nothing.
- Do not ask for `topic` or `note` when they are not given.
