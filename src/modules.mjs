/**
 * Modules available to this install, keyed by their name in line.schema.json.
 * Each module is its own package (@api-commons/line-<name>) that registers
 * itself when imported, so an install without it does not have it.
 */
export const modules = new Map();

export function register(name, wrap) {
  modules.set(name, wrap);
}
