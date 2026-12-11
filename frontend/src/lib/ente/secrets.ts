/**
 * Keeps a decryption key out of every serialization path.
 *
 * `JSON.stringify`, `Object.keys`, spread and most loggers only see enumerable
 * own properties, so a key installed with `defineSecret` is invisible to all of
 * them while remaining readable through the typed property. That is the
 * enforcement behind the custody rule in docs/ente-integration.md: a key must
 * never be serializable by accident.
 */
export function defineSecret<T extends object, K extends string>(
  obj: T,
  prop: K,
  value: Uint8Array,
): T & Record<K, Uint8Array> {
  Object.defineProperty(obj, prop, {
    value,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return obj as T & Record<K, Uint8Array>;
}
