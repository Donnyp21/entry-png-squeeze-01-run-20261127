# png-squeeze — smallest lossless PNG for 1280×720 screenshots

Entry for make.fun's **"Squeeze screenshots into the smallest PNG, 27 November 2026"**
bounty (`png-squeeze-01-run-20261127`, $100). One program, `main.ts`, reads 8
screenshots from `/input/<id>/image.png` and writes each one back losslessly
as `/output/<id>/image.png`, in as few bytes as it can. Node 22, no
dependencies, no network, deterministic.

## How it works

1. **Decode** the stored RGBA PNG (own decoder: chunks, CRC, inflate,
   unfilter).
2. **Analyse** the image: opaque? grey? at most 256 colours? a single fully
   transparent value that no opaque pixel uses?
3. **Screen the lossless forms** the image can take, weighing each with zlib:
   palette (by count and by luminance, transparent entries first) when it has
   at most 256 colours; grey / grey+alpha / RGB / RGBA otherwise; a tRNS key
   instead of an alpha channel when the image is opaque-or-one-transparent-
   value. For each form, screen the filter choices: fixed (None, Sub, Up,
   Paeth), per-row minimum-sum, fewest-distinct-pairs, and brute force (each
   row's five filters weighed by zlib against the previous 32 KiB).
4. **Write the winner with our own optimal-parsing DEFLATE** (in the manner
   of zopfli, written here from scratch):
   - hash-chain LZ77 over the whole stream (matches may reach back across
     block boundaries; a good match shortens the remaining chain instead of
     stopping the search);
   - a dynamic-programming parse whose literal/length/distance costs come
     from iterated Huffman tables — the first pass from fixed-Huffman costs,
     later passes from the token frequencies by entropy, so a symbol the
     previous parse never used still costs real bits;
   - fixed-size blocks whose token streams are then split wherever the two
     halves' own Huffman tables beat the whole block's, recursively;
   - each part written with dynamic or fixed Huffman tables, whichever
     measures smaller. Huffman lengths are length-limited to 15 bits by a
     merge/split fix that keeps the code complete (Kraft sum exactly 1),
     which the decoder requires.
5. **Emit a strict PNG**: IHDR, PLTE, tRNS, one IDAT, IEND only; bit depth 8,
   not interlaced. A per-instance fallback (the screened zlib stream, then
   the input copy) means one bad instance can never sink the set.

Everything is a fixed work budget — no clock, no randomness, no environment
reads — so two executions write the same bytes.

## Local results (practice set, kit's `grade-local`)

| instance | theme | scale bytes | ours | points |
|----------|-------|------------:|-----:|-------:|
| i001 | flat  | 13,547 | 12,338 | 726.1 |
| i002 | rich  | 55,063 | 49,488 | 734.2 |
| i003 | alpha | 107,892 | 98,315 | 725.8 |
| i004 | grey  | 110,521 | 99,200 | 735.0 |
| i005 | flat  | 18,669 | 16,555 | 742.1 |
| i006 | rich  | 185,295 | 167,281 | 731.5 |
| i007 | alpha | 64,285 | 60,407 | 706.9 |
| i008 | grey  | 26,807 | 24,014 | 736.1 |

**Score 729,715 / 1,000,000** (house baseline fixed-paeth: 420,399; scale
level: 666,667; reference ~760,000–790,000). All 8 instances exact, all
answered, determinism regrade reproduced byte for byte. Runtime ~37 s for
the set of 8 (wall budget 60 s). Entry size 39,084 bytes (one file).

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Grade it the way the server does (from the unpacked kit):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## Licence

MIT.
