# The wire — the board side of the parity link

**Status:** specified, not implemented. The browser side is `docs/play/link.js` and is tested
(`node test-link.js`, 25 assertions). The sketch that answers it needs the Arduino toolchain to
build and a board to run, and the machine that wrote this specification had neither — so it is
written down here rather than half-written in a `.ino` nobody could compile.

## Frame format

Every message in both directions:

```
0xA5 | len_hi | len_lo | payload[len] | crc_hi | crc_lo
```

- `0xA5` — the start byte. A reader that loses sync scans for it.
- `len` — big-endian, at most **1024** bytes.
- `crc` — **CRC-16/CCITT-FALSE** over the payload only: poly `0x1021`, init `0xFFFF`, no
  reflection, no final XOR. The check value for `"123456789"` is `0x29B1`, and that vector is
  asserted in the test suite so both sides agree on the parameters rather than on the name.
- A frame that fails its CRC is **discarded**, and the reader resynchronises on the next `0xA5`.
  It is not an error the link aborts on: a wire that garbles one byte must not take the session
  down.

## Opcodes

| Byte | Direction | Meaning | Reply |
|---|---|---|---|
| `0x01` | page → board | PROGRAM: the bytes after the opcode are a program to run | `0x02` RESULT |
| `0x02` | board → page | RESULT: `regs[16]`, `flags`, `count`, `out[count]` | — |
| `0x09` | either | PING | `0x0A` PONG, then a one-byte protocol version |
| `0x7F` | board → page | REFUSED: the opcode was not understood | — |

### RESULT layout (at least 19 bytes)

| Offset | Bytes | Meaning |
|---|---|---|
| 0 | 1 | `0x02` |
| 1–16 | 16 | `R0…R15` |
| 17 | 1 | flags: bit 0 `Z`, bit 1 `C`, bit 2 `N`, bit 3 `V` |
| 18 | 1 | `count` — how many bytes of output follow |
| 19… | `count` | the program's output bytes, in order |

A RESULT shorter than 19 bytes is **malformed** and the page must report it as such, not pad it.
`link.js` does exactly that, and a test pins it.

## What the sketch must do

1. Read bytes until a frame with a valid CRC arrives; ignore everything else.
2. On `0x01`: load the payload as the program, run it to `HLT` or a step cap of 20000, and reply
   with one RESULT frame.
3. On `0x09`: reply PONG and the protocol version.
4. On anything else: reply `0x7F`.
5. Never run a program that is still arriving. The length prefix is the only defence against
   executing half a program, and it is the reason this protocol has one.

## Timing

- The page waits **3 s** by default for a reply (`Link.open({timeoutMs})`), and the test suite
  proves the timeout fires against a board that never answers.
- The sketch must reply within **1 s** for any program in `corpus.json`, or the timeout will be
  the thing that fails first and the parity run will report a link error rather than a mismatch.
  A parity failure must never look like a timeout.

## Done when

- The sketch builds in CI with the Arduino toolchain and runs the ten corpus programs on the
  board.
- `node test-link.js` still passes with the fake device, and a new manual run with a real board
  reports zero mismatches against `corpus.json`.
- The bench page says which transport it used and which board answered, so a parity pass is
  attributable to a board and not to the page talking to itself.
