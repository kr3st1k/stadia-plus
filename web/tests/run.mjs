// Node tests: protocol vectors + the flasher against a fake transport,
// mirroring desktop/tests/unit/flasher.rs. Run: node tests/run.mjs
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  OP,
  CAP,
  KEY,
  frame,
  requestFrame,
  parseResponse,
  responseMatches,
  parseInfo,
  parseRecord,
  recordWrite,
  recordValid,
  exportRecord,
  importRecord,
  DEFAULT_RECORD,
  statusName,
  validateImage,
  IMAGE_SIZE,
  HOST_LOG_CLEAR,
  parseHostLogPage,
  formatHostLog,
  formatHostLogEntry,
  MIN_FLASH_BATTERY_PERCENT,
  flashBatteryCheck,
  flashloaderEntryAllowed,
  MACRO_SLOT_BYTES,
  macroSlotValid,
  encodeMacroSlot,
  decodeMacroSlot,
  macroWritePayloads,
} from "../protocol.js";
import {
  Flashloader,
  loadFlashloader,
  sdpUnlocked,
  sdpUnlockState,
  WebHidTransport,
  outputReportSizes,
  pickHidDevice,
} from "../flasher.js";

// flash battery gate: known-low blocks, unknown (SDP/stock) only warns
{
  assert.equal(MIN_FLASH_BATTERY_PERCENT, 10);
  assert.equal(flashBatteryCheck(100), "ok");
  assert.equal(flashBatteryCheck(10), "ok");
  assert.equal(flashBatteryCheck(9), "low");
  assert.equal(flashBatteryCheck(0), "low");
  assert.equal(flashBatteryCheck(null), "unknown");
  assert.equal(flashBatteryCheck(undefined), "unknown");
}
// frame/parse round-trip + checksum
{
  const f = frame(OP.INFO);
  assert.equal(f[0], 0x5a);
  assert.equal(f[1], OP.INFO);
  assert.equal(f[2], 0);
  const r = parseResponse(f);
  assert.equal(r.op, OP.INFO);
  assert.equal(r.status, 0);
  const bad = new Uint8Array(f);
  bad[10] ^= 1;
  assert.throws(() => parseResponse(bad), /checksum/);
}
// tagged extended requests
{
  const { request, tag } = requestFrame(OP.BUILD);
  assert.ok(tag !== 0);
  assert.equal(request[62], tag);
  const r = parseResponse(request);
  assert.ok(responseMatches(r, OP.BUILD, tag));
  const legacy = frame(OP.BUILD);
  assert.equal(requestFrame(OP.INFO).tag, 0);
  assert.equal(legacy[62], 0);
}
// error frame
{
  const f = frame(0xff, new Uint8Array([6, OP.BUILD]));
  const r = parseResponse(f);
  assert.equal(r.op, OP.BUILD);
  assert.equal(r.status, 6);
}
// INFO
{
  const info = parseInfo(new Uint8Array([1, 2, 3, 4, 5, 3]));
  assert.deepEqual(info, {
    proto: 1,
    fw: [2, 3],
    profile: 4,
    profileCount: 5,
    nvmLoaded: true,
    usbXbox: true,
  });
}
// record write/parse + export/import
{
  assert.equal(DEFAULT_RECORD.length, 50);
  assert.equal(OP.GET_MACRO, 0x2f);
  assert.equal(OP.SET_MACRO, 0x30);
  assert.equal(CAP.MACROS, 1 << 11);
  assert.equal(CAP.AUDIO_RUMBLE, 1 << 12);
  const payload = recordWrite(2, 0, DEFAULT_RECORD);
  assert.deepEqual([...payload.slice(0, 3)], [2, 0, 50]);
  const reply = new Uint8Array([2, 50, ...DEFAULT_RECORD]);
  assert.deepEqual(parseRecord(reply).record, DEFAULT_RECORD);
  const text = exportRecord(DEFAULT_RECORD);
  assert.ok(text.startsWith("STADIA1-"));
  assert.deepEqual(importRecord(text), DEFAULT_RECORD);
  assert.equal(importRecord(text.slice(0, -2) + "00"), null);
}
// host packet log page parse/format
{
  assert.equal(OP.HOST_LOG, 0x2c);
  assert.equal(CAP.HOST_LOG, 1 << 8);
  assert.equal(HOST_LOG_CLEAR, 0xff);
  const entry = (
    seq,
    repeats,
    transport,
    profile,
    result,
    bytes,
    len = bytes.length,
  ) => {
    const e = new Uint8Array(20);
    e.set([
      seq & 0xff,
      seq >> 8,
      repeats & 0xff,
      repeats >> 8,
      transport,
      profile,
      result,
      len,
    ]);
    e.set(bytes.slice(0, 12), 8);
    return e;
  };
  // two entries: Switch rumble over USB, then a rejected BT packet whose
  // original length exceeds the 12 captured bytes
  const payload = new Uint8Array([
    1,
    3,
    0,
    2,
    0x2c,
    0x01,
    5,
    0,
    ...entry(0x1234, 7, 0, 0, 2, [0x01, 0x00, 0xff]),
    ...entry(
      0x1235,
      0,
      2,
      4,
      0,
      [0xa2, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb],
      48,
    ),
  ]);
  const page = parseHostLogPage(payload);
  assert.equal(page.total, 3);
  assert.equal(page.start, 0);
  assert.equal(page.count, 2);
  assert.equal(page.out, 0x012c);
  assert.equal(page.bad, 5);
  assert.deepEqual(page.entries[0], {
    seq: 0x1234,
    repeats: 7,
    transport: 0,
    profile: 0,
    result: 2,
    len: 3,
    bytes: new Uint8Array([0x01, 0x00, 0xff]),
  });
  assert.equal(page.entries[1].len, 48);
  assert.equal(page.entries[1].bytes.length, 12);
  assert.equal(
    formatHostLogEntry(page.entries[0]),
    "#4660 repeats=7 usb-out switch accepted+rumble len=3 01 00 FF",
  );
  assert.equal(
    formatHostLog({
      total: page.total,
      out: page.out,
      bad: page.bad,
      entries: page.entries,
    }),
    "host log: total=3 out=300 bad=5\n" +
      "#4660 repeats=7 usb-out switch accepted+rumble len=3 01 00 FF\n" +
      "#4661 repeats=0 bluetooth dualsense rejected len=48 A2 11 22 33 44 55 66 77 88 99 AA BB",
  );
  // last page / empty log / unknown enum values stay readable
  const tail = parseHostLogPage(
    new Uint8Array([1, 3, 2, 1, 0x2c, 0x01, 5, 0, ...entry(9, 1, 1, 3, 3, [])]),
  );
  assert.equal(
    formatHostLogEntry(tail.entries[0]),
    "#9 repeats=1 usb-ep0 stadia-ble accepted+no-rumble len=0 -",
  );
  assert.deepEqual(
    parseHostLogPage(new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0])).entries,
    [],
  );
  assert.equal(
    formatHostLogEntry({
      seq: 1,
      repeats: 0,
      transport: 9,
      profile: 8,
      result: 7,
      len: 1,
      bytes: new Uint8Array([0xab]),
    }),
    "#1 repeats=0 transport=9 profile=8 result=7 len=1 AB",
  );
  // malformed pages
  assert.equal(
    parseHostLogPage(new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0])),
    null,
    "bad version",
  );
  assert.equal(
    parseHostLogPage(new Uint8Array([1, 1, 0])),
    null,
    "short header",
  );
  assert.equal(parseHostLogPage(payload.slice(0, 20)), null, "truncated entry");
  assert.equal(
    parseHostLogPage(new Uint8Array([1, 1, 0, 3, 0, 0, 0, 0])),
    null,
    "count over page max",
  );
  assert.equal(
    parseHostLogPage(new Uint8Array([1, 1, 2, 0, 0, 0, 0, 0])),
    null,
    "start past total",
  );
  assert.equal(
    parseHostLogPage(
      new Uint8Array([
        1,
        1,
        0,
        2,
        0,
        0,
        0,
        0,
        ...entry(1, 0, 0, 0, 1, []),
        ...entry(2, 0, 0, 0, 1, []),
      ]),
    ),
    null,
    "count past total",
  );
  // tagged request, untagged reply still matches
  const { request, tag } = requestFrame(OP.HOST_LOG, new Uint8Array([0]));
  assert.ok(tag !== 0);
  assert.equal(request[1], 0x2c);
  assert.equal(request[3], 0);
  assert.ok(responseMatches(parseResponse(request), OP.HOST_LOG, tag));
  assert.ok(
    responseMatches(
      { op: OP.HOST_LOG | 0x80, status: 0, tag: 0 },
      OP.HOST_LOG,
      tag,
    ),
  );
  assert.ok(
    !responseMatches(
      { op: OP.HOST_LOG | 0x80, status: 0, tag: tag ^ 1 },
      OP.HOST_LOG,
      tag,
    ),
  );
}
// image validation
{
  const img = new Uint8Array(IMAGE_SIZE);
  const view = new DataView(img.buffer);
  view.setUint32(4, 0x60040501, true);
  view.setUint32(0x400, 0x747315a2, true);
  view.setUint32(0x408, 0x100, true);
  view.setUint32(0x4fc, 0x4786cd88, true);
  const info = await validateImage(img, "test.bin");
  assert.equal(info.partition, "Application A");
  assert.equal(info.official, false);
  await assert.rejects(
    () => validateImage(new Uint8Array(10), "x.bin"),
    /1050984/,
  );
  const withHandler = (handler) => {
    const copy = new Uint8Array(img);
    new DataView(copy.buffer).setUint32(4, handler, true);
    return copy;
  };
  const infoB = await validateImage(withHandler(0x60840501), "b.bin");
  assert.equal(infoB.partition, "Application B");
  assert.equal(infoB.offset, 0x60840000);
  // last Thumb address still inside the image is accepted
  await validateImage(withHandler(0x60040000 + IMAGE_SIZE - 1), "end.bin");
  // even handler (no Thumb bit), exclusive partition upper bounds, and
  // handlers past the end of the image are rejected like the flasher
  for (const handler of [
    0x60040500,
    0x60800000,
    0x60800001,
    0x61000000,
    0x61000001,
    0x60040000 + IMAGE_SIZE + 1,
    0x60840000 + IMAGE_SIZE + 1,
    0x6003ffff,
  ]) {
    await assert.rejects(
      () => validateImage(withHandler(handler), "bad.bin"),
      /reset handler|cannot determine/,
      `handler 0x${handler.toString(16)}`,
    );
  }
}
// flash entry sequencing: custom needs SDP-unlocked recorded this session
{
  assert.equal(flashloaderEntryAllowed({ official: true }, false), true);
  assert.equal(flashloaderEntryAllowed({ official: true }, undefined), true);
  assert.equal(flashloaderEntryAllowed({ official: false }, true), true);
  assert.equal(flashloaderEntryAllowed({ official: false }, false), false);
  assert.equal(flashloaderEntryAllowed({ official: false }, undefined), false);
  assert.equal(flashloaderEntryAllowed(null, true), false);
  assert.equal(flashloaderEntryAllowed(undefined, true), false);
}
// sdpUnlocked
assert.equal(sdpUnlocked("SE Blank RT Family"), false);
assert.equal(sdpUnlocked("FR Blank RT Family"), true);
assert.equal(sdpUnlocked(null), false);
assert.equal(sdpUnlockState("FR Blank RT Family"), "unlocked");
assert.equal(sdpUnlockState("SP Blank RT Family"), "locked");
assert.equal(sdpUnlockState("SE Blank RT Family"), "locked");
assert.equal(sdpUnlockState("Stadia Controller"), "unknown");
assert.equal(sdpUnlockState(null), "unknown");

