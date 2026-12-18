/* test-link.js — the browser end of the wire, proved with no hardware.
 *
 * SPDX-FileCopyrightText: 2026 Dr Sohil Momin
 * SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
 *
 * The board half of P2-08 needs the Arduino toolchain and the board itself, neither of which
 * exists here. What can be proved is everything between the page and the wire: the framing,
 * the CRC, resynchronisation after a garbled frame, the timeout, and — through a fake device
 * running the real VM — that a program sent over the wire comes back with the same registers,
 * flags and output as the same program run in the page.
 *
 *   node test-link.js
 */
"use strict";

const W = require("./docs/play/weft8.js");
const L = require("./docs/play/link.js");

let pass = 0;
const failures = [];
const ok = (c, n) => { if (c) { pass++; return; } failures.push(n); console.log("  FAIL  " + n); };
const eq = (a, b, n) => ok(JSON.stringify(a) === JSON.stringify(b), n + " (got " + JSON.stringify(a) + ")");

(async function run() {
  /* ------------------------------------------------------------- the CRC */

  eq(L.crc16(new Uint8Array([0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39])), 0x29B1,
    "crc16 matches the CCITT-FALSE check value for '123456789'");
  eq(L.crc16(new Uint8Array(0)), 0xFFFF, "an empty payload has the initial CRC");

  /* ------------------------------------------------------------ framing */

  const body = new Uint8Array([1, 2, 3]);
  const f = L.frame(body);
  eq(f.length, body.length + 5, "a frame is payload + 5 bytes");
  eq(f[0], 0xA5, "a frame starts with the start byte");
  eq([f[1], f[2]], [0, 3], "the length is big-endian");

  const back = L.parse(f);
  eq(back.messages.length, 1, "a frame round-trips");
  eq(Array.from(back.messages[0]), [1, 2, 3], "and the payload is identical");
  eq(back.rest.length, 0, "with nothing left over");
  eq(back.errors, [], "and no errors");

  /* ------------------------------------------------- a stream, not a message */

  const two = new Uint8Array(f.length * 2);
  two.set(f, 0);
  two.set(L.frame(new Uint8Array([9])), f.length);
  eq(L.parse(two).messages.length, 2, "two frames in one buffer are both read");

  const partial = L.parse(f.slice(0, f.length - 2));
  eq(partial.messages.length, 0, "a frame that is still arriving is not a message");
  eq(partial.rest.length, f.length - 2, "…and every byte is kept for later");

  const split = L.parse(new Uint8Array([0x00, 0x11].concat(Array.from(f))));
  eq(split.messages.length, 1, "leading noise before a frame is skipped");
  eq(split.errors, [], "…and is not reported as an error");

  /* ------------------------------------------------------- a garbled wire */

  const bad = f.slice();
  bad[4] ^= 0xFF;                                     // one byte of payload flipped
  const garbled = L.parse(bad);
  eq(garbled.messages.length, 0, "a frame with a bad CRC is not delivered");
  eq(garbled.errors.length, 1, "…it is reported");
  ok(/crc/.test(garbled.errors[0].why), "…as a CRC mismatch");

  const badThenGood = new Uint8Array(bad.length + f.length);
  badThenGood.set(bad, 0);
  badThenGood.set(f, bad.length);
  eq(L.parse(badThenGood).messages.length, 1, "the reader resynchronises on the next good frame");

  /* ------------------------------------------------------- the environment */

  eq(L.available(), { webusb: false, webserial: false, any: false },
    "node has neither WebUSB nor WebSerial, and the link says so rather than pretending");

  /* --------------------------------------- end to end over the fake device */

  const corpus = require("./docs/play/corpus.js");
  const entries = corpus.programs.map(function (p) { return p.id; });
  ok(entries.length >= 5, "the corpus has programs to send (" + entries.length + ")");

  let checked = 0, mismatches = 0;
  for (const name of entries.slice(0, 12)) {
    const entry = corpus.programs.filter(function (p) { return p.id === name; })[0];
    const asm = W.assemble(entry.source);
    if (asm.errors.length) continue;

    /* what the page computes */
    const out = [];
    const host = { output: out, "in": function () { return 0; }, out: function (p, v) { out.push(v); } };
    const local = new W.VM({ rom: asm.bytes, peripherals: host });
    local.run(20000);

    /* what comes back over the wire */
    const link = L.open({ transport: L.fakeDevice(W), timeoutMs: 500 });
    const got = await link.run(asm.bytes);
    checked++;
    if (JSON.stringify(got.regs) !== JSON.stringify(Array.from(local.r)) ||
        JSON.stringify(got.flags) !== JSON.stringify(local.flags) ||
        JSON.stringify(got.out) !== JSON.stringify(out)) {
      mismatches++;
      console.log("  mismatch on " + name + ": " + JSON.stringify(got));
    }
  }
  eq(mismatches, 0, "every program sent over the wire returns what the page computed (" + checked + " programs)");

  /* ------------------------------------------------------------- refusals */

  const silent = L.open({ transport: L.fakeDevice(W, { silent: true }), timeoutMs: 120 });
  const t0 = Date.now();
  let timedOut = false;
  try { await silent.run(new Uint8Array([0])); } catch (e) { timedOut = /timed out/.test(e.message); }
  ok(timedOut, "a board that never answers times out instead of hanging");
  ok(Date.now() - t0 < 2000, "…promptly (" + (Date.now() - t0) + " ms)");

  const wrong = L.open({ transport: L.fakeDevice(W, { garble: true }), timeoutMs: 200 });
  let malformed = false;
  try { await wrong.run(new Uint8Array([0])); } catch (e) { malformed = /malformed RESULT/.test(e.message); }
  ok(malformed, "a truncated RESULT is an error, not a result with missing bytes");

  const unknown = L.open({ transport: L.fakeDevice(W), timeoutMs: 200 });
  const reply = await unknown.exchange(new Uint8Array([0x09]));
  eq(reply[0], 0x7F, "an unknown opcode is refused by the board, not ignored");

  /* -------------------------------------------------------------- summary */

  console.log("\n  " + pass + " passed, " + failures.length + " failed");
  if (failures.length) { failures.forEach(f => console.log("   - " + f)); process.exit(1); }
})();
