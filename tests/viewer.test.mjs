import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { saveSchema, readSavedSchemas, sameSelection } from '../src/schemas.mjs';
import { discover, project, newSelection, collectRows, formatPath, parsePath, prefixMatches, validateSelection, parseSelection, toggleFieldSelection } from '../src/core.mjs';

const source = await readFile(new URL('../src/app.mjs', import.meta.url), 'utf8');
const renderer = source.slice(source.indexOf('function arrayItemLabel('), source.indexOf('function setView('));
function element(tag, className, textContent) {
  return {
    tag, className, textContent, dataset: {}, style: {}, children: [], events: {},
    setAttribute(name, value) { this[name] = value; },
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children.push(...children); },
    addEventListener(name, callback) { this.events[name] = callback; },
    set open(value) { this.isOpen = value; this.events.toggle?.(); },
    get open() { return this.isOpen; },
  };
}
const context = vm.createContext({ URL, el: element, state: { query: '', selection: newSelection() }, validateSelection, renderSchemas() {}, notify(message) { throw new Error(message); }, formatPath, number: String, pathCopy: () => element('button'), button: (label, className, action) => {
  const control = element('button', className, label);
  control.events.click = action;
  return control;
} });
vm.runInContext(renderer, context);

function parentGroups(node) {
  if (node.className?.includes('node-parent')) node.open = true;
  return [...(node.className?.includes('node-parent') ? [node] : []), ...node.children.flatMap(parentGroups)];
}

test('expanded nested parents change color throughout supported nesting', () => {
  let document = 'value';
  for (let i = 0; i < 128; i++) document = { next: document };
  discover(document);
  const groups = parentGroups(context.renderNode(project(document, newSelection())));
  assert.equal(groups.length, 128);
  for (let i = 1; i < groups.length; i++) assert.notEqual(groups[i].dataset.groupColor, groups[i - 1].dataset.groupColor);
});

test('collection records vary color and retain their color after filtering', () => {
  const document = [{ name: 'first' }, { name: 'second' }, { name: 'third' }];
  const rows = collectRows(project(document, newSelection()), null);
  const colors = rows.map(row => context.renderNode(row.node, row.path).dataset.groupColor);
  assert.equal(new Set(colors).size, 3);
  const filtered = collectRows(project(document, { ...newSelection(), mode: 'selected', include: ['$[2]'] }), null);
  assert.equal(filtered.length, 1);
  assert.equal(context.renderNode(filtered[0].node, filtered[0].path).dataset.groupColor, colors[2]);
});

function descendants(node, tag) {
  if (typeof node === 'string') return [];
  return [...(node.tag === tag ? [node] : []), ...node.children.flatMap(child => descendants(child, tag))];
}

test('readable values and tables link HTTP URLs using the full destination', () => {
  const longUrl = `https://example.com/${'a'.repeat(5100)}`;
  const document = [{ url: longUrl, note: 'See (https://example.org/a), or http://example.net.', other: 'javascript:alert(1)' }];
  const selection = newSelection();
  const tree = project(document, selection);
  const [record] = collectRows(tree, null);
  for (const view of [context.renderNode(record.node), context.renderTable([record])]) {
    const links = descendants(view, 'a');
    assert.deepEqual(links.map(link => link.href), [longUrl, 'https://example.org/a', 'http://example.net/']);
    assert.ok(links[0].textContent.endsWith('…'));
    for (const link of links) {
      assert.equal(link.target, '_blank');
      assert.equal(link.rel, 'noopener noreferrer');
    }
  }
});

test('timestamp conversion uses the given offset and can restore the original in both views', () => {
  const value = '2024-02-29T18:34:56.123456+05:30';
  const invalid = '2023-02-29T18:34:56Z';
  const tree = project([{ time: value, invalid }], newSelection());
  const [record] = collectRows(tree, null);
  const tile = context.renderNode(record.node.children[0].node).children[1];
  const cells = descendants(context.renderTable([record]), 'td');
  const expected = new Date('2024-02-29T13:04:56.123Z').toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
    fractionalSecondDigits: 3, timeZoneName: 'short',
  });
  for (const container of [tile, cells[1]]) {
    const [content, control] = container.children;
    assert.equal(content.textContent, value);
    assert.equal(control.textContent, 'Convert');
    control.events.click({ currentTarget: control });
    assert.equal(content.textContent, expected);
    assert.equal(control.textContent, 'Show original');
    control.events.click({ currentTarget: control });
    assert.equal(content.textContent, value);
    assert.equal(control.textContent, 'Convert');
  }
  assert.equal(cells[2].children[0].textContent, invalid);
  assert.equal(cells[2].children.length, 1);
});

