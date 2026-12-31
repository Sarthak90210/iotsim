// Shared helpers for persistent board flash/EEPROM saved in project.json.
// ESP8266 keeps the legacy plain sector map; ESP32 uses {kind, layout, sectors};
// AVR uses {kind, eeprom, flash?}.
import { is8266, isAvr } from './firmware.js';

export const ESP_FLASH_KINDS = new Set(['esp32', 'esp32s3', 'esp32c3']);
export const AVR_EEPROM_SIZES = { uno: 1024, nano: 1024, promini: 1024, mega: 4096 };
export const MAX_FLASH_BYTES = 512 * 1024;
export const isPersistentEsp = kind => ESP_FLASH_KINDS.has(kind);
export const isPersistentAvr = kind => isAvr(kind);
export const hasSavedFlash = kind => is8266(kind) || isPersistentEsp(kind) || isPersistentAvr(kind);

const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const HEX64 = /^[0-9a-f]{64}$/;
const SECTOR_KEY = /^(0|[1-9]\d{0,3})$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const isTaggedFlash = entry => isPlainObject(entry) && 'kind' in entry;

export function hasStoredFlash(entry) {
  if (isTaggedFlash(entry)) {
    if (isPersistentAvr(entry.kind)) {
      return (typeof entry.eeprom === 'string' && entry.eeprom.length > 0)
        || (isPlainObject(entry.flash) && Object.keys(entry.flash).length > 0);
    }
    return isPlainObject(entry.sectors) && Object.keys(entry.sectors).length > 0;
  }
  return isPlainObject(entry) && Object.keys(entry).length > 0;
}

export function flashMatchesKind(kind, entry) {
  if (entry === null) return true;
  if (!isPlainObject(entry)) return false;
  if (is8266(kind)) {
    if ('kind' in entry) return false;
    return Object.entries(entry).every(([k, v]) => SECTOR_KEY.test(k) && +k < 1024 && typeof v === 'string' && BASE64.test(v));
  }
  if (isPersistentAvr(kind)) {
    if (entry.kind !== kind || typeof entry.eeprom !== 'string' || !BASE64.test(entry.eeprom)) return false;
    if (!Object.keys(entry).every(k => k === 'kind' || k === 'eeprom' || k === 'flash' || k === 'image')) return false;
    if (entry.image !== undefined && (typeof entry.image !== 'string' || !HEX64.test(entry.image))) return false;
    if (entry.flash !== undefined) {
      if (!isPlainObject(entry.flash)) return false;
      const maxPages = kind === 'mega' ? 1024 : 256;
      if (!Object.entries(entry.flash).every(([k, v]) => SECTOR_KEY.test(k) && +k < maxPages && typeof v === 'string' && BASE64.test(v))) return false;
    }
    return true;
  }
  if (isPersistentEsp(kind)) {
    if (entry.kind !== kind || typeof entry.layout !== 'string' || !HEX64.test(entry.layout) || !isPlainObject(entry.sectors)) return false;
    if (!Object.keys(entry).every(k => k === 'kind' || k === 'layout' || k === 'sectors')) return false;
    const maxSectors = kind === 'esp32s3' ? 2048 : 1024;
    return Object.entries(entry.sectors).every(([k, v]) => SECTOR_KEY.test(k) && +k < maxSectors && typeof v === 'string' && BASE64.test(v));
  }
  return false;
}

export function flashMessageText(m) {
  if (m.skipped) return `Saved data on this board takes ${Math.round(m.skipped / 1024)} KB, over the ${MAX_FLASH_BYTES / 1024} KB project limit. It was not truncated and was not saved.`;
  if (m.incompatible) return m.incompatible;
  if (m.rejected) return `Rejected saved data: ${m.rejected}`;
  return '';
}
