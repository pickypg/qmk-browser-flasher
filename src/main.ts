import { findBoardByHidIds } from "./board-db/index.js";
import { type BackupOutcome, BackupSession, type BackupTarget } from "./core/backup.js";
import { requestUsbDevice, watchForDisconnect } from "./core/device-picker.js";
import { parseBin } from "./core/firmware-parser/bin.js";
import { findDfuSuffix } from "./core/firmware-parser/dfu-suffix.js";
import { parseIntelHex } from "./core/firmware-parser/intel-hex.js";
import { parseUf2 } from "./core/firmware-parser/uf2.js";
import { findUsbDeviceDescriptor } from "./core/firmware-parser/usb-descriptor.js";
import { STM32_FLASH_BASE } from "./protocols/stm32-dfu.js";
import { RP2040_FLASH_BASE } from "./protocols/uf2-picoboot.js";
import "./styles.css";
import type { BoardEntry, FlashableDevice, FlashStepEvent, Protocol } from "./types/index.js";
import { downloadBackup } from "./ui/backup-file.js";
import { isHexFile, isUf2File, wireDropzone } from "./ui/components/dropzone.js";
import { renderErrorScreen } from "./ui/components/error-screen.js";
import { renderPicker } from "./ui/components/picker.js";
import { renderProgress } from "./ui/components/progress-bar.js";
import { appendOrUpdateStepRow, resetStepLog } from "./ui/components/step-log.js";
import { createInitialFlowState, type FlowStep } from "./ui/flow.js";

/** Expected FirmwareImage.startAddress per protocol — used both to
 * validate a loaded file looks like it's for a board this tool supports
 * at all, and (in acceptFirmware/flash-click below) to catch a firmware
 * file loaded for one protocol being flashed at a paired device speaking
 * the other, now that there's more than one address space in play. */
const EXPECTED_FLASH_BASE: Partial<Record<Protocol, number>> = {
  "stm32-dfu": STM32_FLASH_BASE,
  "uf2-picoboot": RP2040_FLASH_BASE,
};

function parseFirmwareFile(file: File): Promise<{ bytes: Uint8Array; startAddress: number }> {
  if (isHexFile(file)) {
    return file.text().then((text) => parseIntelHex(text));
  }
  if (isUf2File(file)) {
    return file.arrayBuffer().then((buffer) => parseUf2(new Uint8Array(buffer)));
  }
  return file.arrayBuffer().then((buffer) => parseBin(new Uint8Array(buffer), STM32_FLASH_BASE));
}

const STEP_LABELS: Record<FlowStep, string> = {
  "select-firmware": "Choose your firmware and pair your keyboard",
  "pair-device": "Choose your firmware and pair your keyboard",
  "confirm-flash": "Confirm and flash",
  flashing: "Flashing…",
  done: "Done",
  error: "Failed",
};

