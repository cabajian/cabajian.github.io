/**
 * RSVP backend for the wedding site: a Google Apps Script web app bound to
 * the guest-list spreadsheet. See tools/rsvp/README.md for setup.
 *
 * The page POSTs JSON as text/plain (so the browser skips the CORS
 * preflight, which Apps Script can't answer):
 *   { action: "lookup", phone, last }
 *   { action: "submit", phone, last, guests: [{ key, attending, appetizer, entree, sides: [a, b] }] }
 *
 * A guest is found only when a phone number and last name sit on the SAME
 * row of the Guests tab; the reply then covers that guest's whole party.
 * Nothing guest-specific lives in this file — it is safe to commit.
 */

const CONFIG = {
  GUESTS_SHEET: "Guests",
  MENU_SHEET: "Menu",
  RSVP_SHEET: "RSVPs", // created on first reply; one row per guest, updated in place
  LOG_SHEET: "RSVP Log", // created on first reply; every submission appended

  // Header names in the Guests tab (matched ignoring case and spaces).
  // A Phone cell may hold several numbers separated by , ; / or newlines.
  GUEST_COLS: { party: "Party", first: "First", last: "Last", phone: "Phone" },
  // Header names in the Menu tab. Course is Appetizer, Entree or Side.
  MENU_COLS: { course: "Course", dish: "Dish", description: "Description" },

  // Replies can be changed until this moment; after it the page shows them read-only.
  DEADLINE: "2027-05-01T23:59:59-04:00",

  // Crude brute-force guard: after this many failed lookups (from anyone)
  // within the window, lookups pause until the window passes.
  MAX_FAILS: 40,
  FAIL_WINDOW_SECONDS: 15 * 60,
};

const RSVP_HEADERS = ["Party", "First", "Last", "Attending", "Appetizer", "Entree", "Side 1", "Side 2", "Updated"];
const LOG_HEADERS = ["Timestamp", "Party", "First", "Last", "Attending", "Appetizer", "Entree", "Side 1", "Side 2"];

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
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// Lets you confirm the deployment is live by opening the /exec URL.
function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ ok: true, service: "rsvp" })).setMimeType(
    ContentService.MimeType.JSON
  );
}

/* ---------------- actions ---------------- */

