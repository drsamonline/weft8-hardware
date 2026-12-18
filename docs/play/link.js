/* link.js — the browser end of the wire to a real Weft-8 board.
 *
 * SPDX-FileCopyrightText: 2026 Dr Sohil Momin
 * SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
 *
 * P2-08: the parity bench runs the Loom's machine in JavaScript. This is how it can run the
 * *same program* on real silicon and compare — a WebUSB or WebSerial transport, and a frame
 * format that survives a wire that drops bytes.
 *
 * The board side is the other half and is not here: it is the Arduino/ESP32 sketch, it needs
 * the Arduino toolchain to build, and it needs the board to test. What IS here is everything
 * that can be proved without either — the framing, the CRC, the resynchronisation after a bad
 * frame, the timeout, and a fake device that runs the real VM, so `run()` is exercised
 * end-to-end against the same corpus the browser bench uses.
 *
 * WHY A FRAME AND NOT A STREAM OF BYTES. A serial line drops and merges bytes. A program is
 * 256 bytes at most and a result is 24, and a half-read program that gets executed is a
 * mystery on a bench rather than a bug in the protocol. So every message is length-prefixed
 * and CRC-checked, and a frame that fails its CRC is discarded and the reader resynchronises
 * on the next start byte.
 *
 *   var link = Link.open({ transport: Link.webSerial() });   // or Link.webUsb()
 *   link.run(program).then(function (result) { … });          // { regs, flags, out }
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Link = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var START = 0xA5;
  var MAX_PAYLOAD = 1024;

  /* --------------------------------------------------------------- framing */

  /** CRC-16/CCITT-FALSE: the one every serial protocol in the world already uses. */
  function crc16(bytes) {
    var crc = 0xFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc ^= bytes[i] << 8;
      for (var bit = 0; bit < 8; bit++) {
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
      }
    }
    return crc & 0xFFFF;
  }

  /** One message: START, length (big-endian), payload, CRC over the payload. */
  function frame(payload) {
    var body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    if (body.length > MAX_PAYLOAD) throw new Error("a frame carries at most " + MAX_PAYLOAD + " bytes");
    var out = new Uint8Array(body.length + 5);
    out[0] = START;
    out[1] = (body.length >> 8) & 0xFF;
    out[2] = body.length & 0xFF;
    out.set(body, 3);
    var crc = crc16(body);
    out[3 + body.length] = (crc >> 8) & 0xFF;
    out[4 + body.length] = crc & 0xFF;
    return out;
  }

  /**
   * Every complete frame in a buffer, plus what is left over.
   *
   * A bad CRC is reported and skipped rather than thrown: a wire that garbles one byte must
   * not take the reader down with it, and the next start byte is a resynchronisation point.
   */
  function parse(buffer) {
    var buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    var messages = [], errors = [], i = 0;
    while (i < buf.length) {
      if (buf[i] !== START) { i++; continue; }
      if (i + 3 > buf.length) break;
      var length = (buf[i + 1] << 8) | buf[i + 2];
      if (length > MAX_PAYLOAD) { errors.push({ at: i, why: "length " + length + " is over the cap" }); i++; continue; }
      var end = i + 3 + length + 2;
      if (end > buf.length) break;                       // still arriving
      var payload = buf.slice(i + 3, i + 3 + length);
      var got = (buf[i + 3 + length] << 8) | buf[i + 4 + length];
      if (crc16(payload) !== got) {
        errors.push({ at: i, why: "crc mismatch" });
        i++;                                             // resynchronise on the next START
        continue;
      }
      messages.push(payload);
      i = end;
    }
    return { messages: messages, rest: buf.slice(i), errors: errors };
  }

  /* ------------------------------------------------------------ transports */

  /** WebUSB, when the page is in a secure context and the browser has it. */
  function webUsb(opts) {
    opts = opts || {};
    return {
      name: "webusb",
      available: function () {
        return typeof navigator !== "undefined" && !!(navigator.usb && navigator.usb.requestDevice);
      },
      open: function () {
        if (!this.available()) return Promise.reject(new Error("this browser has no WebUSB (needs a secure context)"));
        return navigator.usb.requestDevice({ filters: opts.filters || [] }).then(function (device) {
          return device.open().then(function () {
            return device.selectConfiguration(1).then(function () {
              var iface = device.configuration.interfaces[0];
              return device.claimInterface(iface.interfaceNumber).then(function () {
                var ep = iface.alternate.endpoints.filter(function (e) { return e.direction === "out"; })[0];
                var inp = iface.alternate.endpoints.filter(function (e) { return e.direction === "in"; })[0];
                return {
                  write: function (bytes) { return device.transferOut(ep.endpointNumber, bytes); },
                  read: function () { return device.transferIn(inp.endpointNumber, 64).then(function (r) { return new Uint8Array(r.data.buffer); }); },
                  close: function () { return device.close(); }
                };
              });
            });
          });
        });
      }
    };
  }

  /** WebSerial: the simpler option, and the one a USB-serial bridge board actually needs. */
  function webSerial(opts) {
    opts = opts || {};
    return {
      name: "webserial",
      available: function () {
        return typeof navigator !== "undefined" && !!(navigator.serial && navigator.serial.requestPort);
      },
      open: function () {
        if (!this.available()) return Promise.reject(new Error("this browser has no WebSerial (needs a secure context)"));
        return navigator.serial.requestPort({ filters: opts.filters || [] }).then(function (port) {
          return port.open({ baudRate: opts.baudRate || 115200 }).then(function () {
            var writer = port.writable.getWriter();
            return {
              write: function (bytes) { return writer.write(bytes); },
              read: function () {
                var reader = port.readable.getReader();
                return reader.read().then(function (r) { reader.releaseLock(); return r.value || new Uint8Array(0); });
              },
              close: function () { writer.releaseLock(); return port.close(); }
            };
          });
        });
      }
    };
  }

  /* --------------------------------------------------------------- the link */

  /**
   * A link over a transport.
   *
   * `transport` is `{ write(bytes) -> Promise, read() -> Promise<Uint8Array>, close() }` —
   * exactly what `webUsb()` and `webSerial()` return once open, and exactly what the fake
   * device below returns, which is why the protocol can be tested with no hardware.
   */
  function open(opts) {
    var transport = opts.transport;
    var timeoutMs = opts.timeoutMs || 3000;
    var pending = new Uint8Array(0);

    function receive(want) {
      var deadline = Date.now() + timeoutMs;
      function step() {
        var parsed = parse(pending);
        pending = parsed.rest;
        if (parsed.messages.length) return Promise.resolve(parsed.messages[0]);
        if (Date.now() > deadline) return Promise.reject(new Error("timed out after " + timeoutMs + " ms waiting for the board"));
        /* The read is raced against a timer, not just checked before it: a board that never
         * answers returns a promise that never settles, and checking the clock before an
         * await that never returns is a timeout that never fires. */
        var timer = new Promise(function (_resolve, reject) {
          setTimeout(function () { reject(new Error("timed out after " + timeoutMs + " ms waiting for the board")); }, timeoutMs);
        });
        return Promise.race([transport.read(), timer]).then(function (chunk) {
          var merged = new Uint8Array(pending.length + chunk.length);
          merged.set(pending, 0);
          merged.set(chunk, pending.length);
          pending = merged;
          return step();
        });
      }
      return step();
    }

    return {
      transport: transport,
      /** Send one message and wait for one reply. */
      exchange: function (payload) {
        return Promise.resolve(transport.write(frame(payload))).then(function () { return receive(); });
      },
      /** Assemble-and-run on the board: PROGRAM (0x01) out, RESULT (0x02) back. */
      run: function (bytes) {
        var program = new Uint8Array(bytes.length + 1);
        program[0] = 0x01;
        program.set(bytes, 1);
        return this.exchange(program).then(function (reply) {
          if (reply[0] !== 0x02) throw new Error("the board answered with opcode 0x" + reply[0].toString(16) + ", expected 0x02");
          if (reply.length < 19) throw new Error("malformed RESULT: " + reply.length + " bytes, and a RESULT is at least 19");
          var regs = Array.prototype.slice.call(reply.slice(1, 17));
          var flags = { Z: !!(reply[17] & 1), C: !!(reply[17] & 2), N: !!(reply[17] & 4), V: !!(reply[17] & 8) };
          var count = reply[18];
          var out = Array.prototype.slice.call(reply.slice(19, 19 + count));
          return { regs: regs, flags: flags, out: out };
        });
      },
      close: function () { return transport.close ? transport.close() : Promise.resolve(); }
    };
  }

  /**
   * A stand-in for the board, running the real VM. This is what makes the protocol testable
   * with no hardware: it answers in exactly the frames the sketch is specified to send.
   */
  function fakeDevice(Weft8, opts) {
    opts = opts || {};
    var inbox = [], outbox = new Uint8Array(0);
    return {
      name: "fake",
      written: [],
      write: function (bytes) {
        this.written.push(Array.prototype.slice.call(bytes));
        var parsed = parse(bytes);
        parsed.messages.forEach(function (message) {
          if (message[0] !== 0x01) {
            outbox = concat(outbox, frame(new Uint8Array([0x7F])));   // unknown opcode
            return;
          }
          var rom = message.slice(1);
          /* A closure, not `this`: the VM calls `out` as a plain function, so `this` is not the
           * peripherals object and `this.output` was undefined — the first run of these tests
           * died on it. */
          var printed = [];
          var vm = new Weft8.VM({ rom: rom, peripherals: { output: printed, "in": function () { return 0; }, out: function (_p, v) { printed.push(v); } } });
          if (opts.garble) { outbox = concat(outbox, frame(new Uint8Array([0x02, 0xFF]))); return; }
          vm.run(20000);
          var reply = new Uint8Array(19 + printed.length);
          reply[0] = 0x02;
          reply.set(vm.r, 1);
          reply[17] = (vm.flags.Z ? 1 : 0) | (vm.flags.C ? 2 : 0) | (vm.flags.N ? 4 : 0) | (vm.flags.V ? 8 : 0);
          reply[18] = printed.length;
          reply.set(printed, 19);
          outbox = concat(outbox, frame(reply));
        });
        return Promise.resolve(bytes.length);
      },
      read: function () {
        if (opts.silent) return new Promise(function () { /* never resolves: the timeout's job */ });
        var chunk = outbox;
        outbox = new Uint8Array(0);
        return Promise.resolve(chunk);
      },
      close: function () { return Promise.resolve(); }
    };
  }

  function concat(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  return {
    START: START,
    crc16: crc16,
    frame: frame,
    parse: parse,
    open: open,
    webUsb: webUsb,
    webSerial: webSerial,
    fakeDevice: fakeDevice,
    /** Which transport this environment can offer, if any. */
    available: function () {
      var usb = webUsb().available(), serial = webSerial().available();
      return { webusb: usb, webserial: serial, any: usb || serial };
    }
  };
});