function render(): void {
  const app = document.querySelector<HTMLDivElement>("#app");
  if (!app) {
    throw new Error("#app element not found");
  }

  const supported = "usb" in navigator;

  app.innerHTML = `
    <div class="app-shell">
      <header class="app-header">
        <h1>QMK Browser Flasher</h1>
        <p class="app-subtitle">Flash QMK firmware to your keyboard directly from the browser.</p>
      </header>

      <p class="browser-warning" data-role="browser-warning" ${supported ? "hidden" : ""}>
        This browser does not support WebUSB — use a Chromium-based browser (Chrome, Edge, Brave).
      </p>

      <p class="status-line" data-role="status"></p>

      <section class="panel" data-role="firmware-panel">
        <h2>Firmware</h2>
        <div class="dropzone" data-role="dropzone">
          <p>Drag and drop a <code>.bin</code>, <code>.hex</code>, or <code>.uf2</code> file here, or</p>
          <label class="file-button" for="firmware-input">Browse files</label>
          <input type="file" id="firmware-input" accept=".bin,.hex,.uf2" hidden />
          <p class="dropzone-filename" data-role="firmware-name"></p>
          <p class="dropzone-error" data-role="firmware-error"></p>
        </div>
        <p class="mismatch-warning" data-role="mismatch-warning"></p>
      </section>

      <section class="panel" data-role="prepare-panel">
        <h2>Prepare your keyboard</h2>
        <div data-role="board-picker"></div>
      </section>

      <section class="panel" data-role="pair-panel">
        <h2>Pair</h2>
        <button type="button" id="pair-button" class="primary" ${supported ? "" : "disabled"}>Pair device</button>
        <p data-role="device-info"></p>
      </section>

      <section class="panel" data-role="confirm-panel" hidden>
        <h2>Flash</h2>
        <label class="confirm-label">
          <input type="checkbox" id="confirm-checkbox" />
          I understand this will erase and overwrite the keyboard's firmware.
        </label>
        <label class="confirm-label">
          <input type="checkbox" id="backup-checkbox" checked />
          Back up current firmware first
        </label>
        <p class="result-detail">If the whole chip can be read, the backup is also downloaded as a file. It may include saved macros, so keep it private.</p>
        <button type="button" id="flash-button" class="primary" disabled>Flash firmware</button>
      </section>

      <section class="panel" data-role="progress-panel" hidden>
        <h2>Progress</h2>
        <div data-role="progress-container"></div>
        <table class="step-log">
          <thead>
            <tr>
              <th>Step</th>
              <th>Phase</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody data-role="step-log-body"></tbody>
        </table>
      </section>

      <section class="panel" data-role="result-panel" hidden>
        <div data-role="result-content"></div>
        <button type="button" id="reset-button">Flash another firmware</button>
      </section>

      <section class="panel" data-role="backup-panel" hidden>
        <h2>Backup</h2>
        <p class="result-detail" data-role="backup-info"></p>
        <button type="button" id="restore-button">Restore previous firmware</button>
        <button type="button" id="download-backup-button">Download backup</button>
      </section>
    </div>
  `;

  wire(app);
}

