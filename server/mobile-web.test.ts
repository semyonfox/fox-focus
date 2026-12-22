import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(path, 'utf8');

test('phone layout keeps taps, type, and safe areas usable', () => {
  const html = read('index.html');
  const main = read('src/main.tsx');
  const mobile = read('src/mobile-web.css');
  const boards = read('src/task-boards.css');
  const boardView = read('src/task-boards-view.tsx');
  const calendar = read('src/calendar.css');
  const threads = read('src/threads.css');
  const connections = read('src/connections.css');

  assert.match(html, /viewport-fit=cover/);
  assert.doesNotMatch(html, /maximum-scale|user-scalable\s*=\s*no/);
  assert.match(main, /import "\.\/mobile-web\.css"/);
  for (const edge of ['safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left']) {
    assert.match(mobile, new RegExp(edge));
  }
  assert.match(mobile, /@media \(max-width: 768px\)/);
  assert.match(mobile, /font-size: 16px/);
  assert.match(mobile, /min-height: 44px/);
  assert.match(mobile, /overflow-x: clip/);
  assert.match(mobile, /:focus-visible/);
  assert.match(mobile, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(mobile, /scroll-behavior: auto/);
  assert.ok(statSync('src/mobile-web.css').size <= 20_000);

  assert.match(boards, /scroll-snap-type: x mandatory/);
  assert.match(boards, /scroll-behavior: smooth/);
  assert.match(boards, /min-height: 44px/);
  assert.match(boards, /prefers-reduced-motion/);
  assert.match(boardView, /boards-empty/);
  assert.match(boardView, /aria-busy/);
  assert.match(boardView, /Nothing in this column/);

  const phoneCalendar = calendar.slice(calendar.indexOf('@media (max-width: 620px)'));
  assert.equal(phoneCalendar.includes('font-size: 9px'), false);
  assert.equal(phoneCalendar.includes('font-size: 10px'), false);
  assert.match(calendar, /min-height: 44px/);
  assert.match(calendar, /prefers-reduced-motion/);

  assert.match(threads, /font-size: 16px/);
  assert.match(threads, /scroll-snap-type: x mandatory/);
  assert.match(threads, /:focus-visible/);
  assert.match(connections, /min-height: 44px/);
  assert.match(connections, /font-size: 16px/);
});

test('every literal class name in the web app has a CSS rule', () => {
  const files = readdirSync('src').map(name => `src/${name}`);
  const css = files.filter(path => path.endsWith('.css')).map(read).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const defined = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map(match => match[1]));
  const missing = files.filter(path => path.endsWith('.tsx')).flatMap(path =>
    [...read(path).matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)].flatMap(([, plain, template]) =>
      (plain ?? template ?? '').replace(/\$\{[^}]*\}/g, '$').split(/\s+/)
        .filter(name => name && !name.includes('$') && !defined.has(name))
        .map(name => `${path}: ${name}`)));
  assert.deepEqual(missing, [], 'add a rule in src/*.css, use the class that replaced it, or delete the name');
});