test('zone-free timestamps preserve their clock time', () => {
  const basic = '20240310T023000';
  const tile = context.renderNode(project(basic, newSelection())).children[1];
  const [content, control] = tile.children;
  control.events.click({ currentTarget: control });
  assert.equal(content.textContent, new Date('2024-03-10T02:30:00Z').toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: 'UTC',
  }));
});
function toggleArray(group) {
  const control = group.children[0].children.find(child => child.className === 'array-view-toggle');
  control.events.click({ preventDefault() {}, stopPropagation() {} });
  return control;
}

test('nested arrays switch independently and tables retain filtered source indexes and values', () => {
  context.state.selection = newSelection();
  const document = { records: [{ name: 'hidden' }, { name: '', enabled: false, score: 0, extra: null }, { other: '<script>' }] };
  const tree = project(document, { ...newSelection(), exclude: ['$.records[0]'] });
  const root = context.renderNode(tree);
  const array = root.children[1].children[0];
  const control = toggleArray(array);
  assert.equal(control.textContent, 'View as list');
  assert.equal(array.open, true);
  const table = descendants(array, 'table')[0];
  assert.deepEqual(descendants(table, 'th').map(cell => cell.textContent), ['#', 'name', 'enabled', 'score', 'extra', 'other']);
  const rows = descendants(table, 'tbody')[0].children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[0].textContent, '[1] Item #2');
  assert.deepEqual(rows[0].children.slice(1, 5).map(cell => cell.children[0].textContent), ['""', 'false', '0', 'null']);
  assert.equal(rows[0].children[5].textContent, '—');
  assert.equal(rows[1].children[5].children[0].textContent, '<script>');
  assert.equal(descendants(context.renderNode(tree), 'table').length, 1, 'mode survives rerender');
  assert.equal(descendants(context.renderNode(project([1], newSelection())), 'table').length, 0, 'other arrays stay in list mode');
  toggleArray(array);
  assert.equal(control.textContent, 'View as table');
  assert.equal(descendants(array, 'table').length, 0);
  assert.equal(array.children[1].children.length, 2);
});

test('array tables handle mixed items and additional row batches', () => {
  context.state.selection = newSelection();
  const mixed = context.renderNode(project([false, null, ['nested'], { Value: 0 }, {}], newSelection()));
  toggleArray(mixed);
  const table = descendants(mixed, 'table')[0];
  assert.deepEqual(descendants(table, 'th').map(cell => cell.textContent), ['#', 'Value', 'Value']);
  assert.equal(descendants(table, 'tbody')[0].children.length, 5);
  context.state.selection = newSelection();
  const large = context.renderNode(project(Array.from({ length: 81 }, (_, i) => i), newSelection()));
  toggleArray(large);
  const shell = large.children[1].children[0];
  assert.equal(descendants(shell, 'tbody')[0].children.length, 80);
  shell.children[1].events.click();
  assert.equal(descendants(shell, 'tbody')[0].children.length, 81);
});

test('arrays with fewer than two visible items hide the table toggle even with a saved table mode', () => {
  const selection = { ...newSelection(), tableArrays: ['$'] };
  context.state.selection = selection;
  const empty = context.renderNode(project([], selection));
  const single = context.renderNode(project([1], selection));
  const filtered = context.renderNode(project([1, 2], { ...selection, exclude: ['$[1]'] }));
  for (const array of [empty, single, filtered]) {
    assert.equal(array.children[0].children.some(child => child.className === 'array-view-toggle'), false);
    assert.equal(descendants(array, 'table').length, 0);
    assert.equal(array.children[1].children.length, 1);
  }
  assert.equal(empty.children[1].children[0].textContent, '[] Empty array');
  assert.equal(descendants(context.renderNode(project([1, 2], selection)), 'table').length, 1);
});

