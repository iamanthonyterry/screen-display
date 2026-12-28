// Writes next/tokens.js from the shared brand tokens in the Creatives Garden repo.
// Run after they change: node next/scripts/tokens.js [path/to/tokens.json]
const fs = require('fs');
const path = require('path');

const source = process.argv[2] || path.join(__dirname, '../../../../creatives-garden-swift/design/tokens.json');
const t = JSON.parse(fs.readFileSync(source, 'utf8'));
const theme = mode => ({
  ...Object.fromEntries(Object.entries(t.color).map(([k, v]) => [k, v[mode]])),
  border: `rgba(${t.translucent.border[mode].join(',')})`,
});
const out = {
  light: theme('light'),
  dark: theme('dark'),
  accents: Object.fromEntries(Object.entries(t.accent.options).map(([k, v]) => [k, v.emphasis])),
  radius: t.radius,
  spacing: t.spacing,
};
fs.writeFileSync(path.join(__dirname, '../tokens.js'),
  `// Generated from the Brand Kit's design/tokens.json by scripts/tokens.js. Do not edit.\nmodule.exports = ${JSON.stringify(out, null, 2)};\n`);
