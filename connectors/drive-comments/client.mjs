import { ConnectedTools } from '../../agents/connected-tools.mjs';
import { AutomationError } from '../../core/errors.mjs';

export const COMMENT_READ_TOOL = 'google_drive.get_file_comments';

// A cursor is accepted only after every bounded page succeeds; never checkpoint a partial listing.
export function createCommentsReader({ session = new ConnectedTools({ tools: [COMMENT_READ_TOOL] }) } = {}) {
  return {
    async readComments(config) {
      const comments = [];
      const seen = new Set();
      const ids = new Set();
      let token;
      for (let page = 0; page < 10; page += 1) {
        const result = await session.call(COMMENT_READ_TOOL, {
          id: config.fileId, include_deleted: true, page_size: 100, ...(token ? { page_token: token } : {}),
        });
        const identity = result.fileId ?? result.spreadsheetId;
        if (identity !== config.fileId || !Array.isArray(result.comments) || result.comments.length > 100) {
          throw new AutomationError('DRIVE_COMMENTS_RESULT_INVALID', 'Google returned an invalid file comment page.');
        }
        for (const comment of result.comments) {
          if (typeof comment?.id !== 'string' || ids.has(comment.id)) {
            throw new AutomationError('DRIVE_COMMENTS_RESULT_INVALID', 'Google returned duplicate or invalid comment identities.');
          }
          ids.add(comment.id);
          comments.push(comment);
        }
        token = result.nextPageToken;
        if (token === null || token === undefined || token === '') return { fileId: config.fileId, comments };
        if (typeof token !== 'string' || token.length > 4096 || seen.has(token)) {
          throw new AutomationError('DRIVE_COMMENTS_PAGING_INVALID', 'Google returned a stalled comment page.');
        }
        seen.add(token);
      }
      throw new AutomationError('DRIVE_COMMENTS_READ_BOUND', 'The file exceeds the complete comment read bound.');
    },
    close() { session.close(); },
  };
}