// SDP load, mirroring sdp_load_sends_the_flashloader_then_jumps
{
  const writes = [];
  const replies = [
    new Uint8Array([3, 0x56, 0x78, 0x78, 0x56]),
    new Uint8Array([4, 0x88, 0x88, 0x88, 0x88]),
  ];
  const transport = {
    write: async (r) => {
      writes.push(new Uint8Array(r));
    },
    read: async () => replies.shift() ?? null,
  };
  await loadFlashloader(transport, new Uint8Array(2500).fill(7));
  assert.equal(writes.length, 1 + 3 + 1);
  assert.deepEqual([...writes[0].slice(1, 3)], [0x04, 0x04]);
  assert.equal(writes[1].length, 1025);
  assert.deepEqual([...writes[4].slice(1, 3)], [0x0b, 0x0b]);
}

// Flashloader against a fake, mirroring the Rust test
function response(tag, flags, params) {
  const payload = new Uint8Array(4 + params.length * 4);
  payload[0] = tag;
  payload[1] = flags;
  payload[3] = params.length;
  const view = new DataView(payload.buffer);
  params.forEach((p, i) => view.setUint32(4 + i * 4, p >>> 0, true));
  const report = new Uint8Array(4 + payload.length);
  report[0] = 3;
  report[2] = payload.length & 0xff;
  report[3] = payload.length >> 8;
  report.set(payload, 4);
  return report;
}
class Fake {
  constructor(flashId) {
    this.queue = [];
    this.writes = [];
    this.pending = null;
    this.resets = 0;
    this.flashId = flashId;
  }
  async write(report) {
    const size = report[2] | (report[3] << 8);
    const body = report.slice(4, 4 + size);
    if (report[0] === 2) {
      this.pending.data.push(...body);
      if (this.pending.data.length >= this.pending.size) {
        this.writes.push([
          this.pending.address,
          new Uint8Array(this.pending.data),
        ]);
        this.pending = null;
        this.queue.push(response(0xa0, 0, [0, 0x04]));
      }
      return;
    }
    const tag = body[0];
    const param = (i) =>
      new DataView(body.buffer, body.byteOffset + 4 + i * 4).getUint32(0, true);
    if (tag === 0x03) {
      const address = param(0);
      const size = param(1);
      let bytes;
      const written = this.writes.find(
        ([addr, data]) => address >= addr && address + size <= addr + data.length,
      );
      if (written) {
        bytes = written[1].slice(address - written[0], address - written[0] + size);
        if (this.corruptReadback && address === 0x60040000) bytes[0x2000] ^= 0xff;
      } else {
        const value =
          address === 0x400d8260
            ? 0x6c0001
            : address === 0x402a8100
              ? this.flashId
              : 0;
        bytes = new Uint8Array(size);
        if (size >= 4) new DataView(bytes.buffer).setUint32(0, value, true);
      }
      this.queue.push(response(0xa3, 1, [0, size]));
      for (let off = 0; off < bytes.length; off += 512) {
        const chunk = bytes.subarray(off, off + 512);
        const data = new Uint8Array(4 + chunk.length);
        data[0] = 4;
        data[2] = chunk.length & 0xff;
        data[3] = chunk.length >> 8;
        data.set(chunk, 4);
        this.queue.push(data);
      }
      this.queue.push(response(0xa0, 0, [0, 0x03]));
    } else if (tag === 0x04) {
      this.pending = { address: param(0), size: param(1), data: [] };
      this.queue.push(response(0xa0, 0, [0, 0x04]));
    } else if (tag === 0x0b) {
      this.resets++;
      this.queue.push(response(0xa0, 0, [0, 0x0b]));
    } else {
      this.queue.push(response(0xa0, 0, [0, tag]));
    }
  }
  async read() {
    return this.queue.shift() ?? null;
  }
}
function sampleImage() {
  const image = new Uint8Array(IMAGE_SIZE);
  for (let i = 0x500; i < image.length; i++) image[i] = i % 251;
  const view = new DataView(image.buffer);
  view.setUint32(4, 0x60040501, true);
  view.setUint32(0x400, 0x747315a2, true);
  view.setUint32(0x408, 0x100, true);
  view.setUint32(0x4fc, 0x4786cd88, true);
  return image;
}
for (const flashId of [0x17ef, 0x17c8]) {
  const fake = new Fake(flashId);
  const steps = [];
  const flasher = new Flashloader(
    fake,
    new Uint8Array(512).fill(1),
    new Uint8Array(512).fill(2),
  );
  await flasher.flash(sampleImage(), (p) => steps.push(p));
  const written = fake.writes.find(([addr]) => addr === 0x60040000);
  assert.ok(written, "application image written");
  assert.deepEqual(written[1], sampleImage());
  assert.equal(fake.resets, 1);
  assert.ok(
    steps.some((p) => p.stage === "target" && p.partition === "Application A"),
  );
  assert.ok(steps.some((p) => p.stage === "verifying" && p.done === p.total));
  assert.ok(steps.some((p) => p.stage === "restarting"));
}
{
  const fake = new Fake(0x1234);
  const flasher = new Flashloader(
    fake,
    new Uint8Array(512),
    new Uint8Array(512),
  );
  await assert.rejects(
    () => flasher.flash(sampleImage(), () => {}),
    /unknown flash type/,
  );
  const bad = sampleImage();
  bad[0x400] ^= 1;
  await assert.rejects(
    () =>
      new Flashloader(
        new Fake(0x17c8),
        new Uint8Array(512),
        new Uint8Array(512),
      ).flash(bad, () => {}),
    /build info/,
  );
}

