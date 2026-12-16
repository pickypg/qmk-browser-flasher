import { verifyFlash } from "../core/verify.js";
import type { FirmwareBackup, FlashPhase, FlashResult, FlashStepEvent } from "../types/index.js";
import { type DfuSeSegment, findSegment, parseDfuSeMemoryLayout } from "./dfuse-memory-layout.js";
import { findInterfaceStringIndex, getConfigurationDescriptor, getDefaultLangId, getStringDescriptor } from "./usb-descriptors.js";

// ST "DfuSe" USB DFU extension (AN3156/AN2606), as used by the STM32 ROM
// bootloader. Command bytes verified against dfu-util's src/dfuse.c
// (GPL-2.0, read for the wire-protocol facts only — nothing here is
// ported from it). Chip flash layout (base address, size, page size) is
// read live from the device's own DfuSe memory-layout descriptor string
// (see dfuse-memory-layout.ts) rather than a per-chip data table — no
// board-specific data is needed to flash a genuine ST DFU bootloader.
// See docs/PROTOCOL_NOTES.md.

const DFU_DNLOAD = 1;
const DFU_UPLOAD = 2;
const DFU_GETSTATUS = 3;
const DFU_CLRSTATUS = 4;
const DFU_ABORT = 6;

const STATE_DFU_IDLE = 2;
const STATE_DFU_DNBUSY = 4;
const STATE_DFU_DNLOAD_IDLE = 5;
const STATE_DFU_MANIFEST = 7;
const STATE_DFU_UPLOAD_IDLE = 9;
const STATE_DFU_ERROR = 10;

const STATUS_OK = 0;

const DEFAULT_TRANSFER_SIZE = 2048;
/** Fixed transaction number for data blocks — address is always set
 * explicitly beforehand, so no address-offset encoding via wValue is needed. */
const DATA_TRANSACTION = 2;

/** USB interface class/subclass for "Application Specific" / DFU, per the
 * USB DFU 1.1 spec — used to find the right interface rather than assuming
 * it's the device's first (a DFU-capable device can expose others). */
const DFU_INTERFACE_CLASS = 0xfe;
const DFU_INTERFACE_SUBCLASS = 0x01;

/** Every STM32 part maps its main flash here — this is architectural, not
 * board- or chip-specific, so it's safe to use as a fixed lookup key into
 * the device's own reported memory segments. */
export const STM32_FLASH_BASE = 0x08000000;

interface DfuStatus {
  readonly status: number;
  readonly pollTimeoutMs: number;
  readonly state: number;
}

export function encodeSetAddress(address: number): Uint8Array {
  return encodeSpecialCommand(0x21, address);
}

export function encodeErasePage(address: number): Uint8Array {
  return encodeSpecialCommand(0x41, address);
}

export function encodeMassErase(): Uint8Array {
  return new Uint8Array([0x41]);
}

