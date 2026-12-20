/**
 * @OnlyCurrentDoc
 *
 * RSVP backend for the wedding site: a Google Apps Script web app bound to
 * the "Guest List" spreadsheet. See tools/rsvp/README.md for setup.
 *
 * The page POSTs JSON as text/plain (so the browser skips the CORS
 * preflight, which Apps Script can't answer):
 *   { action: "lookup", phone, last }
 *   { action: "submit", phone, last, message,
 *     guests: [{ key, attending, choices: { Entree: "…" }, dietary, plusOneName }] }
 *
 * Sign-in: a phone number from any guest in the party (Phone column) plus
 * the last name of anyone in that party. The reply then
 * covers the whole party.
 *
 * Replies are written straight onto each guest's row in the Guests tab
 * (Wedding Day - RSVP, Entree, Dietary Notes, Plus-One Name, RSVP Updated),
 * and every submission is appended to the RSVP Log tab.
 *
 * Nothing guest-specific lives in this file, so it is safe to commit.
 */

const CONFIG = {
  GUESTS_SHEET: "Guests",
  MENU_SHEET: "Menu",
  LOG_SHEET: "RSVP Log",
  GUARD_SHEET: "Guard Log", // one row a day: failed lookups and pauses

  // Header names in the Guests tab. Matching ignores case, spaces, accents and
  // punctuation, so "Entrée" and "Entree" are the same column.
  GUEST_COLS: {
    first: "First Name",
    last: "Last Name",
    party: "Party",
    rsvp: "Wedding Day - RSVP", // YES / NO
    dietary: "Dietary Notes",
    plusOneName: "Plus-One Name",
    updated: "RSVP Updated",
  },
  // Every column listed here can hold a phone number that signs a guest in.
  PHONE_COLS: ["Phone"],

  // Header names in the Menu tab. A course whose "Guests Choose" is Yes becomes
  // a pick-one question for each attending guest, saved to the Guests column
  // with the same name as the course (e.g. "Entree"). Every other dish is
  // shown on the page as served to everyone.
  MENU_COLS: { course: "Course", dish: "Dish", description: "Description", choose: "Guests Choose" },

  // A guest row whose last name is exactly "Guest" (e.g. "Jean's" / "Guest")
  // is a plus-one: the page asks for their name.
  PLUS_ONE_LAST: "Guest",

  // Replies can be changed until this moment; after it the page shows them read-only.
  DEADLINE: "2027-04-01T23:59:59-04:00",

  // Crude brute-force guard: after this many failed lookups (from anyone)
  // within the window, lookups pause until the window passes.
  MAX_FAILS: 40,
  FAIL_WINDOW_SECONDS: 15 * 60,

  MAX_TEXT: 500, // longest dietary note / message we keep
};

const GUARD_HEADERS = ["Date", "Failed lookups", "Pauses", "Last pause started"];

const LOG_HEADERS = [
  "Timestamp", "Party", "First Name", "Last Name", "Attending", "Meal",
  "Dietary Notes", "Plus-One Name", "Message to the Couple",
];

/* ---------------- web app entry points ---------------- */

function doPost(e) {
  let out;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    if (req.action === "lookup") out = lookup_(req);
    else if (req.action === "submit") out = submit_(req);
    else out = { ok: false, error: "bad_request" };
  } catch (err) {
    console.error(err);
    out = { ok: false, error: "server" };
  }
  return json_(out);
}

