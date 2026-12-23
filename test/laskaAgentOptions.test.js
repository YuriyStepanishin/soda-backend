import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleAgent } from '../src/utils/laskaAgentOptions.js';

test('agent options omit past reps without matching by surname', () => {
  for (const past of [' Савчук  Маргарита ', 'Гончаренко Назар', 'Рижак Максим']) {
    assert.equal(visibleAgent(past), false);
  }
  for (const live of ['Федак Наталія Василівна','Бунтовська Ольга Григорівна','Савчук Н. В.','Солодкий О.В.','Горецька Тетяна','Новий агент']) {
    assert.equal(visibleAgent(live), true);
  }
});