function encodeSpecialCommand(command: number, address: number): Uint8Array {
  return new Uint8Array([command, address & 0xff, (address >>> 8) & 0xff, (address >>> 16) & 0xff, (address >>> 24) & 0xff]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findDfuInterface(device: USBDevice): { interfaceNumber: number; alternateSetting: number } {
  const interfaces = device.configuration?.interfaces ?? [];
  for (const iface of interfaces) {
    for (const alt of iface.alternates) {
      if (alt.interfaceClass === DFU_INTERFACE_CLASS && alt.interfaceSubclass === DFU_INTERFACE_SUBCLASS) {
        return { interfaceNumber: iface.interfaceNumber, alternateSetting: alt.alternateSetting };
      }
    }
  }
  throw new Error("No DFU interface found on device");
}

function tryParseFlashSegments(name: string, alternateSetting: number, seen: string[]): { alternateSetting: number; segments: DfuSeSegment[] } | undefined {
  let segments: DfuSeSegment[];
  try {
    segments = parseDfuSeMemoryLayout(name);
  } catch (error) {
    seen.push(`alt ${alternateSetting}: "${name}" failed to parse (${error instanceof Error ? error.message : String(error)})`);
    return undefined;
  }
  if (findSegment(segments, STM32_FLASH_BASE)) {
    return { alternateSetting, segments };
  }
  seen.push(`alt ${alternateSetting}: "${name}" parsed but doesn't cover 0x${STM32_FLASH_BASE.toString(16)}`);
  return undefined;
}

/** Finds the DFU alternate setting whose memory-layout descriptor covers
 * the main flash region, and returns its parsed segments. A DfuSe device
 * can expose several alternates (Internal Flash, Option Bytes, OTP, ...);
 * this doesn't assume which ordinal is which, it reads each descriptor. */
export async function findFlashAlternate(device: USBDevice, interfaceNumber: number): Promise<{ alternateSetting: number; segments: DfuSeSegment[] }> {
  const iface = device.configuration?.interfaces.find((i) => i.interfaceNumber === interfaceNumber);
  const alternates = iface?.alternates ?? [];
  const seen: string[] = [];

  // Fast path: the browser already resolved the string descriptors.
  for (const alt of alternates) {
    if (!alt.interfaceName) {
      continue;
    }
    const found = tryParseFlashSegments(alt.interfaceName, alt.alternateSetting, seen);
    if (found) {
      return found;
    }
  }

  // Fallback: WebUSB's automatic string-descriptor resolution
  // (USBAlternateInterface.interfaceName) is a SHOULD, not a MUST — some
  // devices/browsers leave it null. Fetch it manually via GET_DESCRIPTOR.
  const unresolved = alternates.filter((alt) => !alt.interfaceName);
  if (unresolved.length > 0) {
    const configDescriptor = await getConfigurationDescriptor(device);
    const langId = await getDefaultLangId(device);
    for (const alt of unresolved) {
      const stringIndex = findInterfaceStringIndex(configDescriptor, interfaceNumber, alt.alternateSetting);
      if (!stringIndex) {
        seen.push(`alt ${alt.alternateSetting}: no iInterface string index in the configuration descriptor`);
        continue;
      }
      const name = await getStringDescriptor(device, stringIndex, langId);
      const found = tryParseFlashSegments(name, alt.alternateSetting, seen);
      if (found) {
        return found;
      }
    }
  }

  throw new Error(`No DfuSe alternate setting describes the main flash region (${alternates.length} alternate(s) seen: ${seen.join("; ") || "none"})`);
}

async function withContext<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label}: ${message}`, { cause: error });
  }
}

async function dfuDownload(device: USBDevice, interfaceNumber: number, transaction: number, data?: Uint8Array): Promise<void> {
  const setup: USBControlTransferParameters = {
    requestType: "class",
    recipient: "interface",
    request: DFU_DNLOAD,
    value: transaction,
    index: interfaceNumber,
  };
  const result = data ? await device.controlTransferOut(setup, data as BufferSource) : await device.controlTransferOut(setup);
  if (result.status !== "ok") {
    throw new Error(`DFU_DNLOAD failed: ${result.status}`);
  }
}

async function dfuUpload(device: USBDevice, interfaceNumber: number, transaction: number, length: number): Promise<Uint8Array> {
  const result = await device.controlTransferIn(
    { requestType: "class", recipient: "interface", request: DFU_UPLOAD, value: transaction, index: interfaceNumber },
    length,
  );
  if (result.status !== "ok" || !result.data) {
    throw new Error(`DFU_UPLOAD failed: ${result.status}`);
  }
  return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
}

async function dfuGetStatus(device: USBDevice, interfaceNumber: number): Promise<DfuStatus> {
  const result = await device.controlTransferIn(
    { requestType: "class", recipient: "interface", request: DFU_GETSTATUS, value: 0, index: interfaceNumber },
    6,
  );
  if (result.status !== "ok" || !result.data || result.data.byteLength < 6) {
    throw new Error(`DFU_GETSTATUS failed: ${result.status}`);
  }
  const view = result.data;
  return {
    status: view.getUint8(0),
    pollTimeoutMs: view.getUint8(1) | (view.getUint8(2) << 8) | (view.getUint8(3) << 16),
    state: view.getUint8(4),
  };
}

async function dfuClearStatus(device: USBDevice, interfaceNumber: number): Promise<void> {
  const result = await device.controlTransferOut({ requestType: "class", recipient: "interface", request: DFU_CLRSTATUS, value: 0, index: interfaceNumber });
  if (result.status !== "ok") {
    throw new Error(`DFU_CLRSTATUS failed: ${result.status}`);
  }
}

async function dfuAbort(device: USBDevice, interfaceNumber: number): Promise<void> {
  const result = await device.controlTransferOut({ requestType: "class", recipient: "interface", request: DFU_ABORT, value: 0, index: interfaceNumber });
  if (result.status !== "ok") {
    throw new Error(`DFU_ABORT failed: ${result.status}`);
  }
}

/** Returns the device to dfuIDLE before this run sends its first command. A
 * fresh DFU-mode entry should already be there, but an operation that failed
 * partway can leave dfuERROR, or one of the mid-transfer idle states, behind
 * — and retrying or restoring has to work from those too. */
async function ensureIdle(device: USBDevice, interfaceNumber: number): Promise<void> {
  let status = await dfuGetStatus(device, interfaceNumber);
  if (status.state === STATE_DFU_ERROR) {
    await dfuClearStatus(device, interfaceNumber);
    status = await dfuGetStatus(device, interfaceNumber);
  }
  if (status.state === STATE_DFU_DNLOAD_IDLE || status.state === STATE_DFU_UPLOAD_IDLE) {
    await dfuAbort(device, interfaceNumber);
    status = await dfuGetStatus(device, interfaceNumber);
  }
  if (status.state !== STATE_DFU_IDLE) {
    throw new Error(`Device not in dfuIDLE before flashing (state=${status.state}, status=${status.status})`);
  }
}

/** Runs a DfuSe special command (SET_ADDRESS/ERASE_PAGE/MASS_ERASE) and
 * waits through its busy -> OK -> idle sequence. */
async function runSpecialCommand(device: USBDevice, interfaceNumber: number, command: Uint8Array): Promise<void> {
  await dfuDownload(device, interfaceNumber, 0, command);

  let status = await dfuGetStatus(device, interfaceNumber);
  if (status.state !== STATE_DFU_DNBUSY) {
    throw new Error(`Unexpected DFU state after command: ${status.state}`);
  }
  await sleep(status.pollTimeoutMs);

  status = await dfuGetStatus(device, interfaceNumber);
  if (status.status !== STATUS_OK) {
    throw new Error(`DFU command failed with status ${status.status}`);
  }
  await sleep(status.pollTimeoutMs);

  await dfuAbort(device, interfaceNumber);
  status = await dfuGetStatus(device, interfaceNumber);
  if (status.state !== STATE_DFU_IDLE) {
    throw new Error(`Failed to return to dfuIDLE after command: ${status.state}`);
  }
}

/** Writes one data block and waits for it to finish programming. */
async function writeBlock(device: USBDevice, interfaceNumber: number, data: Uint8Array): Promise<void> {
  await dfuDownload(device, interfaceNumber, DATA_TRANSACTION, data);

  let status: DfuStatus;
  do {
    status = await dfuGetStatus(device, interfaceNumber);
    await sleep(status.pollTimeoutMs);
  } while (status.state !== STATE_DFU_DNLOAD_IDLE && status.state !== STATE_DFU_ERROR && status.state !== STATE_DFU_MANIFEST);

  if (status.status !== STATUS_OK) {
    throw new Error(`DFU program failed with status ${status.status}`);
  }
}

/** Triggers dfuMANIFEST (device resets into the newly-flashed application).
 * The device can vanish from the bus mid-sequence once it resets, so
 * failures here are expected sometimes and are not treated as fatal by
 * the caller — the flash itself is already done and verified by this point. */
async function leaveDfuMode(device: USBDevice, interfaceNumber: number): Promise<void> {
  await dfuDownload(device, interfaceNumber, DATA_TRANSACTION);

  let status: DfuStatus;
  do {
    status = await dfuGetStatus(device, interfaceNumber);
    await sleep(status.pollTimeoutMs);
  } while (status.state !== STATE_DFU_DNLOAD_IDLE && status.state !== STATE_DFU_ERROR && status.state !== STATE_DFU_MANIFEST);
}

/** Returns every distinct page-start address that overlaps [start, end],
 * walking segment-by-segment so a page-size change partway through
 * (non-uniform sector chips) is handled correctly rather than assuming one
 * flat page size. Pure and side-effect-free so the total page count is
 * known before any erase command is sent. */
export function planErasePages(segments: readonly DfuSeSegment[], start: number, end: number): number[] {
  const pages: number[] = [];
  const seen = new Set<number>();
  let cursor = start;
  while (cursor <= end) {
    const segment = findSegment(segments, cursor);
    if (!segment) {
      throw new Error(`No flash segment covers address 0x${cursor.toString(16)}`);
    }
    const pageStart = segment.start + Math.floor((cursor - segment.start) / segment.pageSizeBytes) * segment.pageSizeBytes;
    if (!seen.has(pageStart)) {
      seen.add(pageStart);
      pages.push(pageStart);
    }
    cursor = pageStart + segment.pageSizeBytes;
  }
  return pages;
}

/** Runs one named operation, reporting its start/ok/error as a
 * FlashStepEvent around it. Multi-step operations (erase/write/verify)
 * report their own "progress" events with live current/total from inside
 * `fn` — this only brackets the overall start/ok/error, so a step log can
 * render one row per named operation regardless of how many device
 * round-trips it takes underneath. */
async function runPhaseStep<T>(onStep: ((event: FlashStepEvent) => void) | undefined, phase: FlashPhase, label: string, fn: () => Promise<T>): Promise<T> {
  onStep?.({ phase, label, status: "start" });
  try {
    const result = await fn();
    onStep?.({ phase, label, status: "ok" });
    return result;
  } catch (error) {
    onStep?.({ phase, label, status: "error", error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

/** Erases every page covering [start, end] not already in `erasedPages`
 * (via `planErasePages`), executing each erase immediately rather than
 * just planning it. */
async function eraseChunkRange(
  device: USBDevice,
  interfaceNumber: number,
  segments: readonly DfuSeSegment[],
  start: number,
  end: number,
  erasedPages: Set<number>,
): Promise<void> {
  for (const pageStart of planErasePages(segments, start, end)) {
    if (!erasedPages.has(pageStart)) {
      const pageLabel = `Erasing page 0x${pageStart.toString(16)}`;
      await withContext(pageLabel, () => runSpecialCommand(device, interfaceNumber, encodeErasePage(pageStart)));
      erasedPages.add(pageStart);
    }
  }
}

interface FlashRegion {
  readonly interfaceNumber: number;
  readonly segments: readonly DfuSeSegment[];
  readonly flashStart: number;
  readonly totalFlashSize: number;
}

/** Selects the main-flash alternate setting and reports its extent. */
async function selectFlashRegion(device: USBDevice): Promise<FlashRegion> {
  const { interfaceNumber } = findDfuInterface(device);
  const { alternateSetting, segments } = await findFlashAlternate(device, interfaceNumber);
  await device.selectAlternateInterface(interfaceNumber, alternateSetting);

  const flashStart = Math.min(...segments.map((s) => s.start));
  const flashEnd = Math.max(...segments.map((s) => s.end));
  return { interfaceNumber, segments, flashStart, totalFlashSize: flashEnd - flashStart + 1 };
}

/** Reads `length` bytes from `start`. Leaves the device in
 * dfuUPLOAD-IDLE — the caller must ABORT before sending a DFU_DNLOAD. */
async function readFlashRange(
  device: USBDevice,
  interfaceNumber: number,
  start: number,
  length: number,
  onProgress: (current: number, detail: string) => void,
): Promise<Uint8Array> {
  const result = new Uint8Array(length);
  await withContext("Setting address for readback", () => runSpecialCommand(device, interfaceNumber, encodeSetAddress(start)));
  let transaction = DATA_TRANSACTION;
  for (let offset = 0; offset < length; offset += DEFAULT_TRANSFER_SIZE) {
    const blockLength = Math.min(DEFAULT_TRANSFER_SIZE, length - offset);
    const readLabel = `Reading block at offset 0x${offset.toString(16)}`;
    const block = await withContext(readLabel, async () => {
      const data = await dfuUpload(device, interfaceNumber, transaction, blockLength);
      if (data.length !== blockLength) {
        throw new Error(`Short read: expected ${blockLength} bytes, got ${data.length}`);
      }
      return data;
    });
    result.set(block, offset);
    transaction += 1;
    onProgress(offset + blockLength, readLabel);
  }
  return result;
}

/** Reads the whole flash chip without modifying it, and returns the device
 * to dfuIDLE so a flash can follow in the same session. Fails on a chip with
 * readout protection enabled. */
export async function backupStm32Dfu(device: USBDevice, onStep?: (event: FlashStepEvent) => void): Promise<FirmwareBackup> {
  const label = "Backing up current firmware";
  return runPhaseStep(onStep, "backing-up", label, async () => {
    const { interfaceNumber, segments, flashStart, totalFlashSize } = await selectFlashRegion(device);
    // A hole or unreadable area would make this something other than the
    // complete image it's labelled as.
    const describedBytes = segments.reduce((sum, s) => sum + (s.end - s.start + 1), 0);
    if (describedBytes !== totalFlashSize || segments.some((s) => !s.readable)) {
      throw new Error("The device's flash isn't one continuous readable region");
    }

    await ensureIdle(device, interfaceNumber);
    const bytes = await readFlashRange(device, interfaceNumber, flashStart, totalFlashSize, (current, detail) =>
      onStep?.({ phase: "backing-up", label, status: "progress", current, total: totalFlashSize, detail }),
    );
    await withContext("Returning to dfuIDLE after backup", () => dfuAbort(device, interfaceNumber));

    return { protocol: "stm32-dfu", startAddress: flashStart, bytes, coverage: "full-chip", serialNumber: device.serialNumber, createdAt: new Date() };
  });
}

export async function flashStm32Dfu(device: USBDevice, bytes: Uint8Array, onStep?: (event: FlashStepEvent) => void): Promise<FlashResult> {
  const { interfaceNumber, segments, flashStart, totalFlashSize } = await selectFlashRegion(device);
  const totalBytes = bytes.length;

  if (totalBytes > totalFlashSize) {
    throw new Error(`Firmware (${totalBytes} bytes) is larger than the device's flash (${totalFlashSize} bytes)`);
  }

  await runPhaseStep(onStep, "preparing", "Checking device state", () => withContext("Checking device state", () => ensureIdle(device, interfaceNumber)));

  // Erase and write are interleaved per chunk — each page gets its new
  // contents written immediately after it's erased, rather than erasing
  // every page the image needs before writing any of them. A page sitting
  // erased-but-not-yet-rewritten is the one state a mid-flash interruption
  // can't recover from in software (see docs/SAFETY.md): if that page
  // holds the vector table or early boot code, whatever normally triggers
  // re-entering DFU mode (e.g. a magic-key check) may no longer be there
  // to run. Interleaving keeps that window to at most one chunk instead of
  // the whole image. Reported as a single "flashing" phase/step (not
  // separate erase/write ones) since the two now always happen together —
  // treating them as independent phases was a holdover from when erasing
  // ran as its own pass, and it made the progress bar's phase label flip
  // on every chunk. `detail` reports one combined "Page 0x..." message per
  // chunk (after both erase and write finish, rendered as "Flashing: Page
  // 0x..." by the progress bar) rather than separate erase/write messages
  // — reporting them separately made the live activity indicator flicker
  // between two messages for every chunk, which read as confusing rather
  // than informative.
  const label = "Flashing firmware";
  const erasedPages = new Set<number>();

  onStep?.({ phase: "flashing", label, status: "start", current: 0, total: totalBytes });

  try {
    for (let offset = 0; offset < totalBytes; offset += DEFAULT_TRANSFER_SIZE) {
      const address = flashStart + offset;
      const chunk = bytes.subarray(offset, Math.min(offset + DEFAULT_TRANSFER_SIZE, totalBytes));

      await eraseChunkRange(device, interfaceNumber, segments, address, address + chunk.length - 1, erasedPages);

      await withContext(`Setting address 0x${address.toString(16)}`, () => runSpecialCommand(device, interfaceNumber, encodeSetAddress(address)));
      await withContext(`Writing block at 0x${address.toString(16)}`, () => writeBlock(device, interfaceNumber, chunk));
      onStep?.({ phase: "flashing", label, status: "progress", current: offset + chunk.length, total: totalBytes, detail: `Page 0x${address.toString(16)}` });
    }

    onStep?.({ phase: "flashing", label, status: "ok", current: totalBytes, total: totalBytes });
  } catch (error) {
    onStep?.({ phase: "flashing", label, status: "error", error: error instanceof Error ? error.message : String(error) });
    throw error;
  }

  const readback = await runPhaseStep(onStep, "verifying", "Verifying firmware", () =>
    readFlashRange(device, interfaceNumber, flashStart, totalBytes, (current, detail) =>
      onStep?.({ phase: "verifying", label: "Verifying firmware", status: "progress", current, total: totalBytes, detail }),
    ),
  );

  const verified = verifyFlash(bytes, readback);
  if (!verified) {
    onStep?.({
      phase: "verifying",
      label: "Verifying firmware",
      status: "error",
      current: totalBytes,
      total: totalBytes,
      error: "Readback did not match what was written",
    });
  }

  // DFU_UPLOAD leaves the device in dfuUPLOAD-IDLE, which doesn't accept
  // DFU_DNLOAD directly — ABORT first to return to dfuIDLE.
  await runPhaseStep(onStep, "finishing", "Returning to dfuIDLE after readback", () =>
    withContext("Returning to dfuIDLE after readback", () => dfuAbort(device, interfaceNumber)),
  );

  // The flash write is already done and verified above; failing to leave
  // DFU mode (e.g. the device resets mid-handshake) shouldn't overwrite
  // that result with a false failure.
  try {
    await runPhaseStep(onStep, "finishing", "Leaving DFU mode", () => leaveDfuMode(device, interfaceNumber));
  } catch {
    // Best-effort: the user can still power-cycle the board manually.
  }

  return { ok: verified, bytesWritten: totalBytes, verified };
}
