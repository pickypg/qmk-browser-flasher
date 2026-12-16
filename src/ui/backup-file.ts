import type { FirmwareBackup } from "../types/index.js";

/** e.g. "qmk-backup-nuphy-air75-v2-20261216-142706.bin", in local time. */
export function backupFileName(backup: FirmwareBackup, boardId: string | undefined): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const at = backup.createdAt;
  const date = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `qmk-backup-${boardId ?? backup.protocol}-${date}-${time}.bin`;
}

/** Saves a full-chip backup through the browser's normal download flow. */
export function downloadBackup(backup: FirmwareBackup, boardId: string | undefined): void {
  const url = URL.createObjectURL(new Blob([backup.bytes as BlobPart], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = backupFileName(backup, boardId);
  link.click();
  // The download reads the URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
