import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const apiRequire = createRequire(
  new URL('../../../packages/api/package.json', import.meta.url),
);
const Handlebars = apiRequire('handlebars');

test('the actual API template consumer resolves the reviewed security patch', () => {
  assert.equal(Handlebars.VERSION, '4.7.10');
});

test('ordinary alert template strings retain escaping, iteration and raw JSON rendering', () => {
  const context = { title: '<reviewed>', values: [2, 3] };
  assert.equal(
    Handlebars.compile('{{title}}:{{#each values}}{{this}}{{/each}}')(context),
    '&lt;reviewed&gt;:23',
  );
  assert.equal(
    Handlebars.compile('{"title":"{{title}}"}', { noEscape: true })(context),
    '{"title":"<reviewed>"}',
  );
});

test('the compiler rejects an inert AST string literal with a non-string value', () => {
  const ast = Handlebars.parse('{{echo "reviewed"}}');
  ast.body[0].params[0].value = [];
  assert.throws(() => Handlebars.precompile(ast, { stringParams: true }));
});
