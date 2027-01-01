import {
  MACRO_SLOTS,
  PROFILES,
  macroSlotValid,
  recordValid,
} from "./protocol.js?v=20270101c";

export const BACKUP_FORMAT = "stadia-plus-backup";
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_BYTES = 256 * 1024;

const cloneMacro = (slot) => ({
  enabled: slot.enabled,
  trigger: slot.trigger,
  steps: slot.steps.map((step) => ({ ...step })),
});
const macroIsEmpty = (slot) => !slot.enabled && slot.steps.length === 0;

export function createBackup({ profile, record, macros }) {
  if (!Number.isInteger(profile) || profile < 0 || profile >= PROFILES.length)
    throw new Error("invalid profile");
  if (!recordValid(record)) throw new Error("invalid tuning record");
  if (macros != null && (!Array.isArray(macros) || macros.length !== MACRO_SLOTS))
    throw new Error("invalid macros");
  if (macros?.some((slot) => !macroSlotValid(slot)))
    throw new Error("invalid macro slot");
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    profile,
    tuning: [...record],
    macros: macros ? macros.map(cloneMacro) : null,
  };
}

export function parseBackup(text) {
  if (typeof text !== "string" || text.length > MAX_BACKUP_BYTES) return null;
  if (new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !data ||
    data.format !== BACKUP_FORMAT ||
    data.version !== BACKUP_VERSION ||
    !Number.isInteger(data.profile) ||
    data.profile < 0 ||
    data.profile >= PROFILES.length ||
    !Array.isArray(data.tuning) ||
    data.tuning.some((v) => !Number.isInteger(v) || v < 0 || v > 255)
  )
    return null;
  const record = new Uint8Array(data.tuning);
  if (!recordValid(record)) return null;
  let macros = null;
  if (data.macros != null) {
    if (!Array.isArray(data.macros) || data.macros.length !== MACRO_SLOTS)
      return null;
    macros = data.macros.map((slot) => {
      if (!slot || typeof slot !== "object" || !Array.isArray(slot.steps))
        return null;
      return {
        enabled: slot.enabled === true,
        trigger: slot.trigger,
        steps: slot.steps.map((step) =>
          step && typeof step === "object"
            ? {
                buttons: step.buttons,
                lx: step.lx,
                ly: step.ly,
                rx: step.rx,
                ry: step.ry,
                lt: step.lt,
                rt: step.rt,
                durationMs: step.durationMs,
              }
            : null,
        ),
      };
    });
    if (
      macros.some(
        (slot) =>
          !slot || slot.steps.some((step) => !step) || !macroSlotValid(slot),
      )
    )
      return null;
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: typeof data.createdAt === "string" ? data.createdAt : null,
    profile: data.profile,
    tuning: [...record],
    macros,
  };
}

export function summarizeBackup(backup, current) {
  const tuningChanges = backup.tuning.filter(
    (value, i) => value !== current.record[i],
  ).length;
  const macroSlots = backup.macros
    ? backup.macros.filter((slot) => !macroIsEmpty(slot)).length
    : 0;
  const macroSteps = backup.macros
    ? backup.macros.reduce((sum, slot) => sum + slot.steps.length, 0)
    : 0;
  return {
    profile: backup.profile,
    tuningChanges,
    macroSlots,
    macroSteps,
    hasMacros: backup.macros != null,
  };
}

export function applyBackup(backup, current, mode = "replace") {
  if (mode !== "replace" && mode !== "merge")
    throw new Error("invalid backup mode");
  let macros = current.macros ? current.macros.map(cloneMacro) : null;
  if (backup.macros) {
    macros = backup.macros.map((slot, i) => {
      if (mode === "merge" && macroIsEmpty(slot) && current.macros?.[i])
        return cloneMacro(current.macros[i]);
      return cloneMacro(slot);
    });
  }
  return {
    profile: backup.profile,
    record: new Uint8Array(backup.tuning),
    macros,
  };
}

// Export is only meaningful once the editor holds the record and macros
// read from the connected controller, not the built-in defaults.
export function backupExportReady(state) {
  return state?.recordLoaded === true && state?.macrosLoaded === true;
}