function lookup_(req) {
  if (tooManyFails_()) return { ok: false, error: "busy" };
  const party = findParty_(req.phone, req.last);
  if (!party) {
    noteFail_();
    return { ok: false, error: "not_found" };
  }
  const replies = readReplies_();
  return {
    ok: true,
    party: {
      guests: party.members.map((g) => ({
        key: guestKey_(g),
        first: String(g.first).trim(),
        last: String(g.last).trim(),
        reply: replies[party.id + "|" + guestKey_(g)] || null,
      })),
    },
    menu: readMenu_(),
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
    const party = findParty_(req.phone, req.last);
    if (!party) {
      noteFail_();
      return { ok: false, error: "not_found" };
    }
    const menu = readMenu_();
    const names = (course) => menu[course].map((d) => d.name);
    const sent = {};
    (Array.isArray(req.guests) ? req.guests : []).forEach((g) => (sent[g && g.key] = g));

    // Every member of the party needs a complete answer.
    const rows = [];
    for (const m of party.members) {
      const g = sent[guestKey_(m)];
      const who = String(m.first).trim();
      if (!g || (g.attending !== "yes" && g.attending !== "no")) return invalid_("Missing a reply for " + who + ".");
      const row = { first: String(m.first).trim(), last: String(m.last).trim(), attending: g.attending, appetizer: "", entree: "", sides: ["", ""] };
      if (g.attending === "yes") {
        const sides = Array.isArray(g.sides) ? g.sides : [];
        if (names("appetizer").indexOf(g.appetizer) < 0) return invalid_("Choose an appetizer for " + who + ".");
        if (names("entree").indexOf(g.entree) < 0) return invalid_("Choose an entrée for " + who + ".");
        if (sides.length !== 2 || sides[0] === sides[1] || sides.some((s) => names("side").indexOf(s) < 0))
          return invalid_("Choose two different sides for " + who + ".");
        row.appetizer = g.appetizer;
        row.entree = g.entree;
        row.sides = sides;
      }
      rows.push(row);
    }

    writeReplies_(party.id, rows);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function invalid_(message) {
  return { ok: false, error: "invalid", message: message };
}

/* ---------------- guests ---------------- */

function normName_(s) {
  return String(s == null ? "" : s).replace(/[^a-zA-Z]/g, "").toLowerCase();
}

function normPhone_(s) {
  let d = String(s == null ? "" : s).replace(/\D/g, "");
  if (d.length === 11 && d.charAt(0) === "1") d = d.slice(1);
  return d;
}

function guestKey_(g) {
  return normName_(g.first) + "|" + normName_(g.last);
}

function findParty_(phone, last) {
  const p = normPhone_(phone);
  const l = normName_(last);
  if (p.length !== 10 || !l) return null;

  const guests = readTable_(CONFIG.GUESTS_SHEET, CONFIG.GUEST_COLS).filter((g) => normName_(g.first) || normName_(g.last));
  const match = guests.find(
    (g) => normName_(g.last) === l && String(g.phone).split(/[,;\/\n]/).map(normPhone_).indexOf(p) >= 0
  );
  if (!match) return null;

  const id = String(match.party).trim();
  // A guest with no party id is a party of one.
  if (!id) return { id: "row" + match._row, members: [match] };
  return { id: id, members: guests.filter((g) => String(g.party).trim() === id) };
}

/* ---------------- menu ---------------- */

function readMenu_() {
  const menu = { appetizer: [], entree: [], side: [] };
  readTable_(CONFIG.MENU_SHEET, CONFIG.MENU_COLS).forEach((r) => {
    const c = normName_(r.course);
    const course = c.indexOf("app") === 0 ? "appetizer" : c.indexOf("ent") === 0 || c.indexOf("main") === 0 ? "entree" : c.indexOf("side") === 0 ? "side" : null;
    const name = String(r.dish).trim();
    if (course && name) menu[course].push({ name: name, description: String(r.description || "").trim() });
  });
  return menu;
}

/* ---------------- replies ---------------- */

function readReplies_() {
  const sheet = SpreadsheetApp.getActive().getSheetByName(CONFIG.RSVP_SHEET);
  const out = {};
  if (!sheet || sheet.getLastRow() < 2) return out;
  sheet
    .getRange(2, 1, sheet.getLastRow() - 1, RSVP_HEADERS.length)
    .getValues()
    .forEach((r) => {
      const key = String(r[0]).trim() + "|" + normName_(r[1]) + "|" + normName_(r[2]);
      out[key] = {
        attending: String(r[3]).toLowerCase() === "yes" ? "yes" : "no",
        appetizer: String(r[4]),
        entree: String(r[5]),
        sides: [String(r[6]), String(r[7])].filter(String),
        updated: r[8] instanceof Date ? r[8].toISOString() : String(r[8]),
      };
    });
  return out;
}

function writeReplies_(partyId, rows) {
  const sheet = ensureSheet_(CONFIG.RSVP_SHEET, RSVP_HEADERS);
  const log = ensureSheet_(CONFIG.LOG_SHEET, LOG_HEADERS);
  const now = new Date();

  const n = sheet.getLastRow() - 1;
  const existing = n > 0 ? sheet.getRange(2, 1, n, 3).getValues() : [];
  const rowOf = {};
  existing.forEach((r, i) => (rowOf[String(r[0]).trim() + "|" + normName_(r[1]) + "|" + normName_(r[2])] = i + 2));

  rows.forEach((r) => {
    const values = [partyId, r.first, r.last, r.attending === "yes" ? "Yes" : "No", r.appetizer, r.entree, r.sides[0], r.sides[1], now];
    const at = rowOf[partyId + "|" + normName_(r.first) + "|" + normName_(r.last)];
    if (at) sheet.getRange(at, 1, 1, values.length).setValues([values]);
    else sheet.appendRow(values);
    log.appendRow([now].concat(values.slice(0, 8)));
  });
}

/* ---------------- helpers ---------------- */

// Reads a tab into objects keyed by the names in `cols`, finding each column
// by its header (ignoring case and spaces). Adds _row (1-based sheet row).
function readTable_(name, cols) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sheet) throw new Error("Missing sheet: " + name);
  const values = sheet.getDataRange().getValues();
  const header = values[0].map((h) => String(h).replace(/\s+/g, "").toLowerCase());
  const idx = {};
  Object.keys(cols).forEach((k) => {
    idx[k] = header.indexOf(cols[k].replace(/\s+/g, "").toLowerCase());
    if (idx[k] < 0) throw new Error('Sheet "' + name + '" needs a "' + cols[k] + '" column');
  });
  return values.slice(1).map((r, i) => {
    const o = { _row: i + 2 };
    Object.keys(idx).forEach((k) => (o[k] = r[idx[k]]));
    return o;
  });
}

function ensureSheet_(name, headers) {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight("bold");
  }
  return sheet;
}

function isClosed_() {
  return Date.now() > new Date(CONFIG.DEADLINE).getTime();
}

function tooManyFails_() {
  return Number(CacheService.getScriptCache().get("rsvp_fails") || 0) >= CONFIG.MAX_FAILS;
}

function noteFail_() {
  const cache = CacheService.getScriptCache();
  cache.put("rsvp_fails", String(Number(cache.get("rsvp_fails") || 0) + 1), CONFIG.FAIL_WINDOW_SECONDS);
}

/* ---------------- manual checks (run from the Apps Script editor) ---------------- */

// Lists each guest that can sign in and the party they open, so you can spot
// typos in phone numbers before the invitations go out.
function checkGuestList() {
  const guests = readTable_(CONFIG.GUESTS_SHEET, CONFIG.GUEST_COLS);
  guests.forEach((g) => {
    const phones = String(g.phone).split(/[,;\/\n]/).map(normPhone_).filter(String);
    const bad = phones.filter((p) => p.length !== 10);
    console.log(
      [g.party, g.first, g.last].join(" / ") +
        (phones.length ? "  phones: " + phones.join(", ") : "  (no phone — can't sign in)") +
        (bad.length ? "  ⚠ not 10 digits: " + bad.join(", ") : "")
    );
  });
  console.log(JSON.stringify(readMenu_(), null, 2));
}
