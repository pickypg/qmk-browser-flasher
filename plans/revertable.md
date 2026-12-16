# Revertable Flashing: Backup and Restore

## Goal

Read the keyboard's current firmware before erasing anything, so the user can
put it back if the flash fails or the new firmware misbehaves.

## What each protocol can do

| Protocol | Backup coverage | Why |
| --- | --- | --- |
| `stm32-dfu` | Whole chip | The flash size is read from the device. Also captures settings stored in flash, such as VIA keymaps and macros. A chip with readout protection enabled refuses the read. |
| `uf2-picoboot` | Only the sectors the new image erases | The flash size isn't known (see `docs/SAFETY.md`). This is enough to undo a flash in the same page session, but isn't a complete standalone image. |
| `avr-dfu`, `caterina` | Not implemented | Generally readable unless locked. |
| `halfkay` | Not possible | The protocol is write-only. |

## Design constraints

- **A retry must not replace the good backup.** Backing up again after a
  half-finished flash would save the half-written firmware over the original.
- **RP2040 backups can't go through the file picker as `.bin`.** `main.ts`
  treats every `.bin` as STM32. Restore uses the in-memory backup, which
  carries its own protocol and base address.
- **Restore still needs bootloader mode.** A backup doesn't help if an
  interrupted flash wiped a software bootloader trigger such as the Air75's
  hold-Esc check. The physical reset path is still needed there.
- **RP2040 boards may not be distinguishable.** The bootloader may not report a
  unique serial number, so the user has to confirm it's the same keyboard.

## Work

### 1. Protocol reads

- [x] Move the readback loops in `stm32-dfu.ts` and `uf2-picoboot.ts` into
      range readers shared by verify and backup. Treat short reads as errors.
- [x] `backupStm32Dfu`: read the whole chip, then return it to `dfuIDLE`.
- [x] `backupUf2Picoboot`: read a sector-aligned range.
- [x] Add a `FirmwareBackup` type and a `backing-up` phase.

### 2. Backup rules (`src/core/backup.ts`)

- [x] Back up before the first erase.
- [x] After an interrupted flash, reuse the existing backup. If the next RP2040
      image is larger, add only the sectors that haven't been touched yet.
- [x] Take a new backup when a flash starts after a successful one.
- [x] Discard a backup that no longer matches what it would restore, such as
      when the user flashes without a new one.
- [x] Restoring never takes a backup.

### 3. UI

- [x] "Back up current firmware first" checkbox, on by default.
- [x] If the backup fails, erase nothing. Offer "Try again" and "Flash without
      backup".
- [x] Download STM32 backups automatically as a dated `.bin`, with a note that
      they may contain saved macros.
- [x] Offer "Restore previous firmware" after success or failure, pairing again
      first if the keyboard has disconnected.
- [x] Before restoring, check the protocol (and the serial number, where it's
      useful) and ask the user to confirm it's the same keyboard.
- [x] Say that reloading the page loses an RP2040 backup.

### 4. Tests

- [x] Backup contents, short reads, failed reads, and no erase after a failed
      backup.
- [x] Full backup, flash and restore cycle on both mock devices.
- [x] A retry after a partial flash keeps the original backup.

### 5. Hardware checks

All confirmed on real hardware 2026-12-16.

- [x] **Air75 V2:** back up, flash, restore, then take a second backup and
      compare it with the first. A successful flash always boots the firmware,
      so differences in the saved-settings area are expected; the firmware
      itself should match exactly.
- [x] **Air75 V2:** flash the downloaded `.bin` through the file picker.
- [x] **MacroPad RP2040:** flash different firmware, then restore.
- [x] **Both:** unplug mid-flash, then restore.

### 6. Docs

- [x] Update `docs/SAFETY.md`, `docs/PROTOCOL_NOTES.md`, `README.md` and
      `plan.md`.

## Not included

- Full-chip or downloadable RP2040 backups
- Automatic restore: a bad cable or connection would probably fail it too
- Keeping backups across page reloads
