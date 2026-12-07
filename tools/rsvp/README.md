# RSVP backend

`rsvp.html` talks to a Google Apps Script web app (`Code.gs`) bound to the
guest-list spreadsheet. The spreadsheet holds every guest's details, so it
never goes in this repo; `Code.gs` contains no guest data and is safe to commit.

## Sheet layout

**Guests** — one row per person. Column order doesn't matter; headers do
(change the names in `CONFIG.GUEST_COLS` if yours differ). Extra columns
(address, notes…) are ignored.

| Party | First | Last  | Phone        |
|-------|-------|-------|--------------|
| P01   | John  | Smith | 888-123-4567 |
| P01   | Jane  | Doe   | 999-123-4444 |
| P01   | Timmy | Smith |              |

- A guest signs in with **their own** last name + phone (same row). Any one
  match opens the whole party, so one person can reply for everyone.
- Names compare on letters only, lowercased (`O'Neil` = `oneil`). Phones compare
  on digits, with a leading US `1` dropped. Several numbers in one cell can be
  separated by `,` `;` `/` or newlines.
- Guests with no phone (kids) still appear in their party; they just can't sign in.
- A guest with an empty Party cell is a party of one.

**Menu** — one row per dish:

| Course    | Dish            | Description                               |
|-----------|-----------------|-------------------------------------------|
| Appetizer | Lobster Bisque  | Gulf of Maine lobster, sherry, chives.    |
| Entree    | Seared Scallops | Day-boat scallops, brown butter, capers.  |
| Side      | Grilled Asparagus | Lemon zest and shaved parmesan.         |

Guests pick one appetizer, one entrée and two different sides. Don't rename a
dish after people have chosen it: replies store the dish name.

**RSVPs** and **RSVP Log** are created on the first reply. RSVPs has one row per
guest, overwritten when they change their answer; RSVP Log keeps every submission.

## Deploy

1. In the sheet: **Extensions → Apps Script**. Replace `Code.gs` with this file's
   contents. Set `CONFIG.DEADLINE`.
2. Run `checkGuestList` once from the editor (approve the permissions prompt).
   The log lists each guest's normalised phone(s) and the parsed menu — check
   for typos and anyone with no phone.
3. **Deploy → New deployment → Web app**: *Execute as* **Me**, *Who has access*
   **Anyone**. Copy the URL ending in `/exec`.
4. Paste it into `ENDPOINT` near the top of the script in `rsvp.html`.

After editing `Code.gs`, use **Deploy → Manage deployments → Edit → Version: New
version** so the `/exec` URL stays the same.

## Testing

- With `ENDPOINT` empty, or with `?demo` on the URL, the page runs against
  made-up data: sign in as `Smith` / `8881234567` or `Doe` / `9991234444`.
- Opening the `/exec` URL in a browser should show `{"ok":true,"service":"rsvp"}`.

## Abuse guard

Lookups need a phone and last name from the same row, and failures are counted
across everyone: after 40 in 15 minutes, lookups pause until things go quiet
(`CONFIG.MAX_FAILS`, `CONFIG.FAIL_WINDOW_SECONDS`). Responses include only first
and last names and earlier menu choices, never phones or addresses.
