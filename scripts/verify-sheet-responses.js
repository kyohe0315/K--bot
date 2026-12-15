'use strict';

const legacy = require('../responses');
const { makeReader, compile, comparable } = require('../sheetResponses');

async function main() {
  const fetchRows = makeReader({
    spreadsheetId: process.env.KBOT_SHEETS_ID,
    credential: JSON.parse(process.env.KBOT_SHEETS_SERVICE_ACCOUNT_JSON || '{}')
  });
  const compiled = compile(await fetchRows(), legacy);
  const same = JSON.stringify(comparable(compiled)) === JSON.stringify(comparable(legacy));
  console.log('[sheet-responses] ' + (same ? 'matches' : 'differs') + '; ' + compiled.length + ' sheet rules; ' + legacy.length + ' bundled rules');
  if (!same) process.exitCode = 1;
}

main().catch(() => {
  console.error('[sheet-responses] verification failed; check the private sheet access and inputs');
  process.exitCode = 1;
});
