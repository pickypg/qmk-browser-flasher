import { backupStm32Dfu, flashStm32Dfu } from "../protocols/stm32-dfu.js";
import { backupUf2Picoboot, erasedLength, flashUf2Picoboot } from "../protocols/uf2-picoboot.js";
import type { FirmwareBackup, FlashResult, FlashStepEvent, Protocol } from "../types/index.js";

/** Protocols that can both flash and read back. */
export type BackupProtocol = "stm32-dfu" | "uf2-picoboot";

export interface BackupTarget {
  readonly protocol: BackupProtocol;
  readonly device: USBDevice;
}

interface DeviceIdentity {
  readonly protocol: Protocol;
  readonly serialNumber: string | null;
}

type OnStep = (event: FlashStepEvent) => void;

/**
 * - "taken": the device was read just now.
 * - "reused": an earlier interrupted flash left the device half-written, so
 *   the backup from before that flash is the one worth keeping.
 * - "unavailable": the device is half-written and nothing was backed up
 *   beforehand, so there's no working firmware left to read.
 */
export type BackupOutcome = "taken" | "reused" | "unavailable";

/** False only when both serial numbers are known and differ. Bootloaders can
 * report a missing or non-unique serial, so true doesn't prove a match. */
function couldBeSameDevice(a: DeviceIdentity, b: DeviceIdentity): boolean {
  return a.protocol === b.protocol && (!a.serialNumber || !b.serialNumber || a.serialNumber === b.serialNumber);
}

function identityOf(target: BackupTarget): DeviceIdentity {
  return { protocol: target.protocol, serialNumber: target.device.serialNumber };
}

function covers(backup: FirmwareBackup, imageLength: number): boolean {
  return backup.coverage === "full-chip" || backup.bytes.length >= erasedLength(imageLength);
}

/** Holds the one backup worth restoring, and decides when it may be replaced.
 * The rule that matters: once a flash starts erasing, the device's contents
 * are no longer worth backing up until some flash completes. */
export class BackupSession {
  private backup: FirmwareBackup | null = null;
  /** True between a backup being read and the flash it was read for. */
  private fresh = false;
  /** Set while a device may be half-written: a flash started erasing it and
   * hasn't been verified since. */
  private interrupted: DeviceIdentity | null = null;

  get current(): FirmwareBackup | null {
    return this.backup;
  }

  /** Ensures there's a backup for undoing a flash of `imageLength` bytes.
   * Never erases. Throws if the device can't be read, leaving any existing
   * backup as it was. */
  async prepare(target: BackupTarget, imageLength: number, onStep?: OnStep): Promise<BackupOutcome> {
    let existing: FirmwareBackup | undefined;
    if (this.isInterrupted(target)) {
      if (!this.backup) {
        return "unavailable";
      }
      if (covers(this.backup, imageLength)) {
        return "reused";
      }
      // Sectors past the existing backup were never erased, so they still
      // hold the original contents and can be added to it.
      existing = this.backup;
    }

    this.backup =
      target.protocol === "stm32-dfu"
        ? await backupStm32Dfu(target.device, onStep)
        : await backupUf2Picoboot(target.device, imageLength, existing, onStep);
    this.fresh = true;
    return "taken";
  }

  /** Flashes `bytes`. Call `prepare` first to make it revertable. */
  async flash(target: BackupTarget, bytes: Uint8Array, onStep?: OnStep): Promise<FlashResult> {
    return this.run(target, bytes, onStep, () => {
      const current = this.fresh || this.isInterrupted(target);
      if (this.backup && !(current && couldBeSameDevice(this.backup, identityOf(target)) && covers(this.backup, bytes.length))) {
        // Flashing without a matching backup: what's held is from some
        // earlier firmware, or would only undo part of this flash.
        this.backup = null;
      }
    });
  }

  /** Writes the held backup back. It's kept afterwards, so a failed restore
   * can be retried. */
  async restore(target: BackupTarget, onStep?: OnStep): Promise<FlashResult> {
    const backup = this.backup;
    if (!backup) {
      throw new Error("There is no backup to restore");
    }
    if (backup.protocol !== target.protocol) {
      throw new Error(`The backup is for a "${backup.protocol}" device, but the paired device is "${target.protocol}"`);
    }
    if (!couldBeSameDevice(backup, identityOf(target))) {
      throw new Error("The backup was taken from a different keyboard than the one that's paired");
    }
    return this.run(target, backup.bytes, onStep);
  }

  private isInterrupted(target: BackupTarget): boolean {
    return this.interrupted !== null && couldBeSameDevice(this.interrupted, identityOf(target));
  }

  private async run(target: BackupTarget, bytes: Uint8Array, onStep: OnStep | undefined, onErasing?: () => void): Promise<FlashResult> {
    const track: OnStep = (event) => {
      // Both flashers report this immediately before their first erase.
      // Failures earlier than that leave the device untouched.
      if (event.phase === "flashing" && event.status === "start") {
        onErasing?.();
        this.fresh = false;
        this.interrupted = identityOf(target);
      }
      onStep?.(event);
    };
    const result = target.protocol === "stm32-dfu" ? await flashStm32Dfu(target.device, bytes, track) : await flashUf2Picoboot(target.device, bytes, track);
    if (result.ok) {
      this.interrupted = null;
    }
    return result;
  }
}