test('resizing changes one column and preserves widths when more rows and columns load', () => {
  const record = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`field${i}`, i]));
  const tree = project(Array.from({ length: 81 }, () => record), newSelection());
  const shell = context.renderTable(collectRows(tree, null));
  const [table] = descendants(shell, 'table');
  const headers = descendants(table, 'th');
  const columns = descendants(table, 'col');
  assert.ok(headers.slice(0, -1).every(header => header.children[0]?.className === 'column-resize'));
  assert.equal(headers.at(-1).children.length, 0);
  table.classList = { add() {} };
  for (const [index, column] of columns.entries()) {
    headers[index].getBoundingClientRect = () => ({ width: parseFloat(column.style.width) || 100 });
  }
  const [handle] = headers[1].children;
  handle.focus = () => handle.events.focus();
  handle.setPointerCapture = id => assert.equal(id, 1);
  handle.events.pointerdown({ button: 0, pointerId: 1, clientX: 150, preventDefault() {} });
  handle.events.pointermove({ pointerId: 2, clientX: 200 });
  assert.equal(table.style.width, undefined);
  handle.events.pointermove({ pointerId: 1, clientX: 210 });
  assert.equal(columns[1].style.width, '160px');
  assert.equal(columns[2].style.width, '100px');
  assert.equal(table.style.width, '5160px');
  handle.events.pointermove({ pointerId: 1, clientX: 0 });
  assert.equal(columns[1].style.width, '48px');
  handle.events.lostpointercapture();
  handle.events.pointermove({ pointerId: 1, clientX: 200 });
  assert.equal(columns[1].style.width, '48px');
  handle.events.keydown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(columns[1].style.width, '58px');
  assert.equal(handle['aria-valuenow'], '58');
  shell.children[2].events.click();
  assert.equal(descendants(table, 'tbody')[0].children.length, 81);
  assert.equal(columns[1].style.width, '58px');
  shell.children[1].events.click();
  const expandedHeaders = descendants(table, 'th');
  assert.equal(expandedHeaders.length, 52);
  assert.equal(headers.at(-1).children[0]?.className, 'column-resize');
  assert.equal(expandedHeaders.at(-1).children.length, 0);
  assert.equal(columns[1].style.width, '58px');
  assert.equal(table.style.width, '5218px');
});


test('table modes survive saving, sharing, field edits and loading another document', () => {
  context.state.selection = newSelection();
  const document = { records: [{ values: [1, 2], hidden: true }, { values: [3] }], other: [] };
  const tree = project(document, context.state.selection);
  const records = context.renderNode(tree).children[1].children[0];
  const firstItem = records.children[1].children[0];
  firstItem.open = true;
  const firstValues = firstItem.children[1].children[0];
  toggleArray(firstValues);
  assert.deepEqual(Array.from(context.state.selection.tableArrays), ['$.records[0].values']);
  const original = context.state.selection;
  const disk = { value: null, getItem() { return this.value; }, setItem(key, value) { this.value = value; } };
  saveSchema(disk, { name: 'Tables', selection: original });
  const shared = parseSelection(JSON.stringify(original));
  assert.deepEqual(shared, readSavedSchemas(disk)[0].selection);
  assert.equal(sameSelection(shared, newSelection()), false);
  const fields = discover(document).fields;
  const edited = toggleFieldSelection(fields, shared, fields.find(field => field.label === '$.records[*].hidden'), 'hide');
  assert.deepEqual(edited.tableArrays, ['$.records[0].values']);
  const later = { records: [{ values: ['new data', 'second item'] }, { values: ['list'] }] };
  context.state.selection = shared;
  const restored = context.renderNode(project(later, shared));
  parentGroups(restored);
  assert.equal(descendants(restored, 'table').length, 1);
  assert.equal(descendants(restored, 'tbody')[0].children[0].children[1].children[0].textContent, 'new data');
  context.state.selection = parseSelection(JSON.stringify(newSelection()));
  const legacy = context.renderNode(project(later, context.state.selection));
  parentGroups(legacy);
  assert.equal(descendants(legacy, 'table').length, 0, 'old presets clear table preferences');
});

test('Readable expands saved schema paths through nested groups and opens saved tables', () => {
  const document = { response: { turns: [{ claims: { output: { criteria: [1, 2] } }, notes: { final: 'done' } }] } };
  const selection = validateSelection({
    ...newSelection(), mode: 'selected',
    include: ['$.response.turns[*].claims.output.criteria', '$.response.turns[*].notes.final'],
    tableArrays: ['$.response.turns[0].claims.output.criteria'],
  });
  const controls = new Map(['viewer', 'filter-toolbar', 'collapse-button'].map(id => [id, element('div')]));
  Object.assign(context, { $: id => controls.get(id), activeSchema: () => ({ selection }), parsePath, prefixMatches });
  Object.assign(context.state, { tree: project(document, selection), selection, view: 'readable' });
  const viewer = controls.get('viewer');
  context.renderViewer();
  assert.equal(descendants(viewer, 'table').length, 1);
  assert.ok(descendants(viewer, 'div').some(node => node.textContent === 'done'));
  context.activeSchema = () => null;
  context.renderViewer();
  assert.equal(descendants(viewer, 'table').length, 0);
});