function wire(app: HTMLDivElement): void {
  const statusLine = app.querySelector<HTMLParagraphElement>('[data-role="status"]')!;
  const dropzone = app.querySelector<HTMLDivElement>('[data-role="dropzone"]')!;
  const firmwareInput = app.querySelector<HTMLInputElement>("#firmware-input")!;
  const firmwareName = app.querySelector<HTMLParagraphElement>('[data-role="firmware-name"]')!;
  const firmwareError = app.querySelector<HTMLParagraphElement>('[data-role="firmware-error"]')!;
  const pairButton = app.querySelector<HTMLButtonElement>("#pair-button")!;
  const deviceInfo = app.querySelector<HTMLParagraphElement>('[data-role="device-info"]')!;
  const confirmPanel = app.querySelector<HTMLElement>('[data-role="confirm-panel"]')!;
  const confirmCheckbox = app.querySelector<HTMLInputElement>("#confirm-checkbox")!;
  const flashButton = app.querySelector<HTMLButtonElement>("#flash-button")!;
  const progressPanel = app.querySelector<HTMLElement>('[data-role="progress-panel"]')!;
  const progressContainer = app.querySelector<HTMLDivElement>('[data-role="progress-container"]')!;
  const stepLogBody = app.querySelector<HTMLTableSectionElement>('[data-role="step-log-body"]')!;
  const resultPanel = app.querySelector<HTMLElement>('[data-role="result-panel"]')!;
  const resultContent = app.querySelector<HTMLDivElement>('[data-role="result-content"]')!;
  const resetButton = app.querySelector<HTMLButtonElement>("#reset-button")!;
  const backupCheckbox = app.querySelector<HTMLInputElement>("#backup-checkbox")!;
  const backupPanel = app.querySelector<HTMLElement>('[data-role="backup-panel"]')!;
  const backupInfo = app.querySelector<HTMLParagraphElement>('[data-role="backup-info"]')!;
  const restoreButton = app.querySelector<HTMLButtonElement>("#restore-button")!;
  const downloadBackupButton = app.querySelector<HTMLButtonElement>("#download-backup-button")!;
  const mismatchWarning = app.querySelector<HTMLParagraphElement>('[data-role="mismatch-warning"]')!;

  let firmwareBytes: Uint8Array | null = null;
  let firmwareFlashBase: number | undefined;
  let device: FlashableDevice | null = null;
  let unwatchDisconnect: (() => void) | null = null;
  let selectedBoard: BoardEntry | undefined;
  let detectedFirmwareBoard: BoardEntry | undefined;
  /** True while a backup, flash or restore is using the device. */
  let busy = false;
  const backups = new BackupSession();

  function updateMismatchWarning(): void {
    mismatchWarning.textContent =
      detectedFirmwareBoard && selectedBoard && detectedFirmwareBoard.id !== selectedBoard.id
        ? `This firmware looks like it's for ${detectedFirmwareBoard.name}, not the selected ${selectedBoard.name}. Double-check before flashing.`
        : "";
  }

  const picker = renderPicker(app.querySelector<HTMLDivElement>('[data-role="board-picker"]')!, (board) => {
    selectedBoard = board;
    updateMismatchWarning();
  });

  function handleDeviceDisconnected(): void {
    device = null;
    deviceInfo.textContent = "Device disconnected — pair again to continue.";
    unwatchDisconnect?.();
    unwatchDisconnect = null;
    updateFlashButtonState();
  }

  function updateStatus(step: FlowStep): void {
    statusLine.textContent = STEP_LABELS[step];
  }

  function updateFlashButtonState(): void {
    confirmPanel.hidden = !(firmwareBytes && device);
    flashButton.disabled = busy || !(firmwareBytes && device && confirmCheckbox.checked);
    if (busy) {
      return;
    }
    if (firmwareBytes && device) {
      updateStatus("confirm-flash");
    } else if (firmwareBytes || device) {
      updateStatus("pair-device");
    } else {
      updateStatus("select-firmware");
    }
  }

  function updateBackupPanel(): void {
    const backup = backups.current;
    backupPanel.hidden = busy || !backup;
    if (!backup) {
      return;
    }
    const fullChip = backup.coverage === "full-chip";
    downloadBackupButton.hidden = !fullChip;
    backupInfo.textContent =
      `Firmware from before the flash, saved at ${backup.createdAt.toLocaleTimeString()}. ` +
      "To restore it, the keyboard must be in bootloader mode. If it has restarted, put it back in bootloader mode first. " +
      (fullChip ? "The backup may include saved macros." : "This backup is only held in this page: reloading or closing the page loses it.");
  }

  function setBusy(value: boolean): void {
    busy = value;
    for (const button of [pairButton, resetButton]) {
      button.disabled = value;
    }
    updateBackupPanel();
    updateFlashButtonState();
  }

  function showError(options: Parameters<typeof renderErrorScreen>[1]): void {
    resultPanel.hidden = false;
    resultPanel.classList.remove("done");
    resultPanel.classList.add("errored");
    renderErrorScreen(resultContent, options);
    updateStatus("error");
  }

  async function pair(): Promise<void> {
    const paired = await requestUsbDevice();
    unwatchDisconnect?.();
    device = paired;
    deviceInfo.textContent = `Paired: ${paired.productName}`;
    unwatchDisconnect = paired.transport === "usb" ? watchForDisconnect(navigator.usb, paired.device, handleDeviceDisconnected) : null;
    updateFlashButtonState();
  }

  function acceptFirmware(file: File): void {
    firmwareError.textContent = "";
    void parseFirmwareFile(file)
      .then((image) => {
        if (image.startAddress !== STM32_FLASH_BASE && image.startAddress !== RP2040_FLASH_BASE) {
          throw new Error(
            `This firmware starts at 0x${image.startAddress.toString(16)}, which doesn't match any board this tool supports (STM32: 0x${STM32_FLASH_BASE.toString(16)}, RP2040: 0x${RP2040_FLASH_BASE.toString(16)}).`,
          );
        }
        firmwareFlashBase = image.startAddress;

        let bytes = image.bytes;
        const suffix = findDfuSuffix(bytes);
        if (suffix) {
          if (!suffix.crcValid) {
            throw new Error("This file has a DFU suffix (dfu-util metadata) with an invalid checksum — it may be corrupted or truncated.");
          }
          bytes = bytes.subarray(0, bytes.length - 16);
        }

        firmwareBytes = bytes;
        firmwareName.textContent = suffix
          ? `${file.name} (${bytes.length.toLocaleString()} bytes, DFU suffix removed)`
          : `${file.name} (${bytes.length.toLocaleString()} bytes)`;

        const descriptor = findUsbDeviceDescriptor(firmwareBytes);
        detectedFirmwareBoard = descriptor ? findBoardByHidIds(descriptor.vendorId, descriptor.productId) : undefined;
        if (detectedFirmwareBoard && !picker.getSelectedBoard()) {
          // Nothing picked yet — the firmware itself is the strongest signal
          // of which board this is for, so use it (fires onSelectionChange,
          // which also updates the mismatch warning below).
          picker.selectBoard(detectedFirmwareBoard.id);
        }
        updateMismatchWarning();

        updateFlashButtonState();
      })
      .catch((error: unknown) => {
        firmwareBytes = null;
        firmwareFlashBase = undefined;
        firmwareName.textContent = "";
        detectedFirmwareBoard = undefined;
        updateMismatchWarning();
        firmwareError.textContent = error instanceof Error ? error.message : String(error);
        updateFlashButtonState();
      });
  }

  wireDropzone(
    dropzone,
    firmwareInput,
    (file) => {
      acceptFirmware(file);
    },
    (message) => {
      firmwareError.textContent = message;
    },
  );

  pairButton.addEventListener("click", () => {
    void pair().catch((error: unknown) => {
      deviceInfo.textContent = `Pairing failed: ${error instanceof Error ? error.message : String(error)}`;
    });
  });

  confirmCheckbox.addEventListener("change", updateFlashButtonState);

  /** The paired device, if it speaks a protocol this tool can flash. */
  function flashTarget(): BackupTarget | null {
    if (device?.transport === "usb" && (device.protocol === "stm32-dfu" || device.protocol === "uf2-picoboot")) {
      return { protocol: device.protocol, device: device.device };
    }
    return null;
  }

  /** A physical disconnect can surface as an ordinary transfer failure (e.g.
   * "stall") before the WebUSB `disconnect` event that clears `device` (via
   * handleDeviceDisconnected) has had a chance to fire — confirmed on real
   * hardware, not just a theoretical race. Give it a brief window to arrive
   * before deciding which message to show. */
  async function wasDisconnected(): Promise<boolean> {
    if (device) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return !device;
  }

  async function startFlash(withBackup: boolean): Promise<void> {
    if (!firmwareBytes || !device || busy) {
      return;
    }
    const bytes = firmwareBytes;
    const target = flashTarget();

    if (!target) {
      resultPanel.hidden = false;
      resultPanel.classList.add("errored");
      resultContent.innerHTML = `<p class="result-text error">Protocol "${device.protocol}" is not implemented yet.</p>`;
      updateStatus("error");
      return;
    }

    // Now that two protocols with different flash address spaces exist,
    // a firmware file validated for one (e.g. a .uf2 for RP2040) could in
    // principle be flashed at a paired device speaking the other (e.g. an
    // STM32 board) — neither flasher would catch this itself, since
    // neither reads the firmware's own start address, only the device's.
    // Catch it here, before starting any actual USB communication.
    const expectedBase = EXPECTED_FLASH_BASE[target.protocol];
    if (expectedBase !== undefined && firmwareFlashBase !== undefined && firmwareFlashBase !== expectedBase) {
      showError({
        title: "Firmware/device mismatch",
        message: `This firmware starts at 0x${firmwareFlashBase.toString(16)}, but the paired device's "${target.protocol}" bootloader expects flash starting at 0x${expectedBase.toString(16)} — it doesn't look like it's for this device.`,
        retryLabel: "Choose different firmware",
        onRetry: () => firmwareInput.click(),
      });
      return;
    }

    await runOnDevice("flash", target, withBackup, bytes);
  }

  async function startRestore(): Promise<void> {
    const backup = backups.current;
    if (!backup || busy) {
      return;
    }
    if (!device) {
      try {
        await pair();
      } catch (error) {
        showError({
          title: "Pairing failed",
          message: `${error instanceof Error ? error.message : String(error)} Put the keyboard in bootloader mode, then try again.`,
          retryLabel: "Try again",
          onRetry: () => void startRestore(),
        });
        return;
      }
    }
    const target = flashTarget();
    if (!target) {
      return;
    }
    // The bootloader may not report a unique serial number, so a wrong
    // keyboard can't always be caught by BackupSession.restore.
    const confirmed = window.confirm(
      `Overwrite this keyboard with the firmware backed up at ${backup.createdAt.toLocaleTimeString()}?\n\nOnly continue if this is the same keyboard the backup came from.`,
    );
    if (confirmed) {
      await runOnDevice("restore", target, false, backup.bytes);
    }
  }

  async function runOnDevice(action: "flash" | "restore", target: BackupTarget, withBackup: boolean, bytes: Uint8Array): Promise<void> {
    const retry = (): void => void (action === "flash" ? startFlash(withBackup) : startRestore());

    resultPanel.hidden = true;
    resultPanel.classList.remove("done", "errored");
    progressPanel.hidden = false;
    resetStepLog(stepLogBody);
    setBusy(true);
    updateStatus("flashing");

    const onStep = (event: FlashStepEvent): void => {
      renderProgress(progressContainer, event);
      appendOrUpdateStepRow(stepLogBody, event);
    };

    let backingUp = false;
    let showResult: () => void;
    try {
      if (withBackup) {
        backingUp = true;
        const outcome: BackupOutcome = await backups.prepare(target, bytes.length, onStep);
        backingUp = false;
        if (outcome === "taken" && backups.current?.coverage === "full-chip") {
          downloadBackup(backups.current, selectedBoard?.id);
        } else if (outcome !== "taken") {
          const label = outcome === "reused" ? "Keeping the backup from before the interrupted flash" : "No backup: the last flash was interrupted, so there's no working firmware to save";
          onStep({ phase: "backing-up", label, status: "start" });
          onStep({ phase: "backing-up", label, status: "ok" });
        }
      }

      const result = action === "flash" ? await backups.flash(target, bytes, onStep) : await backups.restore(target, onStep);

      showResult = () => {
        if (result.ok) {
          resultPanel.hidden = false;
          resultPanel.classList.add("done");
          resultContent.innerHTML = `<p class="result-text ok">${action === "flash" ? "Success" : "Previous firmware restored"} — ${result.bytesWritten} bytes written and verified.</p>`;
          updateStatus("done");
        } else {
          showError({
            title: "Verification failed",
            message: `${action === "flash" ? "Flash" : "Restore"} completed but the readback didn't match what was written (${result.bytesWritten} bytes written). This is safe to retry — every page is erased again before it's rewritten.`,
            retryLabel: "Try again",
            onRetry: retry,
          });
        }
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const disconnected = await wasDisconnected();
      showResult = () => {
        if (disconnected) {
          showError({
            title: "Keyboard disconnected",
            message: backingUp
              ? "The connection was lost during the backup. Nothing was erased. Put the keyboard back in bootloader mode and pair again."
              : "The connection was lost during flashing. This is safe to retry — every page is erased again before it's rewritten, so nothing already flashed is corrupted. Put the keyboard back in bootloader mode and pair again.",
            retryLabel: "Pair again",
            onRetry: () => pairButton.click(),
          });
        } else if (backingUp) {
          showError({
            title: "Backup failed",
            message: `${message}. Nothing was erased. If you flash without a backup, the current firmware can't be restored.`,
            retryLabel: "Try again",
            onRetry: retry,
            secondary: { label: "Flash without backup", onClick: () => void startFlash(false) },
          });
        } else {
          showError({ title: action === "flash" ? "Flash failed" : "Restore failed", message, retryLabel: "Try again", onRetry: retry });
        }
      };
    }

    // The operation is fully settled at this point — clear the live
    // activity indicator so it doesn't sit there pulsing forever on
    // whatever one-shot step happened to run last (e.g. "Leaving DFU
    // mode"). The step log above already has the full history. The result
    // goes last, since setBusy also updates the status line.
    renderProgress(progressContainer, undefined);
    setBusy(false);
    showResult();
  }

  flashButton.addEventListener("click", () => void startFlash(backupCheckbox.checked));
  restoreButton.addEventListener("click", () => void startRestore());
  downloadBackupButton.addEventListener("click", () => {
    if (backups.current) {
      downloadBackup(backups.current, selectedBoard?.id);
    }
  });

  resetButton.addEventListener("click", () => {
    unwatchDisconnect?.();
    unwatchDisconnect = null;
    firmwareBytes = null;
    firmwareFlashBase = undefined;
    device = null;
    detectedFirmwareBoard = undefined;
    updateMismatchWarning();
    firmwareInput.value = "";
    firmwareName.textContent = "";
    firmwareError.textContent = "";
    deviceInfo.textContent = "";
    confirmCheckbox.checked = false;
    backupCheckbox.checked = true;
    progressPanel.hidden = true;
    resetStepLog(stepLogBody);
    renderProgress(progressContainer, undefined);
    resultPanel.hidden = true;
    resultPanel.classList.remove("done", "errored");
    resultContent.innerHTML = "";
    updateFlashButtonState();
  });

  updateStatus(createInitialFlowState().step);
}

render();