// Lets you confirm the deployment is live by opening the /exec URL.
function doGet() {
  return json_({ ok: true, service: "rsvp" });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------------- actions ---------------- */

function lookup_(req) {
  if (tooManyFails_()) return { ok: false, error: "busy" };
  const guests = readGuests_();
  const party = findParty_(guests, req.phone, req.last);
  if (!party) {
    noteFail_();
    return { ok: false, error: "not_found" };
  }
  const menu = readMenu_();
  return {
    ok: true,
    party: { guests: party.members.map((g) => publicGuest_(g, menu)) },
    menu: publicMenu_(menu),
    deadline: CONFIG.DEADLINE,
    closed: isClosed_(),
  };
}

function submit_(req) {
  if (tooManyFails_()) return { ok: false, error: "busy" };
  if (isClosed_()) return { ok: false, error: "closed" };

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    // Re-read under the lock so rows added or sorted since the lookup are fine.
    const guests = readGuests_();
    const party = findParty_(guests, req.phone, req.last);
    if (!party) {
      noteFail_();
      return { ok: false, error: "not_found" };
    }
    const menu = readMenu_();
    const choiceCourses = menu.courses.filter((c) => c.choose);
    const sent = {};
    (Array.isArray(req.guests) ? req.guests : []).forEach((g) => {
      if (g && typeof g.key === "string") sent[g.key] = g;
    });

    // Every member of the party needs a complete answer.
    const replies = [];
    for (const m of party.members) {
      const g = sent[guestKey_(m)];
      const who = displayName_(m);
      if (!g || (g.attending !== "yes" && g.attending !== "no")) return invalid_("Let us know whether " + who + " can make it.");
      const reply = { member: m, attending: g.attending, choices: {}, dietary: "", plusOneName: "" };
      if (g.attending === "yes") {
        const picked = g.choices && typeof g.choices === "object" ? g.choices : {};
        for (const c of choiceCourses) {
          const dish = picked[c.name];
          if (c.dishes.map((d) => d.name).indexOf(dish) < 0) return invalid_("Choose " + article_(c.name) + " for " + who + ".");
          reply.choices[c.name] = dish;
        }
        reply.dietary = cleanText_(g.dietary);
        if (m.plusOne) reply.plusOneName = cleanText_(g.plusOneName).slice(0, 80);
      }
      replies.push(reply);
    }

    writeReplies_(party, replies, choiceCourses, cleanText_(req.message));
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function invalid_(message) {
  return { ok: false, error: "invalid", message: message };
}

/* ---------------- guests ---------------- */

// Lowercase letters and digits only, accents dropped: "O'Neil" = "oneil", "Entrée" = "entree".
function norm_(s) {
  return String(s == null ? "" : s)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase();
}

function normPhone_(s) {
  let d = String(s == null ? "" : s).replace(/\D/g, "");
  if (d.length === 11 && d.charAt(0) === "1") d = d.slice(1);
  return d;
}

// A cell may hold several numbers separated by , ; / or new lines.
function phonesIn_(cell) {
  return String(cell == null ? "" : cell)
    .split(/[,;\/\n]/)
    .map(normPhone_)
    .filter((p) => p.length === 10);
}

function guestKey_(g) {
  return norm_(g.first) + "|" + norm_(g.last);
}

function displayName_(g) {
  if (g.plusOne) return String(g.plusOneName || "").trim() || String(g.first).trim() + " guest";
  return String(g.first).trim();
}

// Reads the Guests tab into objects. Each keeps its sheet row (_row) and raw
// cells (_cells), so replies can be written back in place.
function readGuests_() {
  const values = sheet_(CONFIG.GUESTS_SHEET).getDataRange().getValues();
  const cols = columnsOf_(values[0], CONFIG.GUESTS_SHEET, CONFIG.GUEST_COLS);
  const header = values[0].map(norm_);
  const phoneCols = CONFIG.PHONE_COLS.map((h) => header.indexOf(norm_(h))).filter((i) => i >= 0);
  if (!phoneCols.length) throw new Error('Sheet "' + CONFIG.GUESTS_SHEET + '" needs a phone column');

  const out = [];
  values.slice(1).forEach((r, i) => {
    const g = { _row: i + 2, _cells: r };
    Object.keys(cols).forEach((k) => (g[k] = r[cols[k]]));
    if (!norm_(g.first) && !norm_(g.last)) return; // blank row
    g.phones = [].concat.apply([], phoneCols.map((c) => phonesIn_(r[c])));
    g.plusOne = norm_(g.last) === norm_(CONFIG.PLUS_ONE_LAST);
    g.partyId = String(g.party).trim() || "row" + g._row; // no party: a party of one
    out.push(g);
  });
  return out;
}

function findParty_(guests, phone, last) {
  const p = normPhone_(phone);
  const l = norm_(last);
  if (p.length !== 10 || !l) return null;

  // Parties that hold this phone number…
  const ids = {};
  guests.forEach((g) => {
    if (g.phones.indexOf(p) >= 0) ids[g.partyId] = true;
  });
  // …and someone in them (not a plus-one placeholder) with this last name.
  const id = Object.keys(ids).find((pid) =>
    guests.some((g) => g.partyId === pid && !g.plusOne && norm_(g.last) === l)
  );
  if (!id) return null;
  return { id: id, members: guests.filter((g) => g.partyId === id) };
}

// What the page may see: names and their earlier reply. Never phones or addresses.
function publicGuest_(g, menu) {
  const rsvp = norm_(g.rsvp);
  let reply = null;
  if (rsvp === "yes" || rsvp === "no") {
    const choices = {};
    menu.courses.forEach((c) => {
      if (c.choose && c._col >= 0) choices[c.name] = String(g._cells[c._col] || "");
    });
    reply = {
      attending: rsvp,
      choices: choices,
      dietary: String(g.dietary || ""),
      plusOneName: g.plusOne ? String(g.plusOneName || "") : "",
      updated: g.updated instanceof Date ? g.updated.toISOString() : String(g.updated || ""),
    };
  }
  return {
    key: guestKey_(g),
    first: String(g.first).trim(),
    last: String(g.last).trim(),
    plusOne: g.plusOne,
    reply: reply,
  };
}

/* ---------------- menu ---------------- */

// Returns { courses: [{ name, choose, dishes: [{ name, description }], _col }] }
// in sheet order. _col is the Guests column that stores a chosen course
// (-1 if missing; checkSetup flags it).
function readMenu_() {
  const values = sheet_(CONFIG.MENU_SHEET).getDataRange().getValues();
  const cols = columnsOf_(values[0], CONFIG.MENU_SHEET, CONFIG.MENU_COLS);
  const guests = sheet_(CONFIG.GUESTS_SHEET);
  const guestHeader = guests.getRange(1, 1, 1, guests.getLastColumn()).getValues()[0].map(norm_);
  const courses = [];
  values.slice(1).forEach((r) => {
    const course = String(r[cols.course]).trim();
    const dish = String(r[cols.dish]).trim();
    if (!course || !dish) return;
    let c = courses.find((x) => norm_(x.name) === norm_(course));
    if (!c) {
      c = { name: course, choose: false, dishes: [], _col: guestHeader.indexOf(norm_(course)) };
      courses.push(c);
    }
    if (norm_(r[cols.choose]) === "yes") c.choose = true;
    c.dishes.push({ name: dish, description: String(r[cols.description] || "").trim() });
  });
  return { courses: courses };
}

function publicMenu_(menu) {
  return { courses: menu.courses.map((c) => ({ name: c.name, choose: c.choose, dishes: c.dishes })) };
}

/* ---------------- replies ---------------- */

function writeReplies_(party, replies, choiceCourses, message) {
  const sheet = sheet_(CONFIG.GUESTS_SHEET);
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const cols = columnsOf_(header, CONFIG.GUESTS_SHEET, CONFIG.GUEST_COLS);
  const log = ensureLog_();
  const now = new Date();

  replies.forEach((r, i) => {
    const row = r.member._row;
    const yes = r.attending === "yes";
    const set = (col, value) => sheet.getRange(row, col + 1).setValue(value);
    set(cols.rsvp, yes ? "YES" : "NO");
    choiceCourses.forEach((c) => {
      if (c._col >= 0) set(c._col, yes ? r.choices[c.name] : "");
    });
    set(cols.dietary, safe_(r.dietary));
    if (r.member.plusOne) set(cols.plusOneName, safe_(r.plusOneName));
    set(cols.updated, now);

    const meal = yes ? choiceCourses.map((c) => c.name + ": " + r.choices[c.name]).join("; ") : "";
    log.appendRow([
      now, party.id, String(r.member.first).trim(), String(r.member.last).trim(), yes ? "Yes" : "No",
      meal, safe_(r.dietary), safe_(r.plusOneName), i === 0 ? safe_(message) : "",
    ]);
  });
}

function ensureLog_() {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(CONFIG.LOG_SHEET);
  if (!sheet) sheet = ss.insertSheet(CONFIG.LOG_SHEET);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(LOG_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, LOG_HEADERS.length).setFontWeight("bold");
  }
  return sheet;
}

/* ---------------- helpers ---------------- */

function sheet_(name) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sheet) throw new Error("Missing sheet: " + name);
  return sheet;
}

