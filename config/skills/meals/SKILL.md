---
name: meals
description: Keeps views/meals.csv, one row for each meal, snack or drink. Use it when the owner sends a photo of food or a drink, or says what they ate or drank, and for the meal a restaurant bill or receipt shows, which is also an expense.
---

# Meals: `views/meals.csv`

```csv
date,time,meal,description,est_kcal,place,note,evidence,source
```

One row per meal or drink, under that header. The CSV rules of your instructions apply.

## The columns

- `date`, `time`: when it was eaten (`time` is the start time, `HH:MM`). A photo sent at the table infers `time` from the message's time; a meal described later takes the time the owner gives or that can be inferred (such as from a receipt). If `time` cannot be inferred, leave it empty and ask (see below).
- `meal`: one of `breakfast`, `lunch`, `dinner`, `snack` or `drink`, from what it is and when.
- `description`: what it was, in a few words: `poke bowl with salmon and rice`. Name a dish as the menu or the owner does.
- `est_kcal`: your estimate of its calories, a whole number rounded to the nearest 10: `650`. It is always an estimate, from the photo, the portion and the dish, and the column's name says so. When the owner gives the number, from a label or an app, use theirs and say where it came from in `note`.
- `place`: where it was eaten: the restaurant's or café's name, `home`, `office`, or another place. A restaurant bill or caption can settle `place`; if it cannot be inferred, leave it empty and ask (see below).
- `note`: anything else worth keeping, such as who it was with ("with Sam"), or a guess, which starts the note with ❓.
- `evidence`: datastore-relative path(s) to photos of the dish, menu or receipt when available, following the shared evidence rule in your instructions (space-separated if multiple). Never copy files out of `datastore/`. Leave empty when no file is available.
- `source`: the message numbers, such as `#1050`.

## How to file

- For every entry in `views/meals.csv` (meals, snacks and drinks), if start time (`time`) or `place` cannot be inferred from the message (a photo sent at the table still infers `time` from the message's time; a restaurant bill or caption can settle `place`), follow the never-wait rule: file what is known with missing fields empty, start `note` with ❓ saying what is missing, add a line to `memory/needs-review.md`, ask with `send --reply-to`, and mark the message done. In a backfill run that may not change `memory/`, file what is known with ❓ and ask nothing.
- A photo of the food and the receipt for it are one meal: both numbers go in `source`, both files go in `evidence` (space-separated), and the receipt is also an expense in `views/expenses.csv`.
- A person mentioned with a meal, such as "lunch with Sam" on a food photo, stays in this row's `note`: it isn't time spent with people unless the owner tells you about the time itself.
- Coffee, tea, juice and other drinks on their own are `drink`, unless `memory/preferences.md` says otherwise.
- Estimate generously rather than not at all; an estimate that matters to the owner, such as one they ask about, is a guess to mark ❓.