{
  const fake = new Fake(0x17ef);
  fake.corruptReadback = true;
  const flasher = new Flashloader(
    fake,
    new Uint8Array(512),
    new Uint8Array(512),
  );
  await assert.rejects(() => flasher.flash(sampleImage(), () => {}), /readback/);
  assert.equal(fake.resets, 0);
  const bootable = sampleImage();
  new DataView(bootable.buffer).setUint32(0, 0xd1002041, false);
  await assert.rejects(
    () =>
      new Flashloader(new Fake(0x17ef), new Uint8Array(512), new Uint8Array(512)).flash(
        bootable,
        () => {},
      ),
    /bootloader/,
  );
  await assert.rejects(
    () =>
      new Flashloader(new Fake(0x17ef), new Uint8Array(512), new Uint8Array(512)).flash(
        new Uint8Array(0x2000),
        () => {},
      ),
    /1050984/,
  );
}

// WebHidTransport: pad to declared report size, reject oversize, pick
// the collection that actually declares the output reports
{
  const sent = [];
  const device = new EventTarget();
  device.collections = [
    {
      usagePage: 0xff00,
      usage: 1,
      outputReports: [
        { reportId: 1, items: [{ reportSize: 8, reportCount: 16 }] },
        { reportId: 2, items: [{ reportSize: 8, reportCount: 1024 }] },
      ],
      children: [],
    },
  ];
  device.sendReport = async (id, data) => {
    sent.push([id, new Uint8Array(data)]);
  };
  assert.deepEqual(
    [...outputReportSizes(device)],
    [
      [1, 16],
      [2, 1024],
    ],
  );
  const transport = new WebHidTransport(device);
  await transport.write(new Uint8Array([1, 0x04, 0x04]));
  assert.equal(sent[0][0], 1);
  assert.equal(
    sent[0][1].length,
    16,
    "short command report padded to declared size",
  );
  assert.deepEqual([...sent[0][1].slice(0, 2)], [0x04, 0x04]);
  await assert.rejects(
    () => transport.write(new Uint8Array(18).fill(1)),
    /declares 16/,
  );
  transport.close();

  const wrong = {
    collections: [{ usagePage: 1, usage: 6, outputReports: [], children: [] }],
  };
  assert.equal(pickHidDevice([wrong, device], [1, 2]), device);
  assert.equal(pickHidDevice([], [1]), null);
}
// reset: no response frame (device reset first) is not a failed flash
{
  const transport = { write: async () => {}, read: async () => null };
  await new Flashloader(
    transport,
    new Uint8Array(512),
    new Uint8Array(512),
  ).reset();
  await assert.rejects(
    () => loadFlashloader(transport, new Uint8Array(0)),
    /empty/,
  );
  const badFcb = new Flashloader(
    new Fake(0x17c8),
    new Uint8Array(3),
    new Uint8Array(512),
  );
  await assert.rejects(() => badFcb.flash(sampleImage(), () => {}), /512/);
}

