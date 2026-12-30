// The "2.0 is available" note. 1.x reads update-notice.json from the main branch of this repo
// and shows it on the home page only when "show" is true there, so it stays off until the owner
// turns it on. The link may only open this repo's releases page.

const NOTICE_URL = 'https://raw.githubusercontent.com/iamanthonyterry/screen-display/main/update-notice.json';
const ALLOWED_LINK = /^https:\/\/github\.com\/iamanthonyterry\/screen-display\/releases(\/[A-Za-z0-9._\-/]*)?$/;

function cleanNotice(data) {
  if (!data || typeof data !== 'object' || data.show !== true) return null;
  const text = (v, max) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
  const message = text(data.message, 200);
  const url = typeof data.url === 'string' && ALLOWED_LINK.test(data.url) ? data.url : '';
  if (!message || !url) return null;
  return { title: text(data.title, 60) || 'Screen Display 2.0 is available', message, url, version: text(data.version, 20) };
}

module.exports = { NOTICE_URL, cleanNotice };
