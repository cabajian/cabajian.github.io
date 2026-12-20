# RSVP backend

`rsvp.html` talks to a Google Apps Script web app (`Code.gs`) bound to the
**Guest List** spreadsheet. The spreadsheet holds every guest's details, so it
never goes in this repo; `Code.gs` contains no guest data and is safe to commit.

## Sheet layout

The script finds columns by header name (ignoring case, spaces, accents and
punctuation), so you can reorder columns freely. Don't rename the headers
below without changing `CONFIG` in `Code.gs`.

**Guests**: one row per person.

| Column | Used for |
|---|---|
| First Name, Last Name | Shown on the page; Last Name is half of sign-in |
| Party | Everyone with the same Party replies together. Blank = a party of one |
| Phone | Any guest's number in this column signs their party in |
| Wedding Day - RSVP | Written by the script: `YES` / `NO` |
| Entree | Written by the script: the guest's entrée (one column per course guests choose; see Menu) |
| Dietary Notes | Written by the script |
| Plus-One Name | Written by the script for plus-one rows |
| RSVP Updated | Written by the script: when the party last replied |

- **Sign-in**: the last name of anyone in the party plus a phone number from
  anyone in the party. Names compare on letters only (`O'Neil` = `oneil`);
  phones compare on digits, with a leading US `1` dropped. A cell can hold
  several numbers separated by `,` `;` `/` or new lines.
- **Plus-ones**: a row whose Last Name is `Guest` (e.g. `Jean's` / `Guest`) is a
  plus-one. The page asks for their name and writes it to Plus-One Name. A
  plus-one's last name can't be used to sign in.
- Kids, or anyone with no phone, still appear in their party; someone else in
  the party replies for them.
- Every other column (address, notes, thank-you tracking…) is left alone.

**Menu**: one row per dish.

| Course | Dish | Description | Guests Choose |
|---|---|---|---|
| Salad | … | … | No |
| Entree | Baked Salmon | … | Yes |
| Side | Baked Bacon Champ | … | No |

- A course with **Guests Choose = Yes** becomes a pick-one question for each
  attending guest, saved to the Guests column with the same name as the
  course (`Entree`). Every other dish is shown as "served to everyone".
- Don't rename a dish after people have chosen it: replies store the dish name.
  If you add an entrée, also add it to the Entree column's dropdown in Guests.

**RSVP Summary**: formulas only: invited / attending / declined / waiting,
entrée counts for the caterer, parties still to reply, and dietary notes.

**RSVP Log**: every submission appended (timestamp, party, guest, answer,
meal, dietary notes, plus-one name and the party's note to the couple). It's the
history; Guests always holds the latest answer.

**Guard Log**: one row a day with the number of failed lookups, how many
15-minute pauses the guard started (see Abuse guard) and when the last one
began. The script adds the tab the first time it needs it.

## Deploy

1. Open the Guest List sheet → **Extensions → Apps Script**.
2. Replace everything in `Code.gs` with this folder's `Code.gs`. Check
   `CONFIG.DEADLINE` (replies lock after it). Save.
3. Optional: **Project Settings → Show "appsscript.json"**, then paste this
   folder's `appsscript.json` (New York time zone and web-app defaults).
4. In the function dropdown pick **checkSetup** → **Run**. Approve the
   permissions prompt (it only asks for this one spreadsheet, because of
   `@OnlyCurrentDoc`). The log lists every party with its sign-in phones and
   ends with "All good." or a list of things to fix.
5. **Deploy → New deployment → ⚙ → Web app**. *Execute as*: **Me**.
   *Who has access*: **Anyone**. Deploy and copy the URL ending in `/exec`.
6. Open that URL in a browser: you should see `{"ok":true,"service":"rsvp"}`.
7. Paste the URL into `ENDPOINT` near the top of the `<script>` in `rsvp.html`,
   commit and push.

After editing `Code.gs` later, use **Deploy → Manage deployments → ✏ Edit →
Version: New version → Deploy** so the `/exec` URL stays the same.

## Testing

- With `ENDPOINT` empty, or with `?demo` on the URL, the page runs against
  made-up guests and the real menu: sign in as `Smith` or `Doe` with
  `888-123-4567`. Demo replies live only in that browser tab.
- To test for real, reply as yourself, check your Guests row and the RSVP Log,
  then clear your row's RSVP cells and delete your RSVP Log rows.

## Abuse guard

Lookups need a phone number and a last name from the same party, and failures
are counted across everyone: after 40 in 15 minutes, lookups pause until
things go quiet (`CONFIG.MAX_FAILS`, `CONFIG.FAIL_WINDOW_SECONDS`). If you lock
yourself out while testing, run `resetLookupGuard` from the editor. The
Guard Log tab counts failed lookups and pauses per day, so you can see whether
something keeps tripping the guard. Apps Script never sees who is calling (no
IP address), so the guard can't block one caller; that would need a proxy in
front of the script, such as a route on the site's Cloudflare Worker. Responses
include only names and earlier answers, never phones or addresses. Guest-typed
text that starts with `=`, `+`, `-` or `@` is stored as plain text so it can't
run as a formula.

## Previews before merging

Cloudflare builds every push to a branch other than `main` as a preview
version that isn't served on the live site, so you can try the RSVP page from
that build's preview link before merging. Only `main` deploys to everyone.