// i18n: every language carries the same keys.
{
  const { en } = await import("../i18n_en.js");
  const { ru } = await import("../i18n_ru.js");
  const { zh } = await import("../i18n_zh.js");
  const strings = { en, ru, zh };
  assert.deepEqual(Object.keys(strings).sort(), ["en", "ru", "zh"]);
  const keys = Object.keys(strings.en).sort();
  const placeholders = (v) =>
    [...String(v).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [name, table] of Object.entries(strings)) {
    assert.deepEqual(Object.keys(table).sort(), keys, `${name} key parity`);
    for (const [key, value] of Object.entries(table)) {
      if (Array.isArray(value)) {
        assert.equal(
          value.length,
          strings.en[key].length,
          `${name}.${key} length`,
        );
        assert.ok(
          value.every((v) => typeof v === "string" && v),
          `${name}.${key} entries`,
        );
      } else {
        assert.ok(
          typeof value === "string" && value,
          `${name}.${key} non-empty`,
        );
      }
      assert.deepEqual(
        placeholders(value),
        placeholders(strings.en[key]),
        `${name}.${key} placeholders`,
      );
    }
  }
}

// macro slot codec + chunked write payloads
{
  const slot = {
    enabled: true,
    trigger: 1 << 15,
    steps: [
      {
        buttons: 1,
        lx: 100,
        ly: 0,
        rx: 0,
        ry: -50,
        lt: 100,
        rt: 0,
        durationMs: 100,
      },
      {
        buttons: 2,
        lx: 0,
        ly: 0,
        rx: 0,
        ry: 0,
        lt: 0,
        rt: 0,
        durationMs: 2550,
      },
    ],
  };
  assert.ok(macroSlotValid(slot));
  const image = encodeMacroSlot(slot);
  assert.equal(image.length, MACRO_SLOT_BYTES);
  assert.deepEqual(decodeMacroSlot(image), slot);
  const damaged = new Uint8Array(image);
  damaged[10] ^= 1;
  assert.equal(decodeMacroSlot(damaged), null);
  assert.equal(macroSlotValid({ ...slot, trigger: 1 << 16 }), false); // Assistant
  assert.equal(macroSlotValid({ ...slot, trigger: 0 }), false);
  // hardened field validation: integers and ranges everywhere
  const step = slot.steps[0];
  const withStep = (patch) => ({
    ...slot,
    steps: [{ ...step, ...patch }, slot.steps[1]],
  });
  assert.ok(macroSlotValid(withStep({ lx: -100, ry: 100, lt: 0, rt: 100 })));
  assert.ok(macroSlotValid(withStep({ durationMs: 10 })));
  for (const bad of [
    null,
    undefined,
    {},
    { ...slot, enabled: 1 },
    { ...slot, enabled: "true" },
    { ...slot, steps: null },
    { ...slot, steps: [null] },
    { ...slot, trigger: 1.5 },
    { ...slot, trigger: -1 },
    { ...slot, trigger: 1 << 17 },
    { ...slot, trigger: "1" },
    withStep({ buttons: 1 << 10 }),
    withStep({ buttons: -2 }),
    withStep({ buttons: 0.5 }),
    withStep({ lx: -101 }),
    withStep({ ly: 101 }),
    withStep({ rx: 1.5 }),
    withStep({ ry: NaN }),
    withStep({ lt: -1 }),
    withStep({ lt: 101 }),
    withStep({ rt: 50.5 }),
    withStep({ durationMs: 0 }),
    withStep({ durationMs: 5 }),
    withStep({ durationMs: 15 }),
    withStep({ durationMs: 2560 }),
    withStep({ durationMs: -100 }),
    withStep({ durationMs: 100.5 }),
    withStep({ durationMs: "100" }),
  ]) {
    assert.equal(macroSlotValid(bad), false, JSON.stringify(bad));
  }
  const payloads = macroWritePayloads(2, image);
  let offset = 0;
  payloads.forEach((payload, i) => {
    assert.equal(payload[0], 2);
    assert.equal(payload[1] | (payload[2] << 8), offset);
    assert.equal(payload[3], i + 1 === payloads.length ? 1 : 0);
    offset += payload.length - 4;
  });
  assert.equal(offset, MACRO_SLOT_BYTES);
}

