'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { parseSvd, readRegister, parseMemoryAddress, parseMemoryBytes, formatMemory } = require('../src/hpm-debug-data');

const sample = `<device>
  <name>HPM6750</name><size>32</size><access>read-write</access>
  <peripherals><peripheral><name>IO</name><baseAddress>0xF0010000</baseAddress>
  <registers>
  <register><name>FLAGS</name><addressOffset>0x4</addressOffset>
  <fields><field><name>VALUE</name><bitRange>[7:4]</bitRange><readAction>clear</readAction></field></fields>
  </register>
  <cluster><name>SET%s</name><addressOffset>0x10</addressOffset><dim>2</dim><dimIndex>A,B</dimIndex><dimIncrement>4</dimIncrement>
  <register><name>CFG</name><addressOffset>0</addressOffset><size>16</size><access>read-only</access></register>
  </cluster>
  <register derivedFrom="FLAGS"><name>BACKUP</name><addressOffset>0x24</addressOffset></register>
  </registers></peripheral>
  <peripheral derivedFrom="IO"><name>IO2</name><baseAddress>0xF0020000</baseAddress></peripheral>
  </peripherals>
</device>`;

test('SVD walks dimensions, inheritance, fields, and read side effects', async () => {
    const { name, groups } = parseSvd(sample);
    assert.equal(name, 'HPM6750');
    const { registers } = groups[1];
    assert.deepEqual(registers.map(reg => [reg.name, reg.address, reg.width]), [
        ['FLAGS', 0xf0020004, 4], ['SETA.CFG', 0xf0020010, 2], ['SETB.CFG', 0xf0020014, 2], ['BACKUP', 0xf0020024, 4],
    ]);
    const calls = [];
    const access = { read: async (...args) => { calls.push(args); return Buffer.from('a5000000', 'hex'); } };
    await assert.rejects(readRegister(access, registers[0]), /副作用/);
    assert.deepEqual(calls, []);
    const result = await readRegister(access, registers[0], true);
    assert.equal(result.fields[0].value, 10);
    assert.deepEqual(calls, [[0xf0020004, 4, { kind: 'register', width: 4 }]]);
    assert.throws(() => parseSvd('<!DOCTYPE d SYSTEM "file:///C:/secrets"><device/>'), /DOCTYPE/);
});

test('hex memory refuses overflow and malformed bytes and shows ASCII separately', () => {
    assert.equal(parseMemoryAddress('0x01040000'), 0x01040000);
    assert.throws(() => parseMemoryAddress('0x100000000'), /地址/);
    assert.throws(() => parseMemoryBytes('1 0'), /字节/);
    assert.deepEqual(parseMemoryBytes('41 00 62'), Buffer.from([65, 0, 98]));
    assert.equal(formatMemory(0x1040000, Buffer.from('410062', 'hex'))[0].ascii, 'A.b');
});
