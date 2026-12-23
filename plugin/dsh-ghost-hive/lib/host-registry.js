// Process-local registry of the production plugin's internal entries.
//
// The board and its Remote surface never use this: it exists so trusted
// in-profile Host fixtures (isolated check probes in scripts/) can drive the
// SAME store instances and capacity entry the production plugin created,
// instead of opening second in-memory copies that would go stale. Nothing is
// exposed over a Remote or tool surface, and production behavior does not
// depend on it.
const entries = new Map()

export function registerHostEntry(key, value) {
  entries.set(key, value)
  return value
}

export function getHostEntry(key) {
  return entries.get(key)
}