// Maps each key of `cols` to its 0-based column index, by header name.
function columnsOf_(headerRow, sheetName, cols) {
  const header = headerRow.map(norm_);
  const idx = {};
  Object.keys(cols).forEach((k) => {
    idx[k] = header.indexOf(norm_(cols[k]));
    if (idx[k] < 0) throw new Error('Sheet "' + sheetName + '" needs a "' + cols[k] + '" column');
  });
  return idx;
}

function cleanText_(s) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, CONFIG.MAX_TEXT);
}

// Guest-typed text never becomes a formula in the sheet.
function safe_(s) {
  s = String(s == null ? "" : s);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function article_(word) {
  return (/^[aeiou]/i.test(word) ? "an " : "a ") + word.toLowerCase().replace(/\bentree\b/g, "entrée");
}

function isClosed_() {
  return Date.now() > new Date(CONFIG.DEADLINE).getTime();
}

function tooManyFails_() {
  return Number(CacheService.getScriptCache().get("rsvp_fails") || 0) >= CONFIG.MAX_FAILS;
}

function noteFail_() {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get("rsvp_fails") || 0) + 1;
  cache.put("rsvp_fails", String(fails), CONFIG.FAIL_WINDOW_SECONDS);
  // The fail that reaches the limit starts a pause; once paused, no more fails
  // are counted, so each pause is tallied once.
  try {
    tallyFail_(fails === CONFIG.MAX_FAILS);
  } catch (err) {
    console.error(err); // the tally is a nice-to-have; never fail a lookup over it
  }
}

