/**
 * Atlasso play counter (Google Apps Script).
 *
 * The game sends a tiny "+1" here when someone opens it, is new, starts a game
 * or finishes one. This adds it to a Google Sheet, one row per day.
 * No names, cookies or IP addresses: just counts.
 *
 * Anyone can add a +1 (the game is public). There is no way to read the totals
 * through this script: only Boone's Google account can open the sheet.
 *
 * Setup: paste this file, run setup() once, then Deploy > New deployment >
 * Web app (Execute as: Me, Who has access: Anyone).
 */

const SHEET_NAME = 'Daily';
const HEADERS = ['Day', 'Visits', 'New players', 'Games started', 'Games finished'];
const COLUMN = { visit: 2, new_player: 3, game_start: 4, game_finish: 5 };
const TIME_ZONE = 'America/New_York';

function doPost(e) {
  let event = '';
  try { event = JSON.parse(e.postData.contents).event; } catch (err) { /* ignore junk */ }
  if (!COLUMN[event]) return reply({ ok: false });
  const lock = LockService.getScriptLock();
  lock.waitLock(5000);   // two +1s at the same moment shouldn't overwrite each other
  try {
    const sh = dailySheet();
    const today = Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd');
    let row = sh.getLastRow();
    if (row < 2 || sh.getRange(row, 1).getDisplayValue() !== today) {
      sh.appendRow(["'" + today, 0, 0, 0, 0]);
      row = sh.getLastRow();
    }
    const cell = sh.getRange(row, COLUMN[event]);
    cell.setValue((Number(cell.getValue()) || 0) + 1);
  } finally {
    lock.releaseLock();
  }
  return reply({ ok: true });
}

function dailySheet() {
  // Works attached to a sheet, or on its own (then it makes "Atlasso stats" in Drive once)
  let ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    const props = PropertiesService.getScriptProperties();
    const id = props.getProperty('SHEET_ID');
    if (id) ss = SpreadsheetApp.openById(id);
    else { ss = SpreadsheetApp.create('Atlasso stats'); props.setProperty('SHEET_ID', ss.getId()); }
  }
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
  }
  return sh;
}

// Run this once from the editor: it makes the sheet and asks Google for permission
function setup() {
  Logger.log('Stats sheet: ' + dailySheet().getParent().getUrl());
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
