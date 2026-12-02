const test = require('node:test');
const assert = require('node:assert');
const { parseEmailList } = require('../dist/nodes/StreamBim/resources/user.js');

test('parseEmailList splits, trims and dedupes case-insensitively', () => {
	assert.deepStrictEqual(parseEmailList('a@x.com, B@y.com;\n a@X.com  c@z.com'), ['a@x.com', 'B@y.com', 'c@z.com']);
	assert.deepStrictEqual(parseEmailList('  '), []);
});