// Adds one failed lookup (and a pause, if this one started it) to today's row
// in the Guard Log tab, in the script's time zone. A steady stream of pauses
// day after day means something is guessing; a few failed lookups a day are
// guests mistyping.
function tallyFail_(paused) {
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(3000)) return;
  try {
    const sheet = ensureGuardLog_();
    const tz = Session.getScriptTimeZone();
    const now = new Date();
    const today = Utilities.formatDate(now, tz, "yyyy-MM-dd");
    let row = sheet.getLastRow();
    const last = row < 2 ? "" : sheet.getRange(row, 1).getValues()[0][0];
    const lastDay = last instanceof Date ? Utilities.formatDate(last, tz, "yyyy-MM-dd") : String(last).replace(/^'/, "");
    if (row < 2 || lastDay !== today) {
      sheet.appendRow(["'" + today, 0, 0, ""]);
      row = sheet.getLastRow();
    }
    const range = sheet.getRange(row, 2, 1, 3);
    const v = range.getValues()[0];
    range.setValues([[
      Number(v[0] || 0) + 1,
      Number(v[1] || 0) + (paused ? 1 : 0),
      paused ? "'" + Utilities.formatDate(now, tz, "h:mm a") : v[2],
    ]]);
  } finally {
    lock.releaseLock();
  }
}

function ensureGuardLog_() {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(CONFIG.GUARD_SHEET);
  if (!sheet) sheet = ss.insertSheet(CONFIG.GUARD_SHEET);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(GUARD_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, GUARD_HEADERS.length).setFontWeight("bold");
  }
  return sheet;
}

/* ---------------- manual checks (run from the Apps Script editor) ---------------- */

// Run once after pasting the script (it also brings up the permissions prompt).
// Lists every party and who in it can sign in, then anything in the sheet that
// needs fixing before invitations go out. Changes nothing except creating the
// RSVP Log and Guard Log tabs if they're missing.
function checkSetup() {
  const guests = readGuests_();
  const menu = readMenu_();
  const problems = [];

  const parties = {};
  guests.forEach((g) => (parties[g.partyId] = (parties[g.partyId] || []).concat([g])));
  Object.keys(parties).forEach((id) => {
    const members = parties[id];
    const phones = [].concat.apply([], members.map((g) => g.phones)).filter((p, i, a) => a.indexOf(p) === i);
    console.log(
      id + ": " + members.map((g) => (g.plusOne ? "[plus-one] " : "") + g.first + " " + g.last).join(", ") +
        "  | sign-in phones: " + (phones.length ? phones.join(", ") : "none")
    );
    if (!phones.length) problems.push('Party "' + id + '" has no phone number, so nobody in it can sign in.');
    if (id.indexOf("row") === 0) problems.push(members[0].first + " " + members[0].last + " has no Party, so they reply on their own.");
  });

  // Phone cells that don't hold a 10-digit number.
  const header = sheet_(CONFIG.GUESTS_SHEET).getDataRange().getValues()[0].map(norm_);
  CONFIG.PHONE_COLS.forEach((h) => {
    const c = header.indexOf(norm_(h));
    if (c < 0) return problems.push('No "' + h + '" column in Guests.');
    guests.forEach((g) => {
      const raw = String(g._cells[c] || "").trim();
      if (raw && !phonesIn_(raw).length) problems.push(g.first + " " + g.last + ': "' + raw + '" in ' + h + " isn't a 10-digit number.");
    });
  });

  // A phone in two parties opens whichever one also has the typed last name.
  const seen = {};
  guests.forEach((g) =>
    g.phones.forEach((p) => {
      seen[p] = seen[p] || {};
      seen[p][g.partyId] = true;
    })
  );
  Object.keys(seen).forEach((p) => {
    if (Object.keys(seen[p]).length > 1) problems.push("Phone ending " + p.slice(-4) + " is in more than one party: " + Object.keys(seen[p]).join(", "));
  });

  const choose = menu.courses.filter((c) => c.choose);
  if (!choose.length) problems.push('No course in the Menu tab has "Guests Choose" set to Yes.');
  choose.forEach((c) => {
    if (c._col < 0) problems.push('The Guests tab needs a "' + c.name + '" column to store each guest\'s choice.');
  });
  console.log("Menu: " + JSON.stringify(menu.courses.map((c) => ({ course: c.name, choose: c.choose, dishes: c.dishes.map((d) => d.name) }))));
  console.log("Deadline: " + CONFIG.DEADLINE + (isClosed_() ? " (already passed!)" : ""));

  ensureLog_();
  ensureGuardLog_();
  console.log(problems.length ? "Needs attention:\n- " + problems.join("\n- ") : "All good.");
}

// Clears the failed-lookup counter if you locked yourself out while testing.
function resetLookupGuard() {
  CacheService.getScriptCache().remove("rsvp_fails");
}
