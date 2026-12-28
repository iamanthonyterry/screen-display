const test = require('node:test');
const assert = require('node:assert');
const { fitRect } = require('../fit');
const { remotePage } = require('../store');

test('video is placed like CSS object-fit', () => {
  // a 4:3 picture in a 16:9 box
  assert.deepStrictEqual(fitRect(400, 300, 1600, 900, 'contain'), { x: 200, y: 0, w: 1200, h: 900 });
  assert.deepStrictEqual(fitRect(400, 300, 1600, 900, 'cover'), { x: 0, y: -150, w: 1600, h: 1200 });
  assert.deepStrictEqual(fitRect(400, 300, 1600, 900, 'crop', 'top'), { x: 0, y: 0, w: 1600, h: 1200 });
  assert.deepStrictEqual(fitRect(400, 300, 1600, 900, 'crop', 'bottom'), { x: 0, y: -300, w: 1600, h: 1200 });
  assert.deepStrictEqual(fitRect(400, 300, 1600, 900, 'fill'), { x: 0, y: 0, w: 1600, h: 900 });
});

test('the phone page carries the organization name, safely', () => {
  const html = '<h1><svg class="brand-mark"><path/></svg>Lifepoint Canvas</h1>';
  assert.strictEqual(remotePage(html, 'Grace & <b> $1'), '<h1>Grace &#38; &#60;b&#62; $1</h1>');
});
