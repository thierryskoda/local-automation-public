import { ConnectedTools } from '../../agents/connected-tools.mjs';
import { AutomationError } from '../../core/errors.mjs';

export const SHEET_READ_TOOLS = ['google_drive.get_spreadsheet_metadata', 'google_drive.get_spreadsheet_range'];

// Resolving the immutable tab ID before every read tolerates tab renames and grows the
// bounded range when rows are appended, without guessing a tab name or scanning other tabs.
export function createSheetsReader({ session = new ConnectedTools({ tools: SHEET_READ_TOOLS }) } = {}) {
  return {
    async readRows(config) {
      const metadata = await session.call(SHEET_READ_TOOLS[0], { spreadsheet_id: config.spreadsheetId });
      if (metadata.spreadsheetId !== config.spreadsheetId || !Array.isArray(metadata.sheets)) {
        throw new AutomationError('SHEETS_IDENTITY_INVALID', 'Google returned a different or invalid spreadsheet.');
      }
      const matches = metadata.sheets.filter((sheet) => sheet.properties?.sheetId === config.sheetId);
      if (matches.length !== 1) throw new AutomationError('SHEETS_TAB_MISSING', 'The configured sheet tab is unavailable.');
      const { title, gridProperties } = matches[0].properties;
      const { rowCount, columnCount } = gridProperties ?? {};
      if (typeof title !== 'string' || !title || !Number.isSafeInteger(rowCount) || rowCount < 1
          || rowCount > 2000 || !Number.isSafeInteger(columnCount) || columnCount < 1 || columnCount > 52
          || rowCount * columnCount > 50000) {
        throw new AutomationError('SHEETS_READ_BOUND', 'The sheet exceeds the configured safe read bounds.');
      }
      const column = columnCount <= 26 ? String.fromCharCode(64 + columnCount) : `A${String.fromCharCode(64 + columnCount - 26)}`;
      const data = await session.call(SHEET_READ_TOOLS[1], {
        spreadsheet_id: config.spreadsheetId,
        sheet_name: `'${title.replaceAll("'", "''")}'`,
        range: `A1:${column}${rowCount}`,
      });
      if (!Array.isArray(data.values) || data.values.length > rowCount
          || data.values.some((row) => !Array.isArray(row) || row.length > columnCount)) {
        throw new AutomationError('SHEETS_RESULT_INVALID', 'Google returned invalid cell values.');
      }
      return { sheetId: config.sheetId, title, rows: data.values };
    },
    close() { session.close(); },
  };
}
