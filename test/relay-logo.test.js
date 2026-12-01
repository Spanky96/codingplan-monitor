'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function create() {
  const classes = new Map();
  const context = {
    API_PREFIX: '',
    esc: value => String(value || ''),
    document: { documentElement: { classList: { contains: () => false } } },
    window: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/app/platform-helpers.js'), 'utf8'), context);
  return context;
}

test('OpenAI gets its own bundled icon and platform-colored label', () => {
  const ui = create();
  const tag = ui.platformTag('openai');
  assert.match(tag, /class="[^"]*platform-openai[^"]*"/);
  assert.match(tag, /<img[^>]+openai\.svg/);
  assert.match(tag, /OpenAI/);
  assert.doesNotMatch(tag, /platform-glm|zhipu/);
  const icon = fs.readFileSync(path.join(__dirname, '../docs/assets/openai.svg'), 'utf8');
  assert.match(icon, /<svg[^>]*viewBox="0 0 24 24"/);
  assert.doesNotMatch(icon, /<script|onload=/i);
});