// backup file: round-trip, validation, replace/merge summary
{
  const backupModule = await import("../backup.js");
  const {
    MAX_BACKUP_BYTES,
    createBackup,
    parseBackup,
    summarizeBackup,
    applyBackup,
    backupExportReady,
  } = backupModule;
  assert.equal("emptyMacro" in backupModule, false);
  const empty = { enabled: false, trigger: 0, steps: [] };
  const macro = {
    enabled: true,
    trigger: 1,
    steps: [
      { buttons: 2, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0, durationMs: 100 },
    ],
  };
  const backup = createBackup({
    profile: 1,
    record: DEFAULT_RECORD,
    macros: [macro, empty, empty, empty],
  });
  const parsed = parseBackup(JSON.stringify(backup));
  assert.deepEqual(parsed.tuning, [...DEFAULT_RECORD]);
  assert.deepEqual(parsed.macros[0], macro);
  assert.equal(parseBackup("{nope"), null);
  assert.equal(parseBackup(JSON.stringify({ ...backup, version: 2 })), null);
  const badTuning = { ...backup, tuning: [...backup.tuning] };
  badTuning.tuning[0] = 99;
  assert.equal(parseBackup(JSON.stringify(badTuning)), null);
  const badMacro = structuredClone(backup);
  badMacro.macros[0].trigger = 1 << 16;
  assert.equal(parseBackup(JSON.stringify(badMacro)), null);
  const current = {
    record: new Uint8Array(DEFAULT_RECORD),
    macros: [empty, macro, empty, empty],
  };
  current.record[0] ^= 1;
  assert.deepEqual(summarizeBackup(parsed, current), {
    profile: 1,
    tuningChanges: 1,
    macroSlots: 1,
    macroSteps: 1,
    hasMacros: true,
  });
  assert.deepEqual(applyBackup(parsed, current, "replace").macros[1], empty);
  assert.deepEqual(applyBackup(parsed, current, "merge").macros[1], macro);
  assert.equal(applyBackup(parsed, current, "replace").profile, 1);
  assert.throws(() => applyBackup(parsed, current, "nope"), /mode/);
  // size cap is byte-accurate, not character count
  const text = JSON.stringify(backup);
  const atCap = text + " ".repeat(MAX_BACKUP_BYTES - text.length);
  assert.equal(new TextEncoder().encode(atCap).length, MAX_BACKUP_BYTES);
  assert.ok(parseBackup(atCap));
  assert.equal(parseBackup(atCap + " "), null);
  const multibyte = "é".repeat(MAX_BACKUP_BYTES / 2 + 1);
  assert.ok(multibyte.length < MAX_BACKUP_BYTES);
  assert.ok(new TextEncoder().encode(multibyte).length > MAX_BACKUP_BYTES);
  assert.equal(parseBackup(multibyte), null);
  // non-integer macro fields are rejected through the backup path too
  const floatMacro = structuredClone(backup);
  floatMacro.macros[0].steps[0].durationMs = 15;
  assert.equal(parseBackup(JSON.stringify(floatMacro)), null);
  const negativeTrigger = structuredClone(backup);
  negativeTrigger.macros[0].steps[0].lt = -1;
  assert.equal(parseBackup(JSON.stringify(negativeTrigger)), null);
  // export gate: both record and macros must have loaded
  assert.equal(
    backupExportReady({ recordLoaded: true, macrosLoaded: true }),
    true,
  );
  assert.equal(
    backupExportReady({ recordLoaded: true, macrosLoaded: false }),
    false,
  );
  assert.equal(
    backupExportReady({ recordLoaded: false, macrosLoaded: true }),
    false,
  );
  assert.equal(backupExportReady({}), false);
  assert.equal(backupExportReady(null), false);
}
// diagnostics: interval stats and identifier masking
{
  const { intervalStats, maskIdentifier } = await import(
    "../diagnostics.js"
  );
  const stats = intervalStats([10, 10, 10, 20, 100]);
  assert.equal(stats.median, 10);
  assert.equal(stats.mad, 0);
  assert.equal(stats.max, 100);
  assert.equal(intervalStats([]), null);
  // zero intervals are real samples and stay in the stats
  const zeros = intervalStats([0, 0, 10]);
  assert.equal(zeros.count, 3);
  assert.equal(zeros.min, 0);
  assert.equal(zeros.median, 0);
  assert.equal(intervalStats([0]).count, 1);
  assert.equal(intervalStats([-5, 0, NaN, Infinity]).count, 1);
  assert.equal(
    maskIdentifier("Pad AA:BB:CC:DD:EE:FF serial 123456789012"),
    "Pad [mac] serial [id]",
  );
  assert.equal(
    maskIdentifier("id 550e8400-e29b-41d4-a716-446655440000 end"),
    "id [id] end",
  );
  assert.equal(
    maskIdentifier("{550E8400-E29B-41D4-A716-446655440000}"),
    "{[id]}",
  );
  assert.equal(maskIdentifier(null), null);
}

console.log("all tests passed");
